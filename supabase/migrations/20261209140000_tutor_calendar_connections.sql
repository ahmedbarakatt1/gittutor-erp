-- Legacy pool identities remain unowned. Never infer ownership from an email,
-- approved_by (which can be a dual-role account), or an existing booking.
alter table app_private.provider_connections
  add column owner_tutor_id uuid references app_private.tutors(id),
  add constraint tutor_calendar_primary check (owner_tutor_id is null or calendar_id='primary'),
  add constraint tutor_calendar_subject check (owner_tutor_id is null or mode<>'google' or google_subject is not null);
create unique index tutor_calendar_one_owner on app_private.provider_connections(owner_tutor_id)
  where owner_tutor_id is not null;
-- calendar_google_subject already includes every non-null subject (even revoked rows).
create trigger tutor_calendar_owner_immutable before update on app_private.provider_connections
  for each row when (old.owner_tutor_id is distinct from new.owner_tutor_id)
  execute function app_private.reject_immutable_change();
create trigger tutor_calendar_subject_immutable before update on app_private.provider_connections
  for each row when (old.owner_tutor_id is not null and old.google_subject is not null and old.google_subject is distinct from new.google_subject)
  execute function app_private.reject_immutable_change();

grant create on schema api,app_private to git_tutor_commands;

create function app_private.tutor_calendar_owner(p_actor uuid) returns uuid
language plpgsql security definer set search_path='' as $$
declare owner_id uuid;
begin
  perform app_private.require_role(p_actor,'tutor');
  if not app_private.payment_verified_account(p_actor) then raise exception 'VERIFIED_ACCOUNT_REQUIRED'; end if;
  select t.id into owner_id from app_private.tutors t join app_private.tutor_profile_versions p
    on p.id=t.approved_profile_version_id and p.tutor_id=t.id and p.state='approved'
    where t.account_id=p_actor for share of t,p;
  if not found then raise exception 'FORBIDDEN' using errcode='42501'; end if;
  return owner_id;
end $$;

create function api.get_my_tutor_calendar() returns jsonb language plpgsql security definer set search_path='' as $$
declare owner_id uuid:=app_private.tutor_calendar_owner(app_private.require_actor()); c app_private.provider_connections%rowtype;
begin
  select * into c from app_private.provider_connections where owner_tutor_id=owner_id;
  return jsonb_build_object('connection_id',c.id,'version',coalesce(c.version,0),'state',coalesce(c.state,'not_connected'),
    'organizer_email',c.organizer_email,'last_verified_at',c.verified_at,'integration_state',
    case when c.mode='fake' or (c.id is null and app_private.catalog_environment() in ('development','test')) then 'simulated'
      when c.state='connected' and c.verified_at is not null then 'verified' else 'verification_required' end);
end $$;

-- Keep pending cleanup jobs distinct from current booking jobs.
create or replace function app_private.calendar_wake_sessions(
  organizer uuid, released tstzmultirange default null
) returns void language plpgsql security definer set search_path='' as $$
declare target record; owner_id uuid;
begin
  select owner_tutor_id into owner_id from app_private.provider_connections where id=organizer;
  if released is null and exists(select 1 from app_private.provider_connections c
    where c.id=organizer and c.mode='google' and c.verified_at is null) then return; end if;
  for target in
    select o.id,o.version
    from app_private.occurrences o
    left join app_private.calendar_events m on m.occurrence_id=o.id
    left join app_private.calendar_capacity_waits w on w.occurrence_id=o.id
    where o.state in ('confirmed','in_progress','cancelled') and o.end_at>now()
      and (m.occurrence_id is not null or o.state<>'cancelled')
      and (m.occurrence_id is not null or not exists (
        select 1 from app_private.calendar_booking_pilots p where p.occurrence_id=o.id))
      and (m.connection_id=organizer or (m.occurrence_id is null and (owner_id is null or owner_id=o.tutor_id)))
      and (released is null or (w.occurrence_version=o.version and
        released && tstzrange(o.start_at,o.end_at,'[)')))
      and not exists (select 1 from app_private.domain_events e join app_private.outbox_jobs j on j.event_id=e.id
        where e.aggregate_id=o.id and j.purpose='calendar.sync' and j.state='pending' and e.event_type<>'calendar_room_retired')
  loop
    perform app_private.enqueue_event(gen_random_uuid(),'calendar_connection_changed',target.id,
      jsonb_build_object('occurrence_id',target.id,'occurrence_version',target.version),'calendar.sync');
  end loop;
end $$;

-- Private compatibility seam for lifecycle workers; do not trust a caller's owner ID.
create function app_private.wake_tutor_calendar(p_owner uuid,p_connection uuid) returns void
language sql security definer set search_path='' as $$
  select app_private.calendar_wake_sessions(c.id) from app_private.provider_connections c
  where c.id=p_connection and c.owner_tutor_id=p_owner
$$;

-- All callers serialize first writes with the existing allocator. Creation is
-- null ID + null/zero version; changing any existing row requires its exact ID/version.
create function app_private.tutor_calendar_target(p_owner uuid,p_id uuid,p_expected integer)
returns app_private.provider_connections language plpgsql security definer set search_path='' as $$
declare c app_private.provider_connections%rowtype;
begin
  select * into c from app_private.provider_connections where owner_tutor_id=p_owner for update;
  if p_id is null then
    if coalesce(p_expected,0)<>0 then raise exception 'VERSION_CONFLICT'; end if;
    if c.id is not null then raise exception 'STATE_CONFLICT'; end if;
  else
    if c.id is distinct from p_id then raise exception 'NOT_FOUND'; end if;
    if c.version is distinct from p_expected then raise exception 'VERSION_CONFLICT'; end if;
  end if;
  return c;
end $$;

create function api.mutate_tutor_calendar(p_action text,p_connection_id uuid,p_expected_version integer,p_idempotency_key text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare actor uuid:=app_private.require_actor(); owner_id uuid:=app_private.tutor_calendar_owner(actor);
  c app_private.provider_connections%rowtype; ctx jsonb;
begin
  if p_action is null or p_action not in ('connect','reconnect','recheck','disconnect') or
    ((p_action='connect')<>(p_connection_id is null)) then raise exception 'VALIDATION_ERROR'; end if;
  if p_action<>'disconnect' and app_private.catalog_environment() not in ('test','development') then raise exception 'FORBIDDEN'; end if;
  ctx:=app_private.booking_begin(actor,'mutate_tutor_calendar',jsonb_build_object('action',p_action,
    'connection_id',p_connection_id,'expected_version',p_expected_version),p_idempotency_key);
  if ctx->'replay_result'<>'null'::jsonb then return ctx->'replay_result'; end if;
  perform app_private.calendar_lock_allocator();
  c:=app_private.tutor_calendar_target(owner_id,p_connection_id,p_expected_version);
  if p_action='connect' then
    insert into app_private.provider_connections(id,provider,mode,state,approved_by,owner_tutor_id,organizer_email,calendar_id,verified_at)
      select gen_random_uuid(),'google','fake','connected',actor,owner_id,u.email,'primary',null from app_private.auth_account(actor) u
      returning * into strict c;
  elsif p_action='disconnect' then
    if c.state='revoked' then raise exception 'STATE_CONFLICT'; end if;
    update app_private.provider_connections set state='revoked',credential_version=null,verified_at=null,
      version=version+1,updated_at=clock_timestamp() where id=c.id returning * into c;
  else
    if c.mode<>'fake' or (p_action='recheck' and c.state<>'connected') then raise exception 'STATE_CONFLICT'; end if;
    update app_private.provider_connections set state='connected',verified_at=case when p_action='recheck' then clock_timestamp() end,updated_at=clock_timestamp(),
      version=case when p_action='reconnect' then version+1 else version end where id=c.id returning * into c;
  end if;
  if p_action in ('connect','reconnect') then perform app_private.calendar_wake_sessions(c.id); end if;
  return app_private.booking_finish(ctx,c.id,c.version,jsonb_build_object('connection_id',c.id),
    'tutor_calendar_'||p_action,jsonb_build_object('connection_id',c.id));
end $$;

-- Physically separate from admin requests. Even a tutor who is also an admin
-- cannot present a tutor handshake to a legacy admin reader or finalizer.
create table app_private.tutor_calendar_consent_requests (
  id uuid primary key default gen_random_uuid(), connection_id uuid not null,
  owner_tutor_id uuid not null references app_private.tutors(id),
  actor_account_id uuid not null references app_private.accounts(id), session_id uuid not null,
  expected_version integer not null check (expected_version>=0),
  command_id uuid not null unique, expires_at timestamptz not null default clock_timestamp()+interval '10 minutes',
  claimed_at timestamptz, finished_at timestamptz,
  check (finished_at is null or claimed_at is not null)
);
alter table app_private.tutor_calendar_consent_requests enable row level security;
revoke all on app_private.tutor_calendar_consent_requests from public,anon,authenticated,service_role,git_tutor_worker;
grant select,insert,update(claimed_at,finished_at) on app_private.tutor_calendar_consent_requests to git_tutor_commands;
create policy tutor_consent_commands on app_private.tutor_calendar_consent_requests to git_tutor_commands using(true) with check(true);

create function api.begin_tutor_calendar_consent(p_connection_id uuid,p_expected_version integer,p_idempotency_key text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare actor uuid:=app_private.require_actor(); owner_id uuid:=app_private.tutor_calendar_owner(actor);
  sid uuid:=(current_setting('request.jwt.claims',true)::jsonb->>'session_id')::uuid; ctx jsonb;
  c app_private.provider_connections%rowtype; r app_private.tutor_calendar_consent_requests%rowtype;
begin
  ctx:=app_private.booking_begin(actor,'begin_tutor_calendar_consent',jsonb_build_object('connection_id',p_connection_id,
    'expected_version',p_expected_version,'session_id',sid),p_idempotency_key);
  if ctx->'replay_result'<>'null'::jsonb then return ctx->'replay_result'; end if;
  perform app_private.calendar_lock_allocator();
  c:=app_private.tutor_calendar_target(owner_id,p_connection_id,p_expected_version);
  if c.id is not null and c.mode<>'google' then raise exception 'STATE_CONFLICT'; end if;
  insert into app_private.tutor_calendar_consent_requests(connection_id,owner_tutor_id,actor_account_id,session_id,expected_version,command_id)
    values(coalesce(c.id,gen_random_uuid()),owner_id,actor,sid,coalesce(c.version,0),(ctx->>'command_id')::uuid) returning * into r;
  return app_private.booking_finish(ctx,r.id,1,jsonb_build_object('request_id',r.id,'connection_id',r.connection_id,'expires_at',r.expires_at),
    'tutor_calendar_consent_requested',jsonb_build_object('request_id',r.id));
end $$;

create function api.claim_tutor_calendar_consent(p_request_id uuid,p_connection_id uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare actor uuid:=app_private.require_actor(); owner_id uuid:=app_private.tutor_calendar_owner(actor);
  sid uuid:=(current_setting('request.jwt.claims',true)::jsonb->>'session_id')::uuid; r app_private.tutor_calendar_consent_requests%rowtype;
begin
  select * into r from app_private.tutor_calendar_consent_requests where id=p_request_id and connection_id=p_connection_id
    and actor_account_id=actor and owner_tutor_id=owner_id and session_id=sid for update;
  if not found or r.claimed_at is not null or r.expires_at<=clock_timestamp() then raise exception 'AUTH_REQUIRED'; end if;
  perform app_private.calendar_lock_allocator();
  perform app_private.tutor_calendar_target(owner_id,case when r.expected_version>0 then r.connection_id end,r.expected_version);
  update app_private.tutor_calendar_consent_requests set claimed_at=clock_timestamp() where id=r.id;
  return jsonb_build_object('request_id',r.id,'connection_id',r.connection_id,'expires_at',r.expires_at);
end $$;

create function app_private.finish_tutor_calendar_consent(p_request_id uuid,p_connection_id uuid,p_credential_version uuid,
  p_email text,p_envelope jsonb,p_key_id text,p_subject text,p_verified boolean)
returns jsonb language plpgsql security definer set search_path='' as $$
declare r app_private.tutor_calendar_consent_requests%rowtype; c app_private.provider_connections%rowtype;
  owner_id uuid; email text:=lower(p_email); env text:=app_private.catalog_environment(); next_state text;
  proof_at timestamptz; claims jsonb:=nullif(current_setting('request.jwt.claims',true),'')::jsonb;
begin
  select * into r from app_private.tutor_calendar_consent_requests where id=p_request_id and connection_id=p_connection_id for update;
  if not found or r.claimed_at is null or r.finished_at is not null or r.expires_at<=clock_timestamp()
    or not app_private.auth_session_active(r.actor_account_id,r.session_id) then raise exception 'AUTH_REQUIRED'; end if;
  -- The worker normally has no JWT. If the caller carries claims, they must
  -- match the same session that spent the one-use claim before code exchange.
  if claims is not null and (app_private.require_actor() is distinct from r.actor_account_id
    or claims->>'session_id' is distinct from r.session_id::text) then raise exception 'AUTH_REQUIRED'; end if;
  owner_id:=app_private.tutor_calendar_owner(r.actor_account_id);
  if owner_id<>r.owner_tutor_id then raise exception 'FORBIDDEN'; end if;
  if p_credential_version is null or p_subject is null or length(p_subject) not between 1 and 255 or p_subject !~ '^[!-~]+$'
    or email is null or length(email) not between 3 and 254 or email !~ '^[^[:space:]@]+@[^[:space:]@]+$' or p_verified is null
    or not app_private.calendar_envelope_valid(p_envelope,p_key_id) then raise exception 'VALIDATION_ERROR'; end if;
  next_state:=case when env in ('development','test') then 'preview_connected' else 'connected' end;
  if p_verified and next_state='preview_connected' then raise exception 'FORBIDDEN'; end if;
  proof_at:=case when p_verified then clock_timestamp() end;
  perform app_private.calendar_lock_allocator();
  c:=app_private.tutor_calendar_target(owner_id,case when r.expected_version>0 then r.connection_id end,r.expected_version);
  if c.id is not null and (c.mode<>'google' or c.google_subject is distinct from p_subject) then raise exception 'STATE_CONFLICT'; end if;
  -- Never adopt a legacy grant, even by matching email, and never release a
  -- subject to another instructor on disconnect. The global unique index is
  -- the final arbiter; this check also covers older email-only identities.
  if exists(select 1 from app_private.provider_connections other where other.id<>r.connection_id and other.mode='google'
    and (other.google_subject=p_subject or lower(other.organizer_email)=email or lower(other.calendar_id)=email)) then raise exception 'STATE_CONFLICT'; end if;
  if c.id is null then
    insert into app_private.provider_connections(id,provider,mode,state,organizer_email,google_subject,calendar_id,approved_by,
      owner_tutor_id,credential_version,verified_at) values(r.connection_id,'google','google',next_state,email,p_subject,'primary',
      r.actor_account_id,owner_id,p_credential_version,proof_at) returning * into c;
  else
    update app_private.provider_connections set state=next_state,organizer_email=email,credential_version=p_credential_version,
      verified_at=proof_at,updated_at=clock_timestamp(),version=version+1 where id=c.id returning * into c;
  end if;
  insert into app_private.provider_credential_versions(id,connection_id,encrypted_credentials,credential_key_id)
    values(p_credential_version,c.id,p_envelope,p_key_id);
  update app_private.tutor_calendar_consent_requests set finished_at=clock_timestamp() where id=r.id;
  insert into app_private.audit_events(actor_account_id,command_id,action,aggregate_id,details)
    values(r.actor_account_id,r.command_id,'tutor_calendar_consent_finished',c.id,jsonb_build_object('version',c.version,'verified',p_verified));
  if p_verified then perform app_private.calendar_wake_sessions(c.id); end if;
  return jsonb_build_object('connection_id',c.id,'version',c.version,'integration_state',
    case when proof_at is not null then 'verified' else 'verification_required' end);
end $$;

alter function api.begin_tutor_calendar_consent(uuid,integer,text) owner to git_tutor_commands;
alter function api.claim_tutor_calendar_consent(uuid,uuid) owner to git_tutor_commands;
alter function app_private.finish_tutor_calendar_consent(uuid,uuid,uuid,text,jsonb,text,text,boolean) owner to git_tutor_commands;
revoke all on function api.begin_tutor_calendar_consent(uuid,integer,text),api.claim_tutor_calendar_consent(uuid,uuid),
  app_private.finish_tutor_calendar_consent(uuid,uuid,uuid,text,jsonb,text,text,boolean) from public,anon,authenticated,service_role,git_tutor_worker;
grant execute on function api.begin_tutor_calendar_consent(uuid,integer,text),api.claim_tutor_calendar_consent(uuid,uuid) to authenticated;
grant execute on function app_private.finish_tutor_calendar_consent(uuid,uuid,uuid,text,jsonb,text,text,boolean) to git_tutor_worker;

alter function app_private.wake_tutor_calendar(uuid,uuid) owner to git_tutor_commands;
alter function app_private.tutor_calendar_owner(uuid) owner to git_tutor_commands;
alter function app_private.tutor_calendar_target(uuid,uuid,integer) owner to git_tutor_commands;
alter function api.get_my_tutor_calendar() owner to git_tutor_commands;
alter function api.mutate_tutor_calendar(text,uuid,integer,text) owner to git_tutor_commands;
revoke all on function app_private.wake_tutor_calendar(uuid,uuid),app_private.tutor_calendar_owner(uuid),app_private.tutor_calendar_target(uuid,uuid,integer),
  api.get_my_tutor_calendar(),api.mutate_tutor_calendar(text,uuid,integer,text)
  from public,anon,authenticated,service_role,git_tutor_worker;
grant execute on function api.get_my_tutor_calendar(),api.mutate_tutor_calendar(text,uuid,integer,text) to authenticated;
-- Pool management remains admin-only AND ownerless, including implicit defaults.
create or replace function api.list_calendar_connections() returns jsonb language plpgsql security definer set search_path='' as $$
begin
  perform app_private.require_role(app_private.require_actor(),'admin');
  return (select coalesce(jsonb_agg(app_private.calendar_summary(c) order by
    (state='preview_connected') desc,(state='connected') desc,created_at,id),'[]'::jsonb)
    from app_private.provider_connections c where c.owner_tutor_id is null);
end $$;

create or replace function api.get_calendar_connection() returns jsonb language plpgsql security definer set search_path='' as $$
declare c app_private.provider_connections%rowtype;
begin
  perform app_private.require_role(app_private.require_actor(),'admin');
  select * into c from app_private.provider_connections where owner_tutor_id is null order by (state='preview_connected') desc,(state='connected') desc,created_at desc,id desc limit 1;
  return app_private.calendar_summary(c);
end $$;

create or replace function app_private.calendar_fake_command(command_name text, target uuid, expected integer, command_key text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare actor uuid:=app_private.require_actor(); ctx jsonb; c app_private.provider_connections%rowtype;
  cid uuid:=gen_random_uuid(); addr text; request_body jsonb:='{}';
begin
  perform app_private.require_role(actor,'admin');
  if app_private.catalog_environment() not in ('development','test') then raise exception 'FORBIDDEN'; end if;
  if command_name='reconnect_fake_calendar_organizer' then
    request_body:=jsonb_build_object('connection_id',target,'expected_version',expected);
  end if;
  ctx:=app_private.booking_begin(actor,command_name,request_body,command_key);
  if ctx->'replay_result'<>'null'::jsonb then return ctx->'replay_result'; end if;
  perform app_private.calendar_lock_allocator();
  if command_name='reconnect_fake_calendar_organizer' then
    select * into c from app_private.provider_connections where id=target and owner_tutor_id is null and mode='fake' for update;
    if c.id is null then raise exception 'NOT_FOUND'; end if;
    if c.version is distinct from expected then raise exception 'VERSION_CONFLICT'; end if;
    if exists (select 1 from app_private.provider_connections other where other.owner_tutor_id is null and other.mode='fake' and other.state='connected'
      and other.id<>c.id and other.calendar_id=c.calendar_id) then raise exception 'STATE_CONFLICT'; end if;
    update app_private.provider_connections set state='connected',approved_by=actor,
      version=version+1,updated_at=now() where id=c.id returning * into c;
  elsif command_name='connect_fake_calendar' then
    select * into c from app_private.provider_connections where owner_tutor_id is null and mode='fake' and state='connected'
      order by (calendar_id='synthetic@example.test') desc,created_at,id limit 1;
    if c.id is null then
      select * into c from app_private.provider_connections where owner_tutor_id is null and mode='fake' and calendar_id='synthetic@example.test'
        order by updated_at desc,id limit 1 for update;
      if c.id is not null then
        update app_private.provider_connections set state='connected',approved_by=actor,
          version=version+1,updated_at=now() where id=c.id returning * into c;
      end if;
    end if;
  elsif command_name<>'add_fake_calendar_organizer' then raise exception 'VALIDATION_ERROR';
  end if;
  if c.id is null then
    addr:=case when command_name='connect_fake_calendar' and not exists (
      select 1 from app_private.provider_connections where owner_tutor_id is null and mode='fake' and state='connected' and calendar_id='synthetic@example.test')
      then 'synthetic@example.test' else 'room-'||cid||'@example.test' end;
    insert into app_private.provider_connections(id,provider,mode,state,organizer_email,calendar_id,approved_by)
      values(cid,'google','fake','connected',case when addr='synthetic@example.test' then 'organizer@example.test' else addr end,addr,actor)
      returning * into c;
  end if;
  perform app_private.calendar_wake_sessions(c.id);
  perform set_config('response.status','201',true);
  return app_private.booking_finish(ctx,c.id,c.version,jsonb_build_object('connection_id',c.id,'integration_state','simulated'),
    'calendar_connected',jsonb_build_object('connection_id',c.id));
end $$;

create or replace function api.create_calendar_reconnection_request(p_connection_id uuid,p_expected_version integer,p_idempotency_key text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare actor uuid:=app_private.require_actor(); ctx jsonb; c app_private.provider_connections%rowtype;
  r app_private.calendar_connection_requests%rowtype;
begin
  perform app_private.require_role(actor,'admin');
  ctx:=app_private.booking_begin(actor,'create_calendar_reconnection_request',
    jsonb_build_object('connection_id',p_connection_id,'expected_version',p_expected_version),p_idempotency_key);
  if ctx->'replay_result'<>'null'::jsonb then return ctx->'replay_result'; end if;
  select * into c from app_private.provider_connections where id=p_connection_id and owner_tutor_id is null and mode='google' for update;
  if c.id is null then raise exception 'NOT_FOUND'; end if;
  if c.version is distinct from p_expected_version then raise exception 'VERSION_CONFLICT'; end if;
  insert into app_private.calendar_connection_requests(connection_id,expected_connection_version,actor_account_id,session_id,command_id)
    values(c.id,c.version,actor,(current_setting('request.jwt.claims',true)::jsonb->>'session_id')::uuid,(ctx->>'command_id')::uuid)
    returning * into r;
  perform set_config('response.status','201',true);
  return app_private.booking_finish(ctx,r.id,1,jsonb_build_object('request_id',r.id,'connection_id',c.id,'expires_at',r.expires_at),
    'calendar_connection_requested',jsonb_build_object('request_id',r.id));
end $$;

create or replace function app_private.record_simulated_room_check(actor uuid,session_id uuid,target uuid,expected integer,command_key text)
returns void language plpgsql security definer set search_path='' as $$
declare ctx jsonb; c app_private.provider_connections%rowtype;
begin
  if app_private.catalog_environment() not in ('test','development') then raise exception 'FORBIDDEN'; end if;
  if not app_private.auth_session_active(actor,session_id) or not app_private.payment_verified_account(actor)
    then raise exception 'AUTH_REQUIRED'; end if;
  perform app_private.require_role(actor,'admin');
  ctx:=app_private.booking_begin(actor,'recheck_simulated_room',jsonb_build_object('connection_id',target,'expected_version',expected),command_key);
  if ctx->'replay_result'<>'null'::jsonb then return; end if;
  select * into c from app_private.provider_connections where id=target and owner_tutor_id is null and mode='fake' for update;
  if c.id is null then raise exception 'NOT_FOUND'; end if;
  if c.version is distinct from expected then raise exception 'VERSION_CONFLICT'; end if;
  if c.state<>'connected' then raise exception 'STATE_CONFLICT'; end if;
  insert into app_private.command_results(id,actor_account_id,command_name,idempotency_key,request_hash,result)
    values((ctx->>'command_id')::uuid,actor,ctx->>'command_name',command_key,ctx->>'request_hash',jsonb_build_object('version',c.version));
  insert into app_private.audit_events(actor_account_id,command_id,action,aggregate_id,details)
    values(actor,(ctx->>'command_id')::uuid,'simulated_room_verified',c.id,jsonb_build_object('connection_version',c.version));
end $$;

create or replace function app_private.validate_calendar_pilot() returns trigger
language plpgsql security definer set search_path='' as $$
declare o app_private.occurrences%rowtype;
begin
  o := app_private.booking_lock_occurrence(new.occurrence_id);
  if app_private.catalog_environment() not in ('test','development')
    or o.state <> 'forming' or o.format <> 'private' or o.capacity <> 1
    or o.tutor_id <> new.tutor_id or o.start_at <> new.start_at or o.end_at <> new.end_at
    or o.start_at <= now()
    or exists (select 1 from app_private.enrollments where occurrence_id=o.id)
    or exists (select 1 from app_private.waitlist_entries where occurrence_id=o.id)
    or exists (select 1 from app_private.calendar_events where occurrence_id=o.id)
    or not exists (
      select 1 from app_private.provider_connections c where c.id=new.connection_id and c.owner_tutor_id is null and c.version=new.connection_version
      and c.state='preview_connected' and c.mode='google' and c.verified_at is not null
      and app_private.has_role(c.approved_by,'admin') and app_private.payment_verified_account(c.approved_by)
    ) then raise exception 'STATE_CONFLICT';
  end if;
  return new;
end $$;

create or replace function app_private.calendar_save_grant(p_request_id uuid,p_connection_id uuid,p_credential_version uuid,
  p_organizer_email text,p_calendar_id text,p_encrypted_credentials jsonb,p_credential_key_id text,p_subject text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare r app_private.calendar_connection_requests%rowtype; c app_private.provider_connections%rowtype;
  email text:=lower(btrim(p_organizer_email)); next_state text; effective_calendar text;
begin
  select * into r from app_private.calendar_connection_requests where id=p_request_id for update;
  if r.id is null or r.connection_id is distinct from p_connection_id or r.expires_at<=clock_timestamp()
    or not app_private.auth_session_active(r.actor_account_id,r.session_id) or not app_private.payment_verified_account(r.actor_account_id)
    then raise exception 'AUTH_REQUIRED'; end if;
  perform app_private.require_role(r.actor_account_id,'admin');
  if p_credential_version is null or email is null or length(email) not between 3 and 254 or email !~ '^[^[:space:]@]+@[^[:space:]@]+$'
    or p_calendar_id is null or length(btrim(p_calendar_id)) not between 1 and 500
    or not app_private.calendar_envelope_valid(p_encrypted_credentials,p_credential_key_id)
    then raise exception 'VALIDATION_ERROR'; end if;
  perform app_private.calendar_lock_allocator();
  select * into c from app_private.provider_connections where id=r.connection_id for update;
  if c.owner_tutor_id is not null then raise exception 'NOT_FOUND'; end if;
  if r.consumed_at is not null then
    if c.credential_version is distinct from p_credential_version then raise exception 'IDEMPOTENCY_CONFLICT'; end if;
    return jsonb_build_object('connection_id',c.id,'version',c.version,'integration_state','verification_required');
  end if;
  next_state:=case when app_private.catalog_environment() in ('development','test') then 'preview_connected' else 'connected' end;
  if r.expected_connection_version is not null then
    if c.version is distinct from r.expected_connection_version then raise exception 'VERSION_CONFLICT'; end if;
    if c.mode<>'google' or (c.google_subject is not null and c.google_subject is distinct from p_subject)
      or (c.google_subject is null and lower(c.organizer_email)<>email) then raise exception 'STATE_CONFLICT'; end if;
  elsif c.id is not null then raise exception 'STATE_CONFLICT';
  end if;
  effective_calendar:=coalesce(c.calendar_id,btrim(p_calendar_id));
  if exists (select 1 from app_private.provider_connections other where other.id<>r.connection_id and other.mode='google'
    and (other.google_subject=p_subject or (
      (r.expected_connection_version is null or other.owner_tutor_id is not null or other.state in ('connected','preview_connected')) and (
        lower(other.organizer_email)=email or
        lower(case when other.calendar_id='primary' then other.organizer_email else other.calendar_id end)=
        lower(case when effective_calendar='primary' then email else effective_calendar end)))))
    then raise exception 'STATE_CONFLICT'; end if;
  if c.id is null then
    insert into app_private.provider_connections(id,provider,mode,state,organizer_email,calendar_id,approved_by,credential_version,google_subject)
      values(r.connection_id,'google','google',next_state,email,effective_calendar,r.actor_account_id,p_credential_version,p_subject)
      returning * into c;
  else
    update app_private.provider_connections set state=next_state,google_subject=p_subject,organizer_email=email,approved_by=r.actor_account_id,
      credential_version=p_credential_version,version=version+1,verified_at=null,updated_at=now() where id=c.id returning * into c;
  end if;
  insert into app_private.provider_credential_versions(id,connection_id,encrypted_credentials,credential_key_id)
    values(p_credential_version,c.id,p_encrypted_credentials,p_credential_key_id);
  update app_private.calendar_connection_requests set consumed_at=now() where id=r.id;
  if next_state='connected' then perform app_private.calendar_wake_sessions(c.id); end if;
  insert into app_private.audit_events(actor_account_id,command_id,action,aggregate_id,details)
    values(r.actor_account_id,r.command_id,'calendar_connection_authorized',c.id,jsonb_build_object('credential_version',p_credential_version));
  return jsonb_build_object('connection_id',c.id,'version',c.version,'integration_state','verification_required');
end $$;

create or replace function app_private.verify_calendar_organizer(p_request_id uuid,p_connection_id uuid,p_expected_version integer,p_credential_version uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare r app_private.calendar_connection_requests%rowtype; c app_private.provider_connections%rowtype;
begin
  if app_private.catalog_environment()<>'production' then raise exception 'FORBIDDEN'; end if;
  select * into r from app_private.calendar_connection_requests where id=p_request_id for update;
  if r.id is null or r.connection_id is distinct from p_connection_id or r.consumed_at is null or r.expires_at<=clock_timestamp()
     or not app_private.auth_session_active(r.actor_account_id,r.session_id)
     or not app_private.payment_verified_account(r.actor_account_id) then raise exception 'AUTH_REQUIRED'; end if;
  perform app_private.require_role(r.actor_account_id,'admin');
  perform app_private.calendar_lock_allocator();
  select * into c from app_private.provider_connections where id=r.connection_id for update;
  if c.owner_tutor_id is not null then raise exception 'NOT_FOUND'; end if;
  if c.version is distinct from p_expected_version or c.credential_version is distinct from p_credential_version
    then raise exception 'VERSION_CONFLICT'; end if;
  if c.id is null or c.state<>'connected' or c.mode<>'google' or c.approved_by<>r.actor_account_id
    or not exists (select 1 from app_private.audit_events a where a.command_id=r.command_id and a.aggregate_id=c.id
      and a.actor_account_id=r.actor_account_id and a.action='calendar_connection_authorized'
      and a.details->>'credential_version'=p_credential_version::text)
    then raise exception 'STATE_CONFLICT'; end if;
  if c.verified_at is null then
    update app_private.provider_connections set verified_at=clock_timestamp(),updated_at=now() where id=c.id;
    insert into app_private.audit_events(actor_account_id,command_id,action,aggregate_id,details)
      values(r.actor_account_id,r.command_id,'calendar_organizer_verified',c.id,
        jsonb_build_object('connection_version',c.version,'credential_version',p_credential_version));
    perform app_private.calendar_wake_sessions(c.id);
  end if;
  return jsonb_build_object('connection_id',c.id,'version',c.version,'integration_state','verified');
end $$;

create or replace function api.revoke_calendar_connection(p_connection_id uuid,p_expected_version integer,p_idempotency_key text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare actor uuid:=app_private.require_actor(); ctx jsonb; c app_private.provider_connections%rowtype;
begin
  perform app_private.require_role(actor,'admin');
  ctx:=app_private.booking_begin(actor,'revoke_calendar_connection',jsonb_build_object('connection_id',p_connection_id,
    'expected_version',p_expected_version),p_idempotency_key);
  if ctx->'replay_result'<>'null'::jsonb then return ctx->'replay_result'; end if;
  select * into c from app_private.provider_connections where id=p_connection_id and owner_tutor_id is null for update;
  if not found then raise exception 'NOT_FOUND'; end if;
  if p_expected_version is distinct from c.version then raise exception 'VERSION_CONFLICT'; end if;
  update app_private.provider_connections set state='revoked',version=version+1,updated_at=now() where id=c.id;
  return app_private.booking_finish(ctx,c.id,c.version+1,'{}','calendar_connection_revoked',jsonb_build_object('connection_id',c.id));
end $$;

revoke create on schema api,app_private from git_tutor_commands;
notify pgrst,'reload schema';
