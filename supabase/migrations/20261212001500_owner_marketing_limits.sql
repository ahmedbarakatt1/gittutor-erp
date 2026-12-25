-- Planning limits are owner-scoped across workbook revisions, never financial postings.
create role git_tutor_budget_editor nologin nobypassrls;
grant git_tutor_budget_editor to postgres;
grant usage on schema app_private,api to git_tutor_budget_editor;
grant execute on function app_private.require_actor(boolean), app_private.require_role(uuid,text) to git_tutor_budget_editor;
grant select(owner_account_id) on app_private.workflow_import_batches to git_tutor_budget_editor;
create policy budget_owner_lookup on app_private.workflow_import_batches for select to git_tutor_budget_editor using(true);
create table app_private.marketing_budget_revisions (
  owner_id uuid not null references app_private.accounts(id), category text not null check(category in ('Ads','Graphic Designer','Collab','UGC')),
  version integer not null check(version>0), limit_minor bigint check(limit_minor between 0 and 9007199254740991),
  command_id uuid not null, request_hash bytea not null, changed_at timestamptz not null default now(),
  primary key(owner_id,category,version), unique(owner_id,command_id)
);
alter table app_private.marketing_budget_revisions enable row level security;
revoke all on app_private.marketing_budget_revisions from public,anon,authenticated,service_role;
grant select,insert on app_private.marketing_budget_revisions to git_tutor_budget_editor;
create policy budget_revision_read on app_private.marketing_budget_revisions for select to git_tutor_budget_editor using(true);
create policy budget_revision_append on app_private.marketing_budget_revisions for insert to git_tutor_budget_editor with check(true);
create function api.get_marketing_limits() returns jsonb language plpgsql security definer set search_path='' as $$
declare actor uuid:=app_private.require_actor(); result jsonb;
begin
  perform app_private.require_role(actor,'admin');
  if not exists(select 1 from app_private.workflow_import_batches where owner_account_id=actor) then return null; end if;
  select coalesce(jsonb_object_agg(category,jsonb_build_object('version',version,'limit_minor',limit_minor)),'{}'::jsonb) into result
    from (select distinct on(category) category,version,limit_minor from app_private.marketing_budget_revisions where owner_id=actor order by category,version desc) t;
  return result;
end $$;
create function api.set_marketing_limit(p_category text,p_limit_minor bigint,p_version integer,p_key uuid) returns integer language plpgsql security definer set search_path='' as $$
declare actor uuid:=app_private.require_actor(); digest bytea; existing app_private.marketing_budget_revisions%rowtype; current_version integer;
begin
  perform app_private.require_role(actor,'admin');
  if not exists(select 1 from app_private.workflow_import_batches where owner_account_id=actor) then raise exception 'FORBIDDEN' using errcode='42501'; end if;
  if p_category is null or p_category not in ('Ads','Graphic Designer','Collab','UGC') or p_limit_minor not between 0 and 9007199254740991 or p_version is null or p_version<0 or p_key is null then raise exception 'VALIDATION_ERROR'; end if;
  perform pg_advisory_xact_lock(hashtextextended('marketing-budget:'||actor::text,0));
  digest:=sha256(convert_to(jsonb_build_array(p_category,p_limit_minor,p_version)::text,'UTF8'));
  select * into existing from app_private.marketing_budget_revisions where owner_id=actor and command_id=p_key;
  if found then
    if existing.request_hash<>digest then raise exception 'IDEMPOTENCY_CONFLICT'; end if;
    return existing.version;
  end if;
  select coalesce(max(version),0) into current_version from app_private.marketing_budget_revisions where owner_id=actor and category=p_category;
  if p_version<>current_version then raise exception 'VERSION_CONFLICT'; end if;
  insert into app_private.marketing_budget_revisions(owner_id,category,version,limit_minor,command_id,request_hash) values(actor,p_category,current_version+1,p_limit_minor,p_key,digest);
  return current_version+1;
end $$;
grant create on schema api to git_tutor_budget_editor;
alter function api.get_marketing_limits() owner to git_tutor_budget_editor;
alter function api.set_marketing_limit(text,bigint,integer,uuid) owner to git_tutor_budget_editor;
revoke create on schema api from git_tutor_budget_editor;
revoke all on function api.get_marketing_limits(),api.set_marketing_limit(text,bigint,integer,uuid) from public,anon,service_role,git_tutor_worker;
grant execute on function api.get_marketing_limits(),api.set_marketing_limit(text,bigint,integer,uuid) to authenticated;
notify pgrst,'reload schema';
