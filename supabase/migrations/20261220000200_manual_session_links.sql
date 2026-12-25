-- Links are owned by the assigned tutor, not by a conference provider.
-- Preserve historic observations, grants at rest and domain event identities.
-- Retire queued work; deployment must stop old workers before migration.
drop trigger if exists calendar_retire_assignment on app_private.occurrences;
drop trigger if exists calendar_wake_retired on app_private.provider_connections;
update app_private.outbox_jobs
   set state='failed', lease_token=null, lease_expires_at=null,
       last_error_code='CALENDAR_SYNC_RETIRED', updated_at=now()
 where purpose='calendar.sync' and state in ('pending','leased');

-- Remove provider endpoints and worker access; no table or historical row is dropped.
drop function api.add_fake_calendar_organizer(text);
drop function api.begin_tutor_calendar_consent(uuid,integer,text);
drop function api.claim_tutor_calendar_consent(uuid,uuid);
drop function api.connect_fake_calendar(text);
drop function api.create_calendar_connection_request(text);
drop function api.create_calendar_reconnection_request(uuid,integer,text);
drop function api.get_calendar_connection_request(uuid);
drop function api.get_calendar_connection();
drop function api.get_my_tutor_calendar();
drop function api.list_calendar_connections();
drop function api.mutate_tutor_calendar(text,uuid,integer,text);
drop function api.reconnect_fake_calendar_organizer(uuid,integer,text);
drop function api.replace_meeting_access(uuid,text,integer,text);
drop function api.retry_meeting_provisioning(uuid,integer,text);
drop function api.revoke_calendar_connection(uuid,integer,text);
revoke execute on function app_private.finalize_calendar_sync(uuid,integer,uuid,integer,integer,uuid,uuid,jsonb) from git_tutor_worker;
revoke execute on function app_private.finish_tutor_calendar_consent(uuid,uuid,uuid,text,jsonb,text,text,boolean) from git_tutor_worker;
revoke execute on function app_private.get_calendar_credentials(uuid,integer,uuid,uuid) from git_tutor_worker;
revoke execute on function app_private.prepare_calendar_sync(uuid,uuid,uuid) from git_tutor_worker;
revoke execute on function app_private.record_calendar_connection(uuid,uuid,uuid,text,text,jsonb,text) from git_tutor_worker;
revoke execute on function app_private.record_calendar_organizer(uuid,uuid,uuid,text,text,jsonb,text,text) from git_tutor_worker;
revoke execute on function app_private.rotate_calendar_credentials(uuid,integer,uuid,uuid,jsonb,text,uuid,uuid) from git_tutor_worker;
revoke execute on function app_private.verify_calendar_organizer(uuid,uuid,integer,uuid) from git_tutor_worker;

-- Legacy booking commands emit a shared event, sometimes for multiple targets.
-- Keep the domain event and all other deliveries, but create no calendar job.
CREATE OR REPLACE FUNCTION app_private.enqueue_event(p_event_id uuid, p_type text, p_aggregate_id uuid, p_payload jsonb, p_purpose text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare v_event app_private.domain_events%rowtype; v_job uuid;
begin
  if length(p_type) not between 1 and 100 or length(p_purpose) not between 1 and 200 or jsonb_typeof(p_payload)<>'object' then raise exception 'VALIDATION_ERROR'; end if;
  insert into app_private.domain_events(id,event_type,aggregate_id,payload,correlation_id)
  values(p_event_id,p_type,p_aggregate_id,p_payload,p_event_id) on conflict(id) do nothing;
  select * into strict v_event from app_private.domain_events where id=p_event_id;
  if v_event.event_type<>p_type or v_event.aggregate_id<>p_aggregate_id or v_event.payload<>p_payload then raise exception 'EVENT_IDENTITY_CONFLICT' using errcode='23505'; end if;
  if p_purpose='calendar.sync' then return null; end if;
  insert into app_private.outbox_jobs(event_id,purpose) values(p_event_id,p_purpose) on conflict(event_id,purpose) do nothing;
  select id into strict v_job from app_private.outbox_jobs where event_id=p_event_id and purpose=p_purpose;
  return v_job;
end $function$;

-- Treat the URL as opaque, including the case of signed tokens and fragments.
create or replace function app_private.normalize_instructor_meet_url(p_url text) returns text
language plpgsql immutable set search_path='' as $$
declare value text := btrim(coalesce(p_url,'')); authority text; port text;
begin
  if value='' then return null; end if;
  authority := substring(value from '(?i)^https://([^/?#]+)');
  if length(value)>2048 or value ~ '[[:space:][:cntrl:]]' or strpos(value,chr(92))>0
    or authority is null or authority !~ '^([^@:\[\]<>%"^|]+|\[[0-9a-fA-F:.]+\])(:[0-9]{1,5})?$' then
    raise exception 'VALIDATION_ERROR';
  end if;
  port := substring(authority from ':([0-9]+)$');
  if port::integer > 65535 then raise exception 'VALIDATION_ERROR'; end if;
  return value;
end $$;
alter table app_private.occurrences drop constraint instructor_meet_url_shape,
  add constraint instructor_meet_url_shape check (instructor_meet_url is null or
    (length(instructor_meet_url) between 9 and 2048 and instructor_meet_url ~* '^https://[^@/?#]+([/?#]|$)'
      and instructor_meet_url !~ '[[:space:][:cntrl:]]' and strpos(instructor_meet_url,chr(92))=0)) not valid;

-- Maintain the legacy booking status projection without scheduling work.
create or replace function app_private.clear_instructor_meet_link() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if tg_op='UPDATE' and old.tutor_id is distinct from new.tutor_id then new.instructor_meet_url := null; end if;
  new.meeting_status := case when new.state in ('cancelled','completed') then 'revoked'
    when new.instructor_meet_url is not null and new.state in ('confirmed','in_progress') then 'ready'
    else 'not_requested' end;
  return new;
end $$;
drop trigger occurrences_clear_instructor_meet_link on app_private.occurrences;
create trigger occurrences_clear_instructor_meet_link
  before insert or update of tutor_id, instructor_meet_url, meeting_status, state on app_private.occurrences
  for each row execute function app_private.clear_instructor_meet_link();

create or replace function app_private.calendar_meeting_result(
  p_occurrence_id uuid, p_view text, p_learner_id uuid, p_access boolean
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := app_private.require_actor();
  o app_private.occurrences%rowtype;
  reason text; status text; integration text; generation integer; link text;
  checked_at timestamptz;
begin
  o := app_private.calendar_assert_access(actor,p_occurrence_id,p_view,p_learner_id);
  if p_access then
    -- Set/clear, reassignment and room retirement serialize on this row. If
    -- we waited for a writer, recheck scope and use only the post-lock row.
    perform 1 from app_private.occurrences where id=p_occurrence_id for share;
    o := app_private.calendar_assert_access(actor,p_occurrence_id,p_view,p_learner_id);
  end if;
  checked_at := clock_timestamp();
  status := 'not_requested'; generation := o.version; integration := 'manual';
  -- A guardian may manage a booking; that does not make them a participant.
  if p_view='customer' and not exists (
    select 1 from app_private.enrollments e join app_private.learners l on l.id=e.learner_id
    where e.occurrence_id=o.id and l.account_id=actor and (p_learner_id is null or e.learner_id=p_learner_id)
  ) then raise exception 'NOT_FOUND'; end if;
  if o.state='cancelled' then reason:='ACCESS_REVOKED'; status:='revoked';
  elsif o.state='completed' or o.end_at<=checked_at then reason:='SESSION_ENDED'; status:='revoked';
  elsif o.state not in ('confirmed','in_progress') then reason:='NOT_CONFIRMED';
  elsif p_view='customer' and not exists (
    select 1 from app_private.enrollments e where e.occurrence_id=o.id and e.state='confirmed'
      and (p_learner_id is null or e.learner_id=p_learner_id) and app_private.booking_can_access(actor,e.learner_id)
      and exists (select 1 from app_private.learners l where l.id=e.learner_id and l.account_id=actor)
  ) then reason:='ACCESS_REVOKED'; status:='revoked';
  elsif not exists (
    select 1 from app_private.tutors t where t.id=o.tutor_id and app_private.has_role(t.account_id,'tutor')
      and app_private.payment_verified_account(t.account_id)
      and (o.instructor_meet_url is null or t.approved_profile_version_id is not null)
  ) then reason:='ACCESS_REVOKED'; status:='revoked';
  elsif o.instructor_meet_url is not null then
    status:='ready';
    if p_view in ('customer','tutor') then link:=o.instructor_meet_url; end if;
  else reason:='INSTRUCTOR_LINK_REQUIRED';
  end if;

  if p_access then
    if link is null then raise exception 'STATE_CONFLICT'; end if;
    return jsonb_build_object('occurrence_id',o.id,'occurrence_version',o.version,'meeting_generation',generation,
      'join_url',link,'integration_state',integration);
  end if;
  return jsonb_build_object('occurrence_id',o.id,'occurrence_version',o.version,'meeting_generation',generation,
    'start_at',o.start_at,'end_at',o.end_at,'server_now',checked_at,'meeting_status',status,'integration_state',integration,
    'can_join',link is not null,'join_path',case when link is not null then '/api/v1/occurrences/'||o.id||'/meeting/access' end,
    'reason',reason);
end $$;

create or replace function api.get_occurrence_meeting(p_occurrence_id uuid, p_view text default 'customer', p_learner_id uuid default null)
returns jsonb language sql security definer set search_path='' as $$
  select app_private.calendar_meeting_result(p_occurrence_id,p_view,p_learner_id,false)
$$;
notify pgrst,'reload schema';
