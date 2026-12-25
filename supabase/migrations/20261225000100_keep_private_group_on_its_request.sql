-- A private group stays with its request (found 2026-12-25): a staff reply saved with the default next
-- step took the group session off the request, and a second group could then be made for the same friends.
grant create on schema app_private to git_tutor_commands;

-- A group that has not been cancelled and still holds a place, for one learner or (null) for anyone.
create function app_private.private_group_holds(p_occurrence_id uuid, p_learner_id uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists(select 1 from app_private.private_groups g
    join app_private.occurrences o on o.id = g.occurrence_id
    join app_private.enrollments e on e.occurrence_id = o.id
    where g.occurrence_id = p_occurrence_id and o.state <> 'cancelled' and (p_learner_id is null or e.learner_id = p_learner_id)
      and (e.state = 'confirmed' or (e.state = 'held' and e.hold_expires_at > now())))
$$;
alter function app_private.private_group_holds(uuid,uuid) owner to git_tutor_commands;
revoke all on function app_private.private_group_holds(uuid,uuid) from public, anon, authenticated, service_role, git_tutor_worker;

-- As in 20261119090000, plus the private-group rule.
create or replace function api.review_tutoring_request(p_request_id uuid, p_state text, p_customer_reply text,
  p_expected_version integer, p_idempotency_key text, p_occurrence_id uuid default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := app_private.require_actor();
  request app_private.tutoring_requests%rowtype;
  occurrence app_private.occurrences%rowtype;
  context jsonb;
  keeps_group boolean;
begin
  perform app_private.request_assert_staff(actor);
  select * into request from app_private.tutoring_requests where id = p_request_id and state <> 'draft' for update;
  if request.id is null then raise exception 'NOT_FOUND'; end if;
  -- A CS agent may retry their own close to recover its acknowledgment.
  if not app_private.request_staff_can_read(actor, request.state) and not exists (
    select 1 from app_private.command_results c where p_state = 'closed' and c.actor_account_id = actor
      and c.command_name = 'review_tutoring_request' and c.idempotency_key = p_idempotency_key
      and c.result->>'resource_id' = request.id::text and c.result->>'version' = request.version::text
  ) then raise exception 'NOT_FOUND'; end if;
  if p_state is null or p_state not in ('reviewing', 'needs_information', 'matched', 'closed') or length(p_customer_reply) > 2000
    or ((p_state = 'matched') <> (p_occurrence_id is not null)) then raise exception 'VALIDATION_ERROR'; end if;
  context := app_private.booking_begin(actor, 'review_tutoring_request', jsonb_build_object('request_id', p_request_id,
    'state', p_state, 'customer_reply', p_customer_reply, 'occurrence_id', p_occurrence_id, 'expected_version', p_expected_version), p_idempotency_key);
  if context->'replay_result' <> 'null'::jsonb then return context->'replay_result'; end if;
  if request.version is distinct from p_expected_version then raise exception 'VERSION_CONFLICT'; end if;
  if request.state = 'closed' then raise exception 'STATE_CONFLICT'; end if;
  -- Seat holds, confirmation and transfer serialize on the occurrence. Lock
  -- both ends before rechecking so a concurrent confirmation cannot lose its files.
  perform 1 from app_private.occurrences where id in (request.matched_occurrence_id, p_occurrence_id) order by id for share;
  if app_private.request_confirmed_match(request) then raise exception 'STATE_CONFLICT'; end if;
  -- While the learner holds a place in the private group the request points at, only closing may move it.
  keeps_group := app_private.private_group_holds(request.matched_occurrence_id, request.learner_id);
  if keeps_group and p_state <> 'closed' and p_occurrence_id is distinct from request.matched_occurrence_id then
    raise exception 'STATE_CONFLICT';
  end if;
  -- Replying about that group is not a new proposal, so the rules for proposing a session do not apply.
  if p_state = 'matched' and not keeps_group then
    select * into occurrence from app_private.occurrences where id = p_occurrence_id;
    if occurrence.id is null or not app_private.request_match_available(occurrence, request) then raise exception 'NOT_FOUND'; end if;
  end if;

  update app_private.tutoring_requests set state = p_state, customer_reply = nullif(btrim(p_customer_reply), ''),
    matched_occurrence_id = p_occurrence_id, version = version + 1, updated_at = now() where id = request.id returning * into request;
  return app_private.booking_finish(context, request.id, request.version, '{}'::jsonb, 'tutoring_request_reviewed', jsonb_build_object('request_id', request.id));
end $$;

-- As in 20261224000200, but one group per request is checked from the groups themselves.
create or replace function api.create_private_group(p_request_id uuid, p_offer_id uuid, p_tutor_id uuid, p_start_at timestamptz,
  p_end_at timestamptz, p_learner_ids uuid[], p_payment_due_at timestamptz, p_idempotency_key text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := app_private.require_actor();
  context jsonb;
  request app_private.tutoring_requests%rowtype;
  offer app_private.offers%rowtype;
  occ app_private.occurrences%rowtype;
  seat app_private.enrollments%rowtype;
  learner uuid;
  seats uuid[] := '{}';
begin
  if not app_private.support_staff(actor) then raise exception 'FORBIDDEN' using errcode = '42501'; end if;
  perform app_private.request_assert_staff(actor);
  context := app_private.booking_begin(actor, 'create_private_group', jsonb_build_object('request_id', p_request_id,
    'offer_id', p_offer_id, 'tutor_id', p_tutor_id, 'start_at', p_start_at, 'end_at', p_end_at,
    'learner_ids', to_jsonb(p_learner_ids), 'payment_due_at', p_payment_due_at), p_idempotency_key);
  if context->'replay_result' <> 'null'::jsonb then return context->'replay_result'; end if;

  if p_learner_ids is null or array_position(p_learner_ids, null) is not null or cardinality(p_learner_ids) not between 2 and 4
      or (select count(distinct x) from unnest(p_learner_ids) x) <> cardinality(p_learner_ids) then
    raise exception 'VALIDATION_ERROR';
  end if;
  select * into request from app_private.tutoring_requests where id = p_request_id and state <> 'draft' for update;
  if request.id is null or not app_private.request_staff_can_read(actor, request.state) then
    raise exception 'NOT_FOUND' using errcode = 'P0002';
  end if;
  if request.state = 'closed' or app_private.request_confirmed_match(request) then raise exception 'STATE_CONFLICT'; end if;
  -- No second group while the session the request points at, or a group made for it, holds places.
  if app_private.private_group_holds(request.matched_occurrence_id, null) or exists(select 1 from app_private.private_groups g
      where g.request_id = request.id and app_private.private_group_holds(g.occurrence_id, null)) then
    raise exception 'STATE_CONFLICT';
  end if;
  if not (request.learner_id = any(p_learner_ids)) then raise exception 'VALIDATION_ERROR'; end if;
  if (select count(*) from app_private.learners l join app_private.accounts a on a.id = l.account_id
      where l.id = any(p_learner_ids) and a.active) <> cardinality(p_learner_ids) then
    raise exception 'NOT_FOUND' using errcode = 'P0002';
  end if;
  select * into offer from app_private.offers where id = p_offer_id;
  if offer.id is null then raise exception 'NOT_FOUND' using errcode = 'P0002'; end if;
  if offer.format <> 'group' or offer.target_tier <> cardinality(p_learner_ids) then raise exception 'CAPACITY_CONFLICT'; end if;

  occ := app_private.booking_insert_occurrence(jsonb_build_object('offer_id', p_offer_id, 'tutor_id', p_tutor_id,
    'start_at', p_start_at, 'end_at', p_end_at, 'time_zone', 'Africa/Cairo', 'target_tier', offer.target_tier));
  if p_payment_due_at is null or not isfinite(p_payment_due_at) or p_payment_due_at <= now() or p_payment_due_at >= occ.start_at then
    raise exception 'INVALID_TIME';
  end if;
  insert into app_private.private_groups(occurrence_id, request_id, payment_due_at, created_by)
    values(occ.id, request.id, p_payment_due_at, actor);
  update app_private.occurrences set confirmation_deadline_at = start_at where id = occ.id returning * into occ;

  for learner in select x from unnest(p_learner_ids) x order by x loop
    seat := app_private.booking_new_hold(occ.id, learner, (select account_id from app_private.learners where id = learner));
    seats := array_append(seats, seat.id);
    perform app_private.enqueue_event(gen_random_uuid(), 'enrollment_held', seat.id,
      jsonb_build_object('enrollment_id', seat.id), 'notifications.route');
  end loop;

  update app_private.tutoring_requests set state = 'matched', matched_occurrence_id = occ.id, version = version + 1, updated_at = now()
    where id = request.id;
  perform app_private.enqueue_event(gen_random_uuid(), 'tutoring_request_reviewed', request.id,
    jsonb_build_object('request_id', request.id), 'notifications.route');

  perform set_config('response.status', '201', true);
  return app_private.booking_finish(context, occ.id, occ.version,
    jsonb_build_object('occurrence_id', occ.id, 'enrollment_ids', to_jsonb(seats)),
    'private_group_created', jsonb_build_object('resource_id', occ.id));
exception
  when exclusion_violation then raise exception 'SCHEDULE_CONFLICT';
  when unique_violation then raise exception 'STATE_CONFLICT';
  when invalid_text_representation or invalid_datetime_format or datetime_field_overflow or numeric_value_out_of_range then
    raise exception 'VALIDATION_ERROR';
end $$;

revoke create on schema app_private from git_tutor_commands;
notify pgrst, 'reload schema';
