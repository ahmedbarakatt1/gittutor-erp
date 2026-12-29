-- A name and one-time code authorize one invitation, never a session or a role.
-- Accepted invitations already bind an immutable recipient UUID to a verified address.
create table app_private.tutor_usernames (
  id uuid primary key default gen_random_uuid(),
  username text not null check(length(username)<=32 and username collate "C" ~ '^tutor\.[a-z0-9]+(\.[a-z0-9]+)*$'),
  issued_by uuid not null references app_private.accounts(id),
  issued_at timestamptz not null default now(),
  expires_at timestamptz not null default now()+interval '24 hours',
  code_digest text unique check(code_digest ~ '^[0-9a-f]{64}$'),
  invitation_id uuid unique references app_private.staff_invitations(id),
  cancelled_at timestamptz,
  check ((code_digest is null) = (invitation_id is not null or cancelled_at is not null))
);
create unique index tutor_username_reserved on app_private.tutor_usernames(username) where cancelled_at is null;
alter table app_private.tutor_usernames enable row level security;
revoke all on app_private.tutor_usernames from public,anon,authenticated,service_role,git_tutor_worker;
grant select,insert,update on app_private.tutor_usernames to git_tutor_commands;
create policy tutor_username_commands on app_private.tutor_usernames to git_tutor_commands using(true) with check(true);

create function api.tutor_username_status(p_username text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare result jsonb;
begin
  perform app_private.require_role(app_private.require_actor(),'admin');
  select jsonb_build_object('id',n.id,'state',case when i.state='accepted' then 'assigned'
    when coalesce(i.expires_at,n.expires_at)<=now() then 'expired'
    when i.id is null then 'issued' else 'pending' end) into result
    from app_private.tutor_usernames n left join app_private.staff_invitations i on i.id=n.invitation_id
    where n.username=p_username and n.cancelled_at is null;
  return coalesce(result,jsonb_build_object('state','available'));
end $$;

create function api.issue_tutor_username(p_username text,p_digest text,p_key uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare actor uuid; command uuid:=gen_random_uuid(); fingerprint text; saved app_private.command_results%rowtype;
  item app_private.tutor_usernames%rowtype; result jsonb;
begin
  actor:=app_private.require_actor(); perform app_private.require_role(actor,'admin');
  if p_key is null or p_username is null or length(p_username)>32 or p_username collate "C" !~ '^tutor\.[a-z0-9]+(\.[a-z0-9]+)*$'
    or p_digest is null or p_digest !~ '^[0-9a-f]{64}$' then raise exception 'VALIDATION_ERROR'; end if;
  fingerprint:=encode(extensions.digest(convert_to(p_username||':'||p_digest,'UTF8'),'sha256'),'hex');
  perform pg_advisory_xact_lock(hashtextextended('issue-tutor:'||actor::text||':'||p_key::text,0));
  select * into saved from app_private.command_results where actor_account_id=actor and command_name='issue_tutor_username' and idempotency_key=p_key::text;
  if found then
    if saved.request_hash<>fingerprint then raise exception 'IDEMPOTENCY_CONFLICT'; end if;
    return saved.result;
  end if;
  insert into app_private.tutor_usernames(username,issued_by,code_digest) values(p_username,actor,p_digest)
    on conflict do nothing returning * into item;
  if not found then raise exception 'STATE_CONFLICT'; end if;
  result:=jsonb_build_object('id',item.id,'expires_at',item.expires_at);
  insert into app_private.command_results(id,actor_account_id,command_name,idempotency_key,request_hash,result)
    values(command,actor,'issue_tutor_username',p_key::text,fingerprint,result);
  insert into app_private.audit_events(actor_account_id,command_id,action,aggregate_id) values(actor,command,'tutor_username_issued',item.id);
  return result;
end $$;

-- The immutable issuance ID is the cancellation precondition. A stale request cannot cancel its replacement.
create function api.cancel_tutor_username(p_id uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare actor uuid; item app_private.tutor_usernames%rowtype;
begin
  actor:=app_private.require_actor(); perform app_private.require_role(actor,'admin');
  select * into item from app_private.tutor_usernames where id=p_id for update;
  if not found then raise exception 'NOT_FOUND'; end if;
  if item.cancelled_at is null then
    if item.invitation_id is not null then
      update app_private.staff_invitations set state='cancelled',version=version+1,updated_at=now()
        where id=item.invitation_id and state='pending' and role='tutor';
      if not found then raise exception 'STATE_CONFLICT'; end if;
    end if;
    update app_private.tutor_usernames set cancelled_at=now(),code_digest=null where id=p_id;
    insert into app_private.audit_events(actor_account_id,command_id,action,aggregate_id) values(actor,gen_random_uuid(),'tutor_username_cancelled',p_id);
  end if;
  return jsonb_build_object('cancelled',true);
end $$;

create function app_private.claim_tutor_username(p_username text,p_digest text,p_email text) returns boolean
language plpgsql security definer set search_path='' as $$
declare item app_private.tutor_usernames%rowtype; invitation uuid; command uuid:=gen_random_uuid(); deadline timestamptz;
begin
  if p_email is null or length(p_email)>254 or p_email<>lower(p_email) or p_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' then return false; end if;
  select * into item from app_private.tutor_usernames where username=p_username and cancelled_at is null for update;
  if not found or item.code_digest is null or item.code_digest is distinct from p_digest or item.expires_at<=clock_timestamp() then return false; end if;
  perform app_private.require_role(item.issued_by,'admin');
  perform pg_advisory_xact_lock(hashtextextended('staff-invite:'||p_email,0));
  if app_private.auth_email_exists(p_email) or item.expires_at<=clock_timestamp() then return false; end if;
  deadline:=now()+interval '24 hours';
  insert into app_private.staff_invitations(email,role,approved_by,reason,expires_at)
    values(p_email,'tutor',item.issued_by,'Single-use tutor username invitation',deadline)
    on conflict do nothing returning id into invitation;
  if not found then return false; end if;
  update app_private.tutor_usernames set code_digest=null,invitation_id=invitation where id=item.id;
  insert into app_private.audit_events(command_id,action,aggregate_id,details)
    values(command,'tutor_username_claimed',item.id,jsonb_build_object('invitation_id',invitation,'approved_by',item.issued_by));
  perform app_private.enqueue_event(command,'staff_invitation_created',invitation,
    jsonb_build_object('command_id',command,'resource_id',invitation,'invitation_id',invitation,'version',1,'expires_at',deadline,'delivery_state','pending'),
    'identity.staff_invitation');
  return true;
end $$;

-- Never use the historical address for sign-in: resolve the accepted UUID against live Auth and current roles.
create function app_private.resolve_tutor_username(p_username text) returns table(account_id uuid,email text)
language sql stable security definer set search_path='' as $$
  select i.accepted_by,lower(u.email) from app_private.tutor_usernames n
    join app_private.staff_invitations i on n.invitation_id=i.id and i.state='accepted' and i.role='tutor' and i.provider_user_id=i.accepted_by
    cross join lateral app_private.auth_account(i.accepted_by) u
    where n.username=p_username and n.cancelled_at is null and app_private.has_role(i.accepted_by,'tutor')
    and not app_private.has_role(i.accepted_by,'admin') and not app_private.has_role(i.accepted_by,'customer_service')
    and u.email_confirmed_at is not null and u.email is not null and not u.is_anonymous and u.deleted_at is null
    and (u.banned_until is null or u.banned_until<=now())
$$;

grant create on schema api,app_private to git_tutor_commands;
alter function api.tutor_username_status(text) owner to git_tutor_commands;
alter function api.issue_tutor_username(text,text,uuid) owner to git_tutor_commands;
alter function api.cancel_tutor_username(uuid) owner to git_tutor_commands;
alter function app_private.claim_tutor_username(text,text,text) owner to git_tutor_commands;
alter function app_private.resolve_tutor_username(text) owner to git_tutor_commands;
revoke create on schema api,app_private from git_tutor_commands;
revoke all on function api.tutor_username_status(text),api.issue_tutor_username(text,text,uuid),api.cancel_tutor_username(uuid) from public,anon,service_role,git_tutor_worker;
grant execute on function api.tutor_username_status(text),api.issue_tutor_username(text,text,uuid),api.cancel_tutor_username(uuid) to authenticated;
revoke all on function app_private.claim_tutor_username(text,text,text),app_private.resolve_tutor_username(text) from public,anon,authenticated,service_role;
grant execute on function app_private.claim_tutor_username(text,text,text),app_private.resolve_tutor_username(text) to git_tutor_worker;
notify pgrst,'reload schema';
