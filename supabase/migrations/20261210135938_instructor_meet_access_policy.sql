
-- One decision selects both readiness and the authorized room. Only the access
-- RPC may request the URL; ordinary meeting views never contain it.
grant create on schema app_private to git_tutor_commands;
create function app_private.calendar_meeting_result(
  p_occurrence_id uuid, p_view text, p_learner_id uuid, p_access boolean
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := app_private.require_actor();
  o app_private.occurrences%rowtype;
  m app_private.calendar_events%rowtype;
  c app_private.provider_connections%rowtype;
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
  select * into m from app_private.calendar_events where occurrence_id=o.id;
  select * into c from app_private.provider_connections where id=m.connection_id;
  checked_at := clock_timestamp();
  status := coalesce(m.meeting_status,o.meeting_status);
  generation := coalesce(m.meeting_generation,0);
  integration := case when c.mode='fake' then 'simulated' when c.verified_at is not null then 'verified' else 'verification_required' end;

  if o.state='cancelled' then reason:='ACCESS_REVOKED'; status:='revoked';
  elsif o.state='completed' or o.end_at<=checked_at then reason:='SESSION_ENDED'; status:='revoked';
  elsif o.state not in ('confirmed','in_progress') then reason:='NOT_CONFIRMED';
  elsif p_view='customer' and not exists (
    select 1 from app_private.enrollments e where e.occurrence_id=o.id and e.state='confirmed'
      and (p_learner_id is null or e.learner_id=p_learner_id) and app_private.booking_can_access(actor,e.learner_id)
  ) then reason:='ACCESS_REVOKED'; status:='revoked';
  elsif not exists (
    select 1 from app_private.tutors t where t.id=o.tutor_id and app_private.has_role(t.account_id,'tutor')
      and app_private.payment_verified_account(t.account_id)
      and (o.instructor_meet_url is null or t.approved_profile_version_id is not null)
  ) then reason:='ACCESS_REVOKED'; status:='revoked';
  elsif o.instructor_meet_url is not null then
    status:='ready'; integration:='verified'; generation:=coalesce(m.meeting_generation,1);
    if p_view in ('customer','tutor') then link:=o.instructor_meet_url; end if;
  elsif c.id is null then
    -- A configured Calendar may still be provisioning without an event row.
    if exists (select 1 from app_private.provider_connections pc where
      app_private.calendar_connection_in_scope(pc,o.id) and app_private.calendar_grant_authorized(pc)) then
      reason:='PROVISIONING'; status:='pending';
    elsif p_view in ('customer','tutor') and m.occurrence_id is null
      and not exists (select 1 from app_private.provider_connections pc where pc.owner_tutor_id=o.tutor_id)
      and not exists (select 1 from app_private.calendar_booking_pilots p where p.occurrence_id=o.id) then
      reason:='INSTRUCTOR_LINK_REQUIRED'; status:='not_requested';
    else reason:='AUTHORIZATION_REQUIRED'; status:='failed'; end if;
  elsif not app_private.calendar_connection_in_scope(c,o.id) or not app_private.calendar_grant_authorized(c) then
    reason:='AUTHORIZATION_REQUIRED'; status:='failed';
  elsif m.synced_occurrence_version is distinct from o.version or m.connection_version<>c.version then
    reason:='PROVISIONING'; status:='pending';
  elsif m.meeting_status='failed' then reason:='PROVIDER_FAILED';
  elsif m.meeting_status<>'ready' or m.join_url is null then reason:='PROVISIONING';
  elsif integration='verification_required' and p_view<>'admin' then reason:='LIVE_VERIFICATION_REQUIRED';
  else link:=m.join_url;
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
alter function app_private.calendar_meeting_result(uuid,text,uuid,boolean) owner to git_tutor_commands;
revoke all on function app_private.calendar_meeting_result(uuid,text,uuid,boolean) from public,anon,authenticated,service_role,git_tutor_worker;
revoke create on schema app_private from git_tutor_commands;

-- Keep the public view wrapper (including organizer-capacity masking), RPC
-- signatures, owners and grants. No new caller-selectable mode is exposed.
create or replace function app_private.calendar_meeting_view(p_occurrence_id uuid,p_view text default 'customer',p_learner_id uuid default null)
returns jsonb language sql security definer set search_path = '' as $$
  select app_private.calendar_meeting_result(p_occurrence_id,p_view,p_learner_id,false)
$$;
create or replace function api.get_meeting_access(p_occurrence_id uuid,p_view text default 'customer',p_learner_id uuid default null)
returns jsonb language sql security definer set search_path = '' as $$
  select app_private.calendar_meeting_result(p_occurrence_id,p_view,p_learner_id,true)
$$;

-- A former instructor cannot replay a saved command after reassignment. For
-- the current instructor an unchanged retry still returns the original result.
create or replace function api.set_instructor_meet_link(p_occurrence_id uuid,p_meet_url text,p_expected_version integer,p_idempotency_key text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare actor uuid := app_private.require_actor(); o app_private.occurrences%rowtype; link text; context jsonb;
begin
  perform app_private.require_role(actor,'tutor');
  if not app_private.payment_verified_account(actor) then raise exception 'VERIFIED_ACCOUNT_REQUIRED'; end if;
  o := app_private.booking_lock_occurrence(p_occurrence_id);
  if not exists (select 1 from app_private.tutors t where t.id=o.tutor_id and t.account_id=actor and t.approved_profile_version_id is not null) then
    raise exception 'FORBIDDEN' using errcode='42501';
  end if;
  link := app_private.normalize_instructor_meet_url(p_meet_url);
  context := app_private.booking_begin(actor,'set_instructor_meet_link',jsonb_build_object('occurrence_id',o.id,'meet_url',link,'expected_version',p_expected_version),p_idempotency_key);
  if context->>'replay_result' is not null then return context->'replay_result'; end if;
  if o.version is distinct from p_expected_version then raise exception 'VERSION_CONFLICT'; end if;
  if o.state not in ('forming','confirmed','in_progress') or o.end_at<=clock_timestamp() then raise exception 'STATE_CONFLICT'; end if;
  update app_private.occurrences set instructor_meet_url=link,version=version+1,updated_at=clock_timestamp() where id=o.id returning * into o;
  return app_private.booking_finish(context,o.id,o.version,'{}'::jsonb,'occurrence_updated',jsonb_build_object('occurrence_id',o.id));
end $$;
notify pgrst,'reload schema';
