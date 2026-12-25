-- A hard-bounced notice can be sent again, but only to a verified address that has not already
-- bounced it. Until then the failure stays listed with an open contact task.
do $$
declare needs_create boolean := not has_schema_privilege('git_tutor_commands','app_private','CREATE');
begin
  if needs_create then grant create on schema app_private to git_tutor_commands; end if;

  create function app_private.notification_address_corrected(p_delivery_id uuid)
  returns boolean language sql stable security definer set search_path='' as $body$
    select exists(
      select 1 from app_private.notification_deliveries d
      join app_private.verified_contacts c on c.account_id=d.recipient_account_id
        and c.channel='email' and c.verified_at is not null and c.revoked_at is null
      cross join lateral app_private.auth_account(c.account_id) auth
      where d.id=p_delivery_id
        and lower(c.destination)=lower(auth.email) and auth.email_confirmed_at is not null
        and not exists(select 1 from app_private.notification_attempts a
          where a.delivery_id=d.id and a.state='bounced' and lower(a.destination)=lower(c.destination)))
  $body$;
  alter function app_private.notification_address_corrected(uuid) owner to git_tutor_commands;

  if needs_create then revoke create on schema app_private from git_tutor_commands; end if;
end $$;
revoke all on function app_private.notification_address_corrected(uuid)
  from public,anon,authenticated,service_role,git_tutor_worker;

do $$
declare definition text; changed text;
begin
  definition:=pg_get_functiondef('api.retry_notification(uuid,text,text)'::regprocedure);
  changed:=replace(definition,
    $old$if d.channel<>'email'or d.state<>'failed'then raise exception'STATE_CONFLICT';end if;$old$,
    $new$if d.channel<>'email'or not(d.state='failed'or(d.state='bounced'and app_private.notification_address_corrected(d.id)))then raise exception'STATE_CONFLICT';end if;
 update app_private.notification_contact_tasks set state='resolved' where delivery_id=d.id;$new$);
  if changed=definition then raise exception 'NOTIFICATION_RETRY_SOURCE_CHANGED'; end if;
  execute changed;

  definition:=pg_get_functiondef('api.list_notification_deliveries(integer,uuid,text)'::regprocedure);
  changed:=replace(definition,
    $old$'can_retry',d.channel='email'and d.state='failed',$old$,
    $new$'can_retry',d.channel='email'and(d.state='failed'or(d.state='bounced'and app_private.notification_address_corrected(d.id))),$new$);
  if changed=definition then raise exception 'NOTIFICATION_READ_SOURCE_CHANGED'; end if;
  execute changed;

  -- A bounce of a later attempt, to another contact, is a new failure and reopens the task.
  definition:=pg_get_functiondef('app_private.notification_observe(uuid,text,text,text,text,timestamp with time zone)'::regprocedure);
  changed:=replace(definition,
    $old$values (delivery.recipient_account_id, attempt.contact_id, delivery.id) on conflict do nothing;$old$,
    $new$values (delivery.recipient_account_id, attempt.contact_id, delivery.id)
    on conflict (delivery_id) do update set state = 'open', contact_id = excluded.contact_id
    where notification_contact_tasks.contact_id <> excluded.contact_id and excluded.contact_id = (
      select latest.contact_id from app_private.notification_attempts latest
      where latest.delivery_id = excluded.delivery_id order by latest.attempt_number desc limit 1);$new$);
  if changed=definition then raise exception 'NOTIFICATION_OBSERVE_SOURCE_CHANGED'; end if;
  execute changed;
end $$;
