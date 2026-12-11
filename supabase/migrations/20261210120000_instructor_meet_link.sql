-- The assigned instructor supplies the classroom link. Reassignment clears it.
alter table app_private.occurrences
  add column instructor_meet_url text,
  add constraint instructor_meet_url_shape check (
    instructor_meet_url is null
    or instructor_meet_url ~ '^https://meet\.google\.com/[a-z0-9-]{3,80}(?:[?].*)?$'
  );

create function app_private.clear_instructor_meet_link() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if old.tutor_id is distinct from new.tutor_id then new.instructor_meet_url := null; end if;
  return new;
end $$;
grant create on schema app_private, api to git_tutor_commands;
create trigger occurrences_clear_instructor_meet_link
  before update of tutor_id on app_private.occurrences
  for each row execute function app_private.clear_instructor_meet_link();
alter function app_private.clear_instructor_meet_link() owner to git_tutor_commands;
revoke all on function app_private.clear_instructor_meet_link() from public,anon,authenticated,service_role,git_tutor_worker;

create function app_private.normalize_instructor_meet_url(p_url text) returns text
language plpgsql immutable set search_path='' as $$
declare value text := lower(btrim(coalesce(p_url,'')));
begin
  if value = '' then return null; end if;
  value := regexp_replace(value, '#.*$', '');
  if value !~ '^https://meet\.google\.com/[a-z0-9-]{3,80}(?:[?].*)?$' or length(value) > 500 or position('@' in value) > 0 then
    raise exception 'VALIDATION_ERROR';
  end if;
  return value;
end $$;
alter function app_private.normalize_instructor_meet_url(text) owner to git_tutor_commands;
revoke all on function app_private.normalize_instructor_meet_url(text) from public,anon,authenticated,service_role,git_tutor_worker;

create function api.set_instructor_meet_link(p_occurrence_id uuid,p_meet_url text,p_expected_version integer,p_idempotency_key text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare actor uuid := app_private.require_actor(); o app_private.occurrences%rowtype; link text; context jsonb;
begin
  perform app_private.require_role(actor,'tutor');
  if not app_private.payment_verified_account(actor) then raise exception 'VERIFIED_ACCOUNT_REQUIRED'; end if;
  link := app_private.normalize_instructor_meet_url(p_meet_url);
  context := app_private.booking_begin(actor,'set_instructor_meet_link',jsonb_build_object('occurrence_id',p_occurrence_id,'meet_url',link,'expected_version',p_expected_version),p_idempotency_key);
  if context->>'replay_result' is not null then return (context->>'replay_result')::jsonb; end if;
  o := app_private.booking_lock_occurrence(p_occurrence_id);
  if not exists (select 1 from app_private.tutors t where t.id=o.tutor_id and t.account_id=actor and t.approved_profile_version_id is not null) then
    raise exception 'FORBIDDEN' using errcode='42501';
  end if;
  if o.version <> p_expected_version then raise exception 'VERSION_CONFLICT'; end if;
  if o.state not in ('forming','confirmed','in_progress') or o.end_at <= now() then raise exception 'STATE_CONFLICT'; end if;
  update app_private.occurrences set instructor_meet_url=link, version=version+1, updated_at=clock_timestamp()
    where id=o.id returning * into o;
  return app_private.booking_finish(context,o.id,o.version,'{}'::jsonb, 'occurrence_updated', jsonb_build_object('occurrence_id',o.id));
end $$;
revoke all on function api.set_instructor_meet_link(uuid,text,integer,text) from public,anon,service_role,git_tutor_worker;
grant execute on function api.set_instructor_meet_link(uuid,text,integer,text) to authenticated;
alter function api.set_instructor_meet_link(uuid,text,integer,text) owner to git_tutor_commands;
revoke create on schema app_private, api from git_tutor_commands;

create or replace function app_private.calendar_meeting_view(p_occurrence_id uuid,p_view text default 'customer',p_learner_id uuid default null) returns jsonb language plpgsql security definer set search_path='' as $$
declare actor uuid:=app_private.require_actor();o app_private.occurrences%rowtype;m app_private.calendar_events%rowtype;c app_private.provider_connections%rowtype;reason text;status text;integration text;allowed boolean;
begin
 o:=app_private.calendar_assert_access(actor,p_occurrence_id,p_view,p_learner_id);
 select * into m from app_private.calendar_events where occurrence_id=o.id;
 select * into c from app_private.provider_connections where id=m.connection_id;
 allowed := p_view='tutor' or (p_view='customer' and exists(select 1 from app_private.enrollments e where e.occurrence_id=o.id and e.state='confirmed' and (p_learner_id is null or e.learner_id=p_learner_id) and app_private.booking_can_access(actor,e.learner_id)));
 if o.instructor_meet_url is not null and o.state in ('confirmed','in_progress') and o.end_at>now() and exists(select 1 from app_private.tutors t where t.id=o.tutor_id and app_private.has_role(t.account_id,'tutor')) then
   return jsonb_build_object('occurrence_id',o.id,'occurrence_version',o.version,'meeting_generation',coalesce(m.meeting_generation,1),'start_at',o.start_at,'end_at',o.end_at,'server_now',now(),'meeting_status','ready','integration_state','verified','can_join',allowed,'join_path',case when allowed then '/api/v1/occurrences/'||o.id||'/meeting/access' end,'reason',null);
 end if;
 integration:=case when c.mode='fake' then 'simulated' when c.verified_at is not null then 'verified' else 'verification_required' end;
 status:=coalesce(m.meeting_status,o.meeting_status);
 if o.state in('cancelled','completed') or o.end_at<=now() then reason:=case when o.state='cancelled' then 'ACCESS_REVOKED' else 'SESSION_ENDED' end;status:='revoked';
 elsif o.state not in('confirmed','in_progress') then reason:='NOT_CONFIRMED';
 elsif p_view='customer' and not exists(select 1 from app_private.enrollments e where e.occurrence_id=o.id and e.state='confirmed' and(p_learner_id is null or e.learner_id=p_learner_id) and app_private.booking_can_access(actor,e.learner_id)) then reason:='ACCESS_REVOKED';status:='revoked';
 elsif not exists(select 1 from app_private.tutors t where t.id=o.tutor_id and app_private.has_role(t.account_id,'tutor') and app_private.payment_verified_account(t.account_id)) then reason:='ACCESS_REVOKED';status:='revoked';
 elsif o.instructor_meet_url is null and p_view in ('customer','tutor') and m.occurrence_id is null and c.id is null then reason:='INSTRUCTOR_LINK_REQUIRED';status:='not_requested';
 elsif c.id is null and not exists(select 1 from app_private.provider_connections pc where app_private.calendar_connection_in_scope(pc,o.id) and app_private.calendar_grant_authorized(pc)) then reason:='AUTHORIZATION_REQUIRED';status:='failed';
 elsif c.id is null then reason:='PROVISIONING';status:='pending';
 elsif not app_private.calendar_connection_in_scope(c,o.id) or not app_private.calendar_grant_authorized(c) then reason:='AUTHORIZATION_REQUIRED';status:='failed';
 elsif m.synced_occurrence_version is distinct from o.version or m.connection_version<>c.version then reason:='PROVISIONING';status:='pending';
 elsif m.meeting_status='failed' then reason:='PROVIDER_FAILED';
 elsif m.meeting_status<>'ready' or m.join_url is null then reason:='PROVISIONING';
 elsif integration='verification_required' and p_view<>'admin' then reason:='LIVE_VERIFICATION_REQUIRED';end if;
 return jsonb_build_object('occurrence_id',o.id,'occurrence_version',o.version,'meeting_generation',coalesce(m.meeting_generation,0),'start_at',o.start_at,'end_at',o.end_at,'server_now',now(),'meeting_status',status,'integration_state',integration,'can_join',reason is null,'join_path',case when reason is null then '/api/v1/occurrences/'||o.id||'/meeting/access' end,'reason',reason);
end $$;

create or replace function api.get_meeting_access(p_occurrence_id uuid,p_view text default 'customer',p_learner_id uuid default null) returns jsonb language plpgsql security definer set search_path='' as $$
declare result jsonb; link text; manual text;
begin
 perform app_private.calendar_assert_access(app_private.require_actor(),p_occurrence_id,p_view,p_learner_id);
 perform 1 from app_private.occurrences where id=p_occurrence_id for share;
 result:=api.get_occurrence_meeting(p_occurrence_id,p_view,p_learner_id);
 if not(result->>'can_join')::boolean then raise exception 'STATE_CONFLICT'; end if;
 select instructor_meet_url into manual from app_private.occurrences where id=p_occurrence_id;
 select join_url into link from app_private.calendar_events where occurrence_id=p_occurrence_id;
 return jsonb_build_object('occurrence_id',p_occurrence_id,'occurrence_version',result->'occurrence_version','meeting_generation',result->'meeting_generation','join_url',coalesce(manual,link),'integration_state',result->'integration_state');
end $$;
notify pgrst,'reload schema';
