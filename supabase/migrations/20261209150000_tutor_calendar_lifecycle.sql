-- An assignment change permanently ends an occurrence-specific pilot, even
-- if no provider event existed yet (including A -> B -> A before dispatch).
alter table app_private.occurrences add column calendar_assignment_changed boolean not null default false;

-- Pins are capabilities, not a pool. Never infer ownership from an email address.
-- Retired rows do not contain a join URL. Their original provider identity and
-- reservations survive an ambiguous create/delete and every later reassignment.
create table app_private.calendar_retired_rooms (
  occurrence_id uuid not null references app_private.occurrences(id),
  meeting_generation integer not null,
  tutor_id uuid not null references app_private.tutors(id),
  connection_id uuid not null references app_private.provider_connections(id),
  original_connection_version integer not null,
  provider_event_id text not null, conference_request_id uuid not null,
  occurrence_version integer not null, start_at timestamptz not null, end_at timestamptz not null,
  reserved_slots tstzmultirange not null, legacy_schedule_unknown boolean not null,
  status text not null default 'pending' check(status in ('pending','unknown','attention','deleted')),
  attempts integer not null default 0, safe_error_code text,
  primary key(occurrence_id,meeting_generation), unique(connection_id,provider_event_id)
);
alter table app_private.calendar_retired_rooms enable row level security;
revoke all on app_private.calendar_retired_rooms from public,anon,authenticated,service_role,git_tutor_worker;
grant select,insert,update(status,attempts,safe_error_code) on app_private.calendar_retired_rooms to git_tutor_commands;
create policy calendar_commands on app_private.calendar_retired_rooms to git_tutor_commands using(true) with check(true);
grant delete on app_private.calendar_events to git_tutor_commands;
grant create on schema app_private to git_tutor_commands;

-- Keep a per-lease dispatch receipt when the mutable lease moves on. Late
-- replies may append redacted evidence, never authorize another API operation.
create table app_private.calendar_dispatch_receipts (
  job_id uuid not null references app_private.outbox_jobs(id), lease_token uuid not null,
  occurrence_id uuid not null, occurrence_version integer not null, connection_id uuid not null,
  connection_version integer not null, meeting_generation integer not null, provider_event_id text not null,
  primary key(job_id,lease_token,occurrence_version,connection_version,meeting_generation)
);
alter table app_private.calendar_dispatch_receipts enable row level security;
revoke all on app_private.calendar_dispatch_receipts from public,anon,authenticated,service_role,git_tutor_worker;
grant select,insert on app_private.calendar_dispatch_receipts to git_tutor_commands;
create policy calendar_commands on app_private.calendar_dispatch_receipts to git_tutor_commands using(true) with check(true);
insert into app_private.calendar_dispatch_receipts
  select d.job_id,d.lease_token,d.occurrence_id,d.occurrence_version,d.connection_id,d.connection_version,d.meeting_generation,m.provider_event_id
    from app_private.calendar_dispatches d join app_private.calendar_events m using(occurrence_id,connection_id);
create function app_private.calendar_record_dispatch() returns trigger language plpgsql security definer set search_path='' as $$
declare event text;
begin
  select m.provider_event_id into event from app_private.calendar_events m where m.occurrence_id=new.occurrence_id
    and m.connection_id=new.connection_id and m.meeting_generation=new.meeting_generation;
  if event is null then
    select r.provider_event_id into strict event from app_private.calendar_retired_rooms r where r.occurrence_id=new.occurrence_id
      and r.connection_id=new.connection_id and r.meeting_generation=new.meeting_generation;
  end if;
  insert into app_private.calendar_dispatch_receipts values(new.job_id,new.lease_token,new.occurrence_id,new.occurrence_version,
    new.connection_id,new.connection_version,new.meeting_generation,event) on conflict do nothing;
  return null;
end $$;
create trigger calendar_record_dispatch after insert or update on app_private.calendar_dispatches for each row execute function app_private.calendar_record_dispatch();

create function app_private.calendar_retire_assignment() returns trigger
language plpgsql security definer set search_path='' as $$
declare m app_private.calendar_events%rowtype;
begin
  perform app_private.calendar_lock_allocator();
  delete from app_private.calendar_events where occurrence_id=old.id returning * into m;
  if found then
    insert into app_private.calendar_retired_rooms(occurrence_id,meeting_generation,tutor_id,connection_id,
      original_connection_version,provider_event_id,conference_request_id,occurrence_version,start_at,end_at,reserved_slots,legacy_schedule_unknown)
      values(old.id,m.meeting_generation,old.tutor_id,m.connection_id,m.connection_version,m.provider_event_id,
        m.conference_request_id,old.version,old.start_at,old.end_at,m.reserved_slots,m.legacy_schedule_unknown);
    perform app_private.enqueue_event(gen_random_uuid(),'calendar_room_retired',old.id,
      jsonb_build_object('occurrence_id',old.id,'retired_generation',m.meeting_generation),'calendar.sync');
  end if;
  new.calendar_assignment_changed:=true;
  new.meeting_status:='pending';
  return new;
end $$;
create trigger calendar_retire_assignment before update of tutor_id on app_private.occurrences
  for each row when(old.tutor_id is distinct from new.tutor_id) execute function app_private.calendar_retire_assignment();

create function app_private.calendar_grant_authorized(c app_private.provider_connections)
returns boolean language sql stable security definer set search_path='' as $$
  select app_private.payment_verified_account(c.approved_by) and case when c.owner_tutor_id is null then
    app_private.has_role(c.approved_by,'admin') else app_private.has_role(c.approved_by,'tutor') and exists(
      select 1 from app_private.tutors t join app_private.tutor_profile_versions p on p.id=t.approved_profile_version_id and p.tutor_id=t.id
      where t.id=c.owner_tutor_id and t.account_id=c.approved_by and p.state='approved') end
$$;

-- Keep the previous exact preview pilot and environment/verification fences.
alter function app_private.calendar_connection_in_scope(app_private.provider_connections,uuid) rename to calendar_verified_scope;
create function app_private.calendar_connection_in_scope(c app_private.provider_connections,target uuid)
returns boolean language sql stable security definer set search_path='' as $$
  select case when o.calendar_assignment_changed then
    c.owner_tutor_id is not null and c.owner_tutor_id=o.tutor_id and c.state='connected' and case when app_private.catalog_environment() in ('development','test')
      then c.mode='fake' else c.mode='google' and c.calendar_id='primary' and (c.verified_at is not null or (o.state='cancelled' and m.connection_id=c.id)) end
  else app_private.calendar_verified_scope(c,target) and case when c.owner_tutor_id is not null then
    c.owner_tutor_id=o.tutor_id and (c.mode='fake' or c.calendar_id='primary')
  else coalesce(m.connection_id=c.id,false) or exists(select 1 from app_private.calendar_booking_pilots p where p.occurrence_id=target and p.connection_id=c.id) end end
  from app_private.occurrences o left join app_private.calendar_events m on m.occurrence_id=o.id where o.id=target
$$;

create function app_private.calendar_can_clean(c app_private.provider_connections,r app_private.calendar_retired_rooms)
returns boolean language sql stable security definer set search_path='' as $$
  select c.id=r.connection_id and app_private.calendar_grant_authorized(c)
    and (c.owner_tutor_id is null or c.owner_tutor_id=r.tutor_id)
    and case when app_private.catalog_environment() in ('test','development') then
      (c.mode='fake' and c.state='connected') or (c.mode='google' and c.state='preview_connected' and c.verified_at is not null
       and exists(select 1 from app_private.calendar_booking_pilots p where p.occurrence_id=r.occurrence_id and p.tutor_id=r.tutor_id
         and p.connection_id=c.id and p.connection_version=c.version and p.connection_version=r.original_connection_version))
    else c.mode='google' and c.state='connected' end
$$;

create function app_private.calendar_prepare_retired(target uuid,generation integer,job uuid,token uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare r app_private.calendar_retired_rooms%rowtype; c app_private.provider_connections%rowtype;
begin
  select * into strict r from app_private.calendar_retired_rooms where occurrence_id=target and meeting_generation=generation for update;
  if r.status='deleted' then return jsonb_build_object('state','suppressed','reason','CALENDAR_DELETION_CONFIRMED'); end if;
  select * into c from app_private.provider_connections where id=r.connection_id for share;
  if not app_private.calendar_can_clean(c,r) then
    update app_private.calendar_retired_rooms set status='attention',safe_error_code='CALENDAR_AUTHORIZATION_REQUIRED'
      where occurrence_id=target and meeting_generation=generation;
    if r.status<>'attention' then perform app_private.enqueue_event(gen_random_uuid(),'meeting_provisioning_failed',target,
      jsonb_build_object('occurrence_id',target,'occurrence_version',r.occurrence_version),'notifications.route'); end if;
    return jsonb_build_object('state','suppressed','reason','CALENDAR_CONNECTION_REQUIRED');
  end if;
  insert into app_private.calendar_dispatches values(job,token,target,r.occurrence_version,c.id,c.version,generation)
    on conflict(job_id) do update set lease_token=excluded.lease_token,connection_version=excluded.connection_version;
  return jsonb_build_object('state','ready','mode',c.mode,'desired',jsonb_strip_nulls(jsonb_build_object(
    'occurrence_id',target,'occurrence_version',r.occurrence_version,'connection_id',c.id,'connection_version',c.version,
    'calendar_id',c.calendar_id,'organizer_email',case when c.owner_tutor_id is not null then c.organizer_email end,
    'provider_event_id',r.provider_event_id,'meeting_generation',generation,'conference_request_id',r.conference_request_id,
    'action','cancel','start_at',r.start_at,'end_at',r.end_at,'tutor_email','cancelled@example.test','title','Git Tutor session'))
    ||jsonb_build_object('credential_version',c.credential_version));
end $$;

create or replace function app_private.prepare_calendar_sync(p_occurrence_id uuid,p_job_id uuid,p_lease_token uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare o app_private.occurrences%rowtype; c app_private.provider_connections%rowtype;
  m app_private.calendar_events%rowtype; tutor_email text; slot tstzrange; has_authority boolean; generation integer;
begin
  perform app_private.calendar_assert_job(p_occurrence_id,p_job_id,p_lease_token);
  o:=app_private.booking_lock_occurrence(p_occurrence_id);
  select (e.payload->>'retired_generation')::integer into generation from app_private.outbox_jobs j
    join app_private.domain_events e on e.id=j.event_id where j.id=p_job_id and e.event_type='calendar_room_retired';
  if found then
    perform app_private.calendar_lock_allocator();
    perform app_private.calendar_assert_job(o.id,p_job_id,p_lease_token);
    return app_private.calendar_prepare_retired(o.id,generation,p_job_id,p_lease_token);
  end if;
  if o.state not in ('confirmed','in_progress','cancelled') then
    return jsonb_build_object('state','suppressed','reason','OCCURRENCE_NOT_ACTIVE');
  end if;
  select u.email into tutor_email from app_private.tutors t cross join lateral app_private.auth_account(t.account_id) u
    where t.id=o.tutor_id and app_private.has_role(t.account_id,'tutor') and app_private.payment_verified_account(t.account_id);
  if tutor_email is null and o.state<>'cancelled' then
    return jsonb_build_object('state','suppressed','reason','TUTOR_AUTHORITY_REQUIRED');
  end if;
  -- Cancellation only deletes this occurrence's recorded event. It sends no
  -- invitation even when the old tutor no longer has an active account.
  tutor_email:=coalesce((select p.tutor_google_email from app_private.calendar_booking_pilots p where p.occurrence_id=o.id and not o.calendar_assignment_changed),
    tutor_email,'cancelled@example.test');
  perform app_private.calendar_lock_allocator();
  perform app_private.calendar_assert_job(p_occurrence_id,p_job_id,p_lease_token);
  select * into m from app_private.calendar_events where occurrence_id=o.id for update;
  if o.state='cancelled' and m.occurrence_id is null then
    return jsonb_build_object('state','suppressed','reason','CALENDAR_EVENT_ABSENT');
  end if;
  slot:=tstzrange(o.start_at,o.end_at,'[)');
  -- Keep an existing room pinned, including across consent changes. A reschedule
  -- waits for that organizer rather than leaking/orphaning a second provider event.
  select pc.* into c from app_private.provider_connections pc
  where (m.occurrence_id is null or pc.id=m.connection_id)
    and pc.state in ('connected','preview_connected') and app_private.calendar_connection_in_scope(pc,o.id)
    and app_private.calendar_grant_authorized(pc)
    and (o.state='cancelled' or (m.reserved_slots @> slot and m.connection_id=pc.id) or not exists (
      select 1 from app_private.calendar_events other where other.connection_id=pc.id
        and other.occurrence_id<>o.id and (other.legacy_schedule_unknown or other.reserved_slots && slot)) and not exists (
      select 1 from app_private.calendar_retired_rooms r where r.connection_id=pc.id and r.status<>'deleted'
        and r.occurrence_id<>o.id and (r.legacy_schedule_unknown or r.reserved_slots && slot)))
  order by (pc.owner_tutor_id is not null) desc,pc.id limit 1 for share of pc;
  if c.id is null then
    select exists(select 1 from app_private.provider_connections pc where (m.occurrence_id is null or pc.id=m.connection_id)
      and pc.state in ('connected','preview_connected') and app_private.calendar_connection_in_scope(pc,o.id)
      and app_private.calendar_grant_authorized(pc)) into has_authority;
    if not has_authority then
      if o.meeting_status<>'failed' and o.state<>'cancelled' then
        update app_private.occurrences set meeting_status='failed' where id=o.id;
        perform app_private.enqueue_event(gen_random_uuid(),'meeting_provisioning_failed',o.id,
          jsonb_build_object('occurrence_id',o.id,'occurrence_version',o.version),'notifications.route');
      end if;
      return jsonb_build_object('state','suppressed','reason','CALENDAR_CONNECTION_REQUIRED');
    end if;
    insert into app_private.calendar_capacity_waits values(o.id,o.version)
      on conflict(occurrence_id) do update set occurrence_version=excluded.occurrence_version;
    return jsonb_build_object('state','suppressed','reason','CALENDAR_ORGANIZER_CAPACITY');
  end if;
  delete from app_private.calendar_capacity_waits where occurrence_id=o.id;
  if m.occurrence_id is null then
    select coalesce(max(r.meeting_generation),0)+1 into generation from app_private.calendar_retired_rooms r where r.occurrence_id=o.id;
    insert into app_private.calendar_events(occurrence_id,connection_id,connection_version,provider_event_id,reserved_slots,meeting_generation)
      values(o.id,c.id,c.version,'gt'||replace((case when generation=1 then o.id else gen_random_uuid() end)::text,'-',''),tstzmultirange(slot),generation) returning * into m;
  else
    update app_private.calendar_events set connection_version=c.version,
      join_url=case when connection_version=c.version then join_url end,
      synced_occurrence_version=case when connection_version=c.version then synced_occurrence_version end,
      meeting_status=case when connection_version=c.version then meeting_status else 'pending' end,
      reserved_slots=case when o.state='cancelled' then reserved_slots else reserved_slots+tstzmultirange(slot) end
      where occurrence_id=o.id returning * into m;
  end if;
  insert into app_private.calendar_dispatches(job_id,lease_token,occurrence_id,occurrence_version,connection_id,connection_version,meeting_generation)
    values(p_job_id,p_lease_token,o.id,o.version,c.id,c.version,m.meeting_generation)
    on conflict(job_id) do update set lease_token=excluded.lease_token,occurrence_version=excluded.occurrence_version,
      connection_id=excluded.connection_id,connection_version=excluded.connection_version,meeting_generation=excluded.meeting_generation;
  return jsonb_build_object('state','ready','mode',c.mode,'desired',jsonb_strip_nulls(jsonb_build_object(
    'organizer_email',case when c.owner_tutor_id is not null then c.organizer_email end,
    'occurrence_id',o.id,'occurrence_version',o.version,'connection_id',c.id,'connection_version',c.version,
    'calendar_id',c.calendar_id,'provider_event_id',m.provider_event_id,
    'meeting_generation',m.meeting_generation,'conference_request_id',m.conference_request_id,
    'action',case when o.state='cancelled' then 'cancel' else 'upsert' end,
    'start_at',o.start_at,'end_at',o.end_at,'tutor_email',tutor_email,'title','Git Tutor session'))||jsonb_build_object('credential_version',c.credential_version));
end $$;
create or replace function app_private.get_calendar_credentials(p_connection_id uuid,p_connection_version integer,p_job_id uuid,p_lease_token uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare result jsonb; occ uuid;
begin
  select e.aggregate_id into occ from app_private.outbox_jobs j join app_private.domain_events e on e.id=j.event_id where j.id=p_job_id;
  perform app_private.calendar_assert_job(occ,p_job_id,p_lease_token);
  select jsonb_build_object('provider','google','connection_id',c.id,'credential_version',v.id,'envelope',v.encrypted_credentials)
    into result from app_private.calendar_dispatches d
    join app_private.occurrences o on o.id=d.occurrence_id and o.version=d.occurrence_version
    join app_private.calendar_events m on m.occurrence_id=o.id and m.connection_id=d.connection_id
      and m.meeting_generation=d.meeting_generation and m.connection_version=d.connection_version
    join app_private.provider_connections c on c.id=m.connection_id and c.version=m.connection_version and c.mode='google'
    join app_private.provider_credential_versions v on v.id=c.credential_version and v.connection_id=c.id
    where not exists(select 1 from app_private.outbox_jobs j join app_private.domain_events e on e.id=j.event_id
      where j.id=d.job_id and e.event_type='calendar_room_retired') and d.job_id=p_job_id and d.lease_token=p_lease_token and o.id=occ
      and c.id=p_connection_id and c.version=p_connection_version and app_private.calendar_connection_in_scope(c,occ)
      and app_private.calendar_grant_authorized(c)
      and (o.state='cancelled' or exists(select 1 from app_private.tutors t where t.id=o.tutor_id
        and app_private.has_role(t.account_id,'tutor') and app_private.payment_verified_account(t.account_id)));
  if result is null then
    select jsonb_build_object('provider','google','connection_id',c.id,'credential_version',v.id,'envelope',v.encrypted_credentials)
      into result from app_private.calendar_dispatches d join app_private.outbox_jobs j on j.id=d.job_id
      join app_private.domain_events e on e.id=j.event_id and e.event_type='calendar_room_retired'
      join app_private.calendar_retired_rooms r on r.occurrence_id=d.occurrence_id and r.meeting_generation=d.meeting_generation
        and r.connection_id=d.connection_id and r.status<>'deleted' and r.meeting_generation=(e.payload->>'retired_generation')::int
      join app_private.provider_connections c on c.id=r.connection_id and c.version=d.connection_version and c.mode='google'
      join app_private.provider_credential_versions v on v.id=c.credential_version and v.connection_id=c.id
      where d.job_id=p_job_id and d.lease_token=p_lease_token and d.occurrence_id=occ and c.id=p_connection_id
        and c.version=p_connection_version and app_private.calendar_can_clean(c,r);
  end if;
  if result is null then raise exception 'STATE_CONFLICT'; end if;
  return result;
end $$;
create or replace function app_private.calendar_apply_observation(p_occurrence_id uuid,p_occurrence_version integer,p_connection_id uuid,p_connection_version integer,p_meeting_generation integer,p_job_id uuid,p_lease_token uuid,p_observation jsonb) returns jsonb language plpgsql security definer set search_path='' as $$declare o app_private.occurrences%rowtype;c app_private.provider_connections%rowtype;m app_private.calendar_events%rowtype;applied boolean;outcome text:=p_observation->>'outcome';status text;prior app_private.calendar_observations%rowtype;event_id uuid;begin
 perform app_private.calendar_assert_job(p_occurrence_id,p_job_id,p_lease_token);o:=app_private.booking_lock_occurrence(p_occurrence_id);select * into m from app_private.calendar_events where occurrence_id=o.id for update;select * into c from app_private.provider_connections where id=p_connection_id;
 if outcome is null or outcome not in('absent','pending','ready','failed','unknown','revoked') or p_observation->>'provider_event_id' is distinct from m.provider_event_id or length(p_observation::text)>10000 then raise exception 'VALIDATION_ERROR';end if;
 if outcome='ready' and(p_observation->>'join_url' is null or not((c.mode='google' and p_observation->>'join_url' ~ '^https://meet[.]google[.]com/[a-z0-9-]+$')or(c.mode='fake' and p_observation->>'join_url' ~ '^https://meet[.]example[.]test/[a-f0-9-]+/[0-9]+$'))) then raise exception 'VALIDATION_ERROR';end if;
 select * into prior from app_private.calendar_observations where job_id=p_job_id and lease_token=p_lease_token;if prior.id is not null then return jsonb_build_object('applied',prior.applied,'outcome',prior.observation->>'outcome');end if;
 applied:=o.version=p_occurrence_version and m.connection_id=p_connection_id and m.connection_version=p_connection_version and m.meeting_generation=p_meeting_generation and c.version=p_connection_version and app_private.calendar_connection_in_scope(c,o.id) and app_private.calendar_grant_authorized(c);
 insert into app_private.calendar_observations(occurrence_id,connection_id,connection_version,occurrence_version,meeting_generation,job_id,lease_token,observation,applied) values(o.id,p_connection_id,p_connection_version,p_occurrence_version,p_meeting_generation,p_job_id,p_lease_token,p_observation,applied);
 if applied then status:=case when o.state='cancelled' and outcome='revoked' then 'revoked' when outcome='ready' then 'ready' when outcome='failed' then 'failed' when outcome='revoked' then 'revoked' when outcome in('pending','absent') and m.poll_count>=8 then 'failed' else 'pending' end;
 update app_private.calendar_events set synced_occurrence_version=o.version,meeting_status=status,join_url=case when status='ready' then p_observation->>'join_url' end,etag=p_observation->>'etag',safe_error_code=p_observation->>'safe_error_code',updated_at=now() where occurrence_id=o.id;
 update app_private.occurrences set meeting_status=status where id=o.id;
 if status='ready' and(m.notified_occurrence_version is distinct from o.version or m.notified_generation is distinct from m.meeting_generation) then perform app_private.enqueue_event(gen_random_uuid(),'meeting_ready',o.id,jsonb_build_object('occurrence_id',o.id,'occurrence_version',o.version,'meeting_generation',m.meeting_generation),'notifications.route');update app_private.calendar_events set notified_occurrence_version=o.version,notified_generation=m.meeting_generation,poll_count=0 where occurrence_id=o.id;end if;
 if status='failed' then perform app_private.enqueue_event(gen_random_uuid(),'meeting_provisioning_failed',o.id,jsonb_build_object('occurrence_id',o.id,'occurrence_version',o.version),'notifications.route');end if;
 end if;
 if not applied or(outcome in('pending','absent') and m.poll_count<8) then event_id:=gen_random_uuid();insert into app_private.domain_events(id,event_type,aggregate_id,payload,correlation_id) values(event_id,'calendar_reconciliation_requested',o.id,jsonb_build_object('occurrence_id',o.id,'occurrence_version',o.version),event_id);insert into app_private.outbox_jobs(event_id,purpose,available_at) values(event_id,'calendar.sync',now()+make_interval(secs=>least(30*power(2,m.poll_count)::integer,3600)));if applied then update app_private.calendar_events set poll_count=poll_count+1 where occurrence_id=o.id;end if;end if;
 return jsonb_build_object('applied',applied,'outcome',outcome);
end $$;
create or replace function app_private.finalize_calendar_sync(p_occurrence_id uuid,p_occurrence_version integer,p_connection_id uuid,
  p_connection_version integer,p_meeting_generation integer,p_job_id uuid,p_lease_token uuid,p_observation jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare o app_private.occurrences%rowtype; previous_slots tstzmultirange; current_slots tstzmultirange; result jsonb; legacy_unknown boolean; google boolean;
  retired app_private.calendar_retired_rooms%rowtype; c app_private.provider_connections%rowtype;
  outcome text:=p_observation->>'outcome'; cleanup boolean; prior app_private.calendar_observations%rowtype; applied boolean; next_status text; job uuid;
begin
  if not exists(select 1 from app_private.outbox_jobs j where j.id=p_job_id and j.state='leased' and j.lease_token=p_lease_token
    and j.lease_expires_at>clock_timestamp()) then
    if not exists(select 1 from app_private.calendar_dispatch_receipts d where d.job_id=p_job_id and d.lease_token=p_lease_token
      and d.occurrence_id=p_occurrence_id and d.connection_id=p_connection_id and d.connection_version=p_connection_version
      and d.occurrence_version=p_occurrence_version and d.meeting_generation=p_meeting_generation and d.provider_event_id=p_observation->>'provider_event_id')
      then raise exception 'LEASE_LOST'; end if;
    if outcome is null or outcome not in ('absent','pending','ready','failed','unknown','revoked') or length(p_observation::text)>10000
      then raise exception 'VALIDATION_ERROR'; end if;
    insert into app_private.calendar_observations(occurrence_id,connection_id,connection_version,occurrence_version,meeting_generation,
      job_id,lease_token,observation,applied) values(p_occurrence_id,p_connection_id,p_connection_version,p_occurrence_version,p_meeting_generation,
      p_job_id,p_lease_token,jsonb_build_object('outcome',outcome,'provider_event_id',p_observation->>'provider_event_id','join_url',null,
      'safe_error_code','CALENDAR_LEASE_EXPIRED'),false) on conflict(job_id,lease_token) do nothing;
    return jsonb_build_object('applied',false,'outcome',outcome);
  end if;
  perform app_private.calendar_assert_job(p_occurrence_id,p_job_id,p_lease_token);
  o:=app_private.booking_lock_occurrence(p_occurrence_id);
  perform app_private.calendar_lock_allocator();
  if not exists (select 1 from app_private.calendar_dispatches d where d.job_id=p_job_id and d.lease_token=p_lease_token
    and d.occurrence_id=o.id and d.occurrence_version=p_occurrence_version and d.connection_id=p_connection_id
    and d.connection_version=p_connection_version and d.meeting_generation=p_meeting_generation)
    then raise exception 'STATE_CONFLICT'; end if;
  select * into strict c from app_private.provider_connections where id=p_connection_id for update;
  google:=c.mode='google';
  select * into prior from app_private.calendar_observations where job_id=p_job_id and lease_token=p_lease_token;
  if found then return jsonb_build_object('applied',prior.applied,'outcome',prior.observation->>'outcome'); end if;
  select * into retired from app_private.calendar_retired_rooms r where r.occurrence_id=o.id and r.connection_id=c.id
    and r.provider_event_id=p_observation->>'provider_event_id' and r.meeting_generation>=p_meeting_generation for update;
  if found then
    if outcome is null or outcome not in ('absent','pending','ready','failed','unknown','revoked') or length(p_observation::text)>10000
      then raise exception 'VALIDATION_ERROR'; end if;
    select e.event_type='calendar_room_retired' and (e.payload->>'retired_generation')::int=retired.meeting_generation into cleanup
      from app_private.outbox_jobs j join app_private.domain_events e on e.id=j.event_id where j.id=p_job_id;
    applied:=cleanup and c.version=p_connection_version and retired.status<>'deleted' and app_private.calendar_can_clean(c,retired);
    if applied and outcome='revoked' and google and p_observation->>'safe_error_code' is distinct from 'CALENDAR_DELETION_CONFIRMED'
      then outcome:='absent'; end if;
    insert into app_private.calendar_observations(occurrence_id,connection_id,connection_version,occurrence_version,meeting_generation,
      job_id,lease_token,observation,applied) values(o.id,c.id,p_connection_version,p_occurrence_version,p_meeting_generation,p_job_id,
        p_lease_token,p_observation||jsonb_build_object('outcome',outcome,'join_url',null),applied);
    if applied then
      next_status:=case when outcome='revoked' then 'deleted' when outcome='failed' or retired.attempts>=8 then 'attention'
        when outcome='unknown' then 'unknown' else 'pending' end;
      update app_private.calendar_retired_rooms set status=next_status,attempts=attempts+1,safe_error_code=p_observation->>'safe_error_code'
        where occurrence_id=o.id and meeting_generation=retired.meeting_generation;
      if next_status='deleted' then
        perform app_private.calendar_wake_sessions(c.id,case when retired.legacy_schedule_unknown then tstzmultirange(tstzrange(null,null,'()')) else retired.reserved_slots end);
      elsif next_status='attention' then
        perform app_private.enqueue_event(gen_random_uuid(),'meeting_provisioning_failed',o.id,
          jsonb_build_object('occurrence_id',o.id,'occurrence_version',o.version),'notifications.route');
      elsif next_status='pending' then
        job:=gen_random_uuid();
        insert into app_private.domain_events(id,event_type,aggregate_id,payload,correlation_id) values(job,'calendar_room_retired',o.id,
          jsonb_build_object('occurrence_id',o.id,'retired_generation',retired.meeting_generation),job);
        insert into app_private.outbox_jobs(event_id,purpose,available_at) values(job,'calendar.sync',
          now()+make_interval(secs=>least(30*(2^retired.attempts)::int,3600)));
      end if;
    end if;
    result:=jsonb_build_object('applied',applied,'outcome',outcome);
  else
  -- Preparing a Google upsert persistently creates the room mapping before
  -- network I/O. A 404 can race a POST from an earlier lease. The immutable
  -- event ID's authenticated tombstone or acknowledged DELETE fences that POST.
  -- Older workers reported unqualified "revoked" for a 404. Retain the
  -- reservation on those responses and use the existing bounded poll queue.
  if google and o.state='cancelled' and o.version=p_occurrence_version and
      (p_observation->>'outcome'='absent' or (p_observation->>'outcome'='revoked'
        and p_observation->>'safe_error_code' is distinct from 'CALENDAR_DELETION_CONFIRMED')) then
    p_observation:=p_observation||jsonb_build_object('outcome','absent','join_url',null,'safe_error_code','CALENDAR_DELETION_UNCONFIRMED');
  end if;
  if o.version=p_occurrence_version and o.state='cancelled' and p_observation->>'outcome'='ready' then raise exception 'STATE_CONFLICT'; end if;
  select reserved_slots,legacy_schedule_unknown into previous_slots,legacy_unknown from app_private.calendar_events where occurrence_id=o.id;
  result:=app_private.calendar_apply_observation(p_occurrence_id,p_occurrence_version,p_connection_id,p_connection_version,
    p_meeting_generation,p_job_id,p_lease_token,p_observation);
  if (result->>'applied')::boolean then
    if o.state='cancelled' and p_observation->>'outcome'='revoked' then current_slots:='{}';
    elsif o.state<>'cancelled' and p_observation->>'outcome'='ready' then current_slots:=tstzmultirange(tstzrange(o.start_at,o.end_at,'[)'));
    end if;
    if current_slots is not null and (current_slots<>previous_slots or legacy_unknown) then
      update app_private.calendar_events set reserved_slots=current_slots,legacy_schedule_unknown=false where occurrence_id=o.id;
      perform app_private.calendar_wake_sessions(p_connection_id,case when legacy_unknown
        then tstzmultirange(tstzrange(null,null,'()')) else previous_slots-current_slots end);
    end if;
  end if;
  end if;
  -- A disconnected/reconnected grant has a different version. A late refresh
  -- rejection must never invalidate the fresh consent or a different account.
  if c.owner_tutor_id is not null and c.version=p_connection_version and c.state in ('connected','preview_connected')
    and outcome='failed' and p_observation->>'safe_error_code'='CALENDAR_AUTHORIZATION_REQUIRED' then
    update app_private.provider_connections set state='reauthorization_required',verified_at=null,
      version=version+1,updated_at=clock_timestamp() where id=c.id;
  end if;
  return result;
end $$;
create or replace function app_private.calendar_meeting_view(p_occurrence_id uuid,p_view text default 'customer',p_learner_id uuid default null) returns jsonb language plpgsql security definer set search_path='' as $$declare actor uuid:=app_private.require_actor();o app_private.occurrences%rowtype;m app_private.calendar_events%rowtype;c app_private.provider_connections%rowtype;reason text;status text;integration text;begin
 o:=app_private.calendar_assert_access(actor,p_occurrence_id,p_view,p_learner_id);select * into m from app_private.calendar_events where occurrence_id=o.id;select * into c from app_private.provider_connections where id=m.connection_id;
 integration:=case when c.mode='fake' then 'simulated' when c.verified_at is not null then 'verified' else 'verification_required' end;status:=coalesce(m.meeting_status,o.meeting_status);
 if o.state in('cancelled','completed') or o.end_at<=now() then reason:=case when o.state='cancelled' then 'ACCESS_REVOKED' else 'SESSION_ENDED' end;status:='revoked';
 elsif o.state not in('confirmed','in_progress') then reason:='NOT_CONFIRMED';
 elsif p_view='customer' and not exists(select 1 from app_private.enrollments e where e.occurrence_id=o.id and e.state='confirmed' and(p_learner_id is null or e.learner_id=p_learner_id) and app_private.booking_can_access(actor,e.learner_id)) then reason:='ACCESS_REVOKED';status:='revoked';
 elsif not exists(select 1 from app_private.tutors t where t.id=o.tutor_id and app_private.has_role(t.account_id,'tutor') and app_private.payment_verified_account(t.account_id)) then reason:='ACCESS_REVOKED';status:='revoked';
 elsif c.id is null and not exists(select 1 from app_private.provider_connections pc where app_private.calendar_connection_in_scope(pc,o.id) and app_private.calendar_grant_authorized(pc)) then reason:='AUTHORIZATION_REQUIRED';status:='failed';
 elsif c.id is null then reason:='PROVISIONING';status:='pending';
 elsif not app_private.calendar_connection_in_scope(c,o.id) or not app_private.calendar_grant_authorized(c) then reason:='AUTHORIZATION_REQUIRED';status:='failed';
 elsif m.synced_occurrence_version is distinct from o.version or m.connection_version<>c.version then reason:='PROVISIONING';status:='pending';
 elsif m.meeting_status='failed' then reason:='PROVIDER_FAILED';
 elsif m.meeting_status<>'ready' or m.join_url is null then reason:='PROVISIONING';
 elsif integration='verification_required' and p_view<>'admin' then reason:='LIVE_VERIFICATION_REQUIRED';end if;
 return jsonb_build_object('occurrence_id',o.id,'occurrence_version',o.version,'meeting_generation',coalesce(m.meeting_generation,0),'start_at',o.start_at,'end_at',o.end_at,'server_now',now(),'meeting_status',status,'integration_state',integration,'can_join',reason is null,'join_path',case when reason is null then '/api/v1/occurrences/'||o.id||'/meeting/access' end,'reason',reason);
end $$;
create or replace function api.get_meeting_access(p_occurrence_id uuid,p_view text default 'customer',p_learner_id uuid default null) returns jsonb language plpgsql security definer set search_path='' as $$declare result jsonb;link text;begin
 -- Serialize room lookup with retirement so the checked generation is the one returned.
 perform app_private.calendar_assert_access(app_private.require_actor(),p_occurrence_id,p_view,p_learner_id);
 perform 1 from app_private.occurrences where id=p_occurrence_id for share;
 result:=api.get_occurrence_meeting(p_occurrence_id,p_view,p_learner_id);if not(result->>'can_join')::boolean then raise exception 'STATE_CONFLICT';end if;select join_url into link from app_private.calendar_events where occurrence_id=p_occurrence_id;return jsonb_build_object('occurrence_id',p_occurrence_id,'occurrence_version',result->'occurrence_version','meeting_generation',result->'meeting_generation','join_url',link,'integration_state',result->'integration_state');
end $$;
create or replace function app_private.calendar_wake_sessions(
  organizer uuid, released tstzmultirange default null
) returns void language plpgsql security definer set search_path='' as $$
declare target record;
begin
  if released is null and exists(select 1 from app_private.provider_connections c
    where c.id=organizer and c.mode='google' and c.verified_at is null) then return; end if;
  for target in
    select o.id,o.version
    from app_private.occurrences o
    left join app_private.calendar_events m on m.occurrence_id=o.id
    left join app_private.calendar_capacity_waits w on w.occurrence_id=o.id
    where o.state in ('confirmed','in_progress','cancelled') and o.end_at>now()
      and (m.occurrence_id is not null or o.state<>'cancelled')
      and (m.occurrence_id is not null or o.calendar_assignment_changed or not exists (
        select 1 from app_private.calendar_booking_pilots p where p.occurrence_id=o.id))
      and (m.connection_id=organizer or (m.occurrence_id is null and exists(select 1 from app_private.provider_connections c
        where c.id=organizer and c.owner_tutor_id=o.tutor_id)))
      and (released is null or (w.occurrence_version=o.version and
        released && tstzrange(o.start_at,o.end_at,'[)')))
      and not exists (select 1 from app_private.domain_events e join app_private.outbox_jobs j on j.event_id=e.id
        where e.aggregate_id=o.id and j.purpose='calendar.sync' and j.state='pending' and e.event_type<>'calendar_room_retired')
  loop
    perform app_private.enqueue_event(gen_random_uuid(),'calendar_connection_changed',target.id,
      jsonb_build_object('occurrence_id',target.id,'occurrence_version',target.version),'calendar.sync');
  end loop;
end $$;


-- A closed/revoked grant keeps its retirement records. Re-consent wakes only
-- historical events under that same connection, not rooms assigned elsewhere.
create function app_private.calendar_wake_retired() returns trigger
language plpgsql security definer set search_path='' as $$
declare r app_private.calendar_retired_rooms%rowtype;
begin
  for r in select * from app_private.calendar_retired_rooms where connection_id=new.id and status<>'deleted' loop
    if app_private.calendar_can_clean(new,r) then
      perform app_private.enqueue_event(gen_random_uuid(),'calendar_room_retired',r.occurrence_id,
        jsonb_build_object('occurrence_id',r.occurrence_id,'retired_generation',r.meeting_generation),'calendar.sync');
    end if;
  end loop;
  return null;
end $$;
create trigger calendar_wake_retired after update of state,version,verified_at on app_private.provider_connections for each row
  when (new.state in ('connected','preview_connected') and (old.version<>new.version or old.verified_at is distinct from new.verified_at))
  execute function app_private.calendar_wake_retired();

-- Existing worker functions retain their original narrow grants. New helpers
-- are callable only by the non-login command role; no worker table access.
do $$ declare f regprocedure; begin
  for f in select p.oid::regprocedure from pg_proc p where p.pronamespace='app_private'::regnamespace
    and p.proname in ('calendar_grant_authorized','calendar_connection_in_scope','calendar_can_clean','calendar_prepare_retired',
      'calendar_retire_assignment','calendar_record_dispatch','calendar_wake_retired') loop
    execute format('alter function %s owner to git_tutor_commands',f);
    execute format('revoke all on function %s from public,anon,authenticated,service_role,git_tutor_worker',f);
  end loop;
end $$;
revoke create on schema app_private from git_tutor_commands;
notify pgrst,'reload schema';
