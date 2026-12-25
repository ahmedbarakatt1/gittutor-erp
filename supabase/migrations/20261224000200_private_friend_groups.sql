-- Private groups for friends who come together (design of 2026-12-24).
-- Staff create the session and one held seat per friend; each friend accepts and pays on the existing
-- path. Passing the payment date releases nothing: staff follow it up.
grant create on schema app_private to git_tutor_commands;
grant create on schema api to git_tutor_commands;

create table app_private.private_groups(
  occurrence_id uuid primary key references app_private.occurrences(id),
  request_id uuid not null references app_private.tutoring_requests(id),
  payment_due_at timestamptz not null check (isfinite(payment_due_at)),
  version integer not null default 1 check (version > 0),
  created_by uuid not null references app_private.accounts(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index private_groups_due on app_private.private_groups(payment_due_at, occurrence_id);
alter table app_private.private_groups enable row level security;
revoke all on app_private.private_groups from public, anon, authenticated, service_role, git_tutor_worker;
grant select, insert, update on app_private.private_groups to git_tutor_commands;
create policy commands_private_groups on app_private.private_groups to git_tutor_commands using (true) with check (true);

create function app_private.is_private_group(p_occurrence_id uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists(select 1 from app_private.private_groups where occurrence_id = p_occurrence_id)
$$;

-- A private group can be completed until it starts, also after a reschedule.
create function app_private.private_group_deadline() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if app_private.is_private_group(new.id) then new.confirmation_deadline_at := new.start_at; end if;
  return new;
end $$;
create trigger private_group_deadline before update on app_private.occurrences
  for each row execute function app_private.private_group_deadline();

-- The tutor, subject, availability and lead-time checks of an admin-scheduled session,
-- shared with private group creation.
create function app_private.booking_insert_occurrence(p_input jsonb) returns app_private.occurrences
language plpgsql security definer set search_path = '' as $$
declare
  offer app_private.offers%rowtype;
  teacher app_private.tutors%rowtype;
  occ app_private.occurrences%rowtype;
  policy jsonb;
  v_start timestamptz;
  v_end timestamptz;
  available_version integer;
begin
  select * into offer from app_private.offers where id = (p_input->>'offer_id')::uuid;
  if not app_private.booking_offer_sellable(offer.id) then raise exception 'NOT_FOUND' using errcode = 'P0002'; end if;
  policy := app_private.policy_content(offer.policy_version_id);
  perform app_private.assert_catalog_publication(app_private.catalog_environment(),
    (select environment_scope from app_private.policy_versions where id = offer.policy_version_id),
    (select is_synthetic from app_private.policy_versions where id = offer.policy_version_id));
  select * into teacher from app_private.tutors where id = (p_input->>'tutor_id')::uuid for update;
  if teacher.id is null then raise exception 'NOT_FOUND' using errcode = 'P0002'; end if;
  perform app_private.require_role(teacher.account_id, 'tutor');
  if not exists(select 1 from app_private.tutor_profile_versions p where p.id = teacher.approved_profile_version_id
      and p.state = 'approved' and offer.subject_id = any(p.subject_ids)) then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;
  v_start := (p_input->>'start_at')::timestamptz;
  v_end := (p_input->>'end_at')::timestamptz;
  perform app_private.booking_validate_times(v_start, v_end);
  if v_start <= now() or v_end - v_start <> make_interval(mins => offer.duration_minutes)
      or p_input->>'time_zone' is distinct from 'Africa/Cairo'
      or (p_input->>'target_tier')::int is distinct from offer.target_tier then
    raise exception 'INVALID_TIME';
  end if;
  available_version := app_private.booking_assert_schedule(teacher.id, v_start, v_end);
  if v_start - make_interval(mins => least((policy->>'confirmation_deadline_minutes_before_start')::numeric, 2147483647)::int) <= now() then
    raise exception 'WINDOW_CLOSED';
  end if;
  insert into app_private.occurrences(offer_id, tutor_id, format, target_tier, capacity, duration_minutes, start_at, end_at,
      time_zone, policy_version_id, pricing_version_id, availability_version, confirmation_deadline_at)
    values(offer.id, teacher.id, offer.format, offer.target_tier, offer.capacity, offer.duration_minutes, v_start, v_end,
      'Africa/Cairo', offer.policy_version_id, offer.pricing_version_id, available_version,
      v_start - make_interval(mins => least((policy->>'confirmation_deadline_minutes_before_start')::numeric, 2147483647)::int))
    returning * into occ;
  insert into app_private.tutor_assignments(occurrence_id, tutor_id) values(occ.id, teacher.id);
  insert into app_private.tutor_reservations(occurrence_id, tutor_id, start_at, end_at) values(occ.id, teacher.id, v_start, v_end);
  perform app_private.booking_enqueue_due(occ.id, occ.confirmation_deadline_at);
  return occ;
end $$;

create function api.create_private_group(p_request_id uuid, p_offer_id uuid, p_tutor_id uuid, p_start_at timestamptz,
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
  -- One live private group per request.
  if exists(select 1 from app_private.occurrences o join app_private.enrollments e on e.occurrence_id = o.id
      where o.id = request.matched_occurrence_id and o.state = 'forming' and app_private.is_private_group(o.id)
        and (e.state = 'confirmed' or (e.state = 'held' and e.hold_expires_at > now()))) then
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

create function api.list_private_groups(p_cursor uuid default null, p_limit integer default 25) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := app_private.require_actor();
  after_due timestamptz;
  items jsonb;
  total integer;
begin
  if not app_private.support_staff(actor) then raise exception 'FORBIDDEN' using errcode = '42501'; end if;
  perform app_private.request_assert_staff(actor);
  if p_limit is null or p_limit not between 1 and 100 then raise exception 'VALIDATION_ERROR'; end if;
  if p_cursor is not null then
    select payment_due_at into after_due from app_private.private_groups where occurrence_id = p_cursor;
    if after_due is null then raise exception 'VALIDATION_ERROR'; end if;
  end if;
  with page as (
    select g.occurrence_id, g.version, g.request_id, g.payment_due_at, o.start_at, o.end_at, o.target_tier, o.tutor_id, o.offer_id,
        o.current_fee_agreement_id, row_number() over (order by g.payment_due_at, g.occurrence_id) as rank_no
      from app_private.private_groups g join app_private.occurrences o on o.id = g.occurrence_id
      where o.state = 'forming' and (p_cursor is null or (g.payment_due_at, g.occurrence_id) > (after_due, p_cursor))
      order by g.payment_due_at, g.occurrence_id
      limit p_limit + 1
  )
  select count(*), coalesce(jsonb_agg(jsonb_build_object(
      'occurrence_id', page.occurrence_id, 'version', page.version, 'request_id', page.request_id,
      'subject', (select s.title from app_private.offers f join app_private.subjects s on s.id = f.subject_id where f.id = page.offer_id),
      'tutor_name', coalesce((select v.display_name from app_private.tutors t
          join app_private.tutor_profile_versions v on v.id = t.approved_profile_version_id where t.id = page.tutor_id), 'Tutor'),
      'start_at', page.start_at, 'end_at', page.end_at, 'group_size', page.target_tier,
      'payment_due_at', page.payment_due_at, 'overdue', page.payment_due_at <= now(),
      'fee_approved', exists(select 1 from finance_private.tutor_fee_agreements a
          where a.id = page.current_fee_agreement_id and a.target_tier = page.target_tier),
      'change_pending', exists(select 1 from app_private.operation_proposals h where h.occurrence_id = page.occurrence_id
          and h.state in ('proposed','accepted','approved') and h.expires_at > now()),
      'seats', (select coalesce(jsonb_agg(jsonb_build_object(
            'enrollment_id', e.id, 'version', e.version, 'learner_id', e.learner_id, 'display_name', person.display_name,
            'state', e.state,
            'accepted', exists(select 1 from app_private.quote_acceptances c where c.quote_id = e.current_quote_id),
            -- A charge is issued only when the price is accepted. Before that nothing is reported as
            -- required, which must not read as paid.
            'deposit_paid', coalesce(funding.status->>'charge_id' is not null
                and funding.status->>'additional_required_minor' = '0'
                and funding.status->>'reconciliation_state' = 'clear', false),
            'receipt_pending', exists(select 1 from app_private.receipts r join app_private.review_cases k on k.receipt_id = r.id
                where r.enrollment_id = e.id and k.state <> 'resolved'),
            'price_minor', q.customer_price_minor,
            'required_minor', case when funding.status->>'charge_id' is null
                then app_private.booking_deposit(q.customer_price_minor, app_private.policy_content(q.policy_version_id))
                else (funding.status->>'required_for_confirmation_minor')::bigint end
          ) order by person.display_name, e.id), '[]'::jsonb)
        from app_private.enrollments e
        join app_private.learners l on l.id = e.learner_id
        join app_private.people person on person.id = l.person_id
        join app_private.quotes q on q.id = e.current_quote_id
        cross join lateral (select app_private.booking_funding_status(e.id, q.id, q.policy_version_id) as status) funding
        where e.occurrence_id = page.occurrence_id and e.state <> 'cancelled')
    ) order by page.rank_no) filter (where page.rank_no <= p_limit), '[]'::jsonb)
    into total, items from page;
  return jsonb_build_object('items', items,
    'next_cursor', case when total > p_limit then items->(p_limit - 1)->>'occurrence_id' end);
end $$;

create function api.extend_private_group_payment(p_occurrence_id uuid, p_payment_due_at timestamptz, p_expected_version integer,
  p_idempotency_key text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := app_private.require_actor();
  context jsonb;
  private_group app_private.private_groups%rowtype;
  occ app_private.occurrences%rowtype;
begin
  if not app_private.support_staff(actor) then raise exception 'FORBIDDEN' using errcode = '42501'; end if;
  perform app_private.request_assert_staff(actor);
  context := app_private.booking_begin(actor, 'extend_private_group_payment', jsonb_build_object('occurrence_id', p_occurrence_id,
    'payment_due_at', p_payment_due_at, 'expected_version', p_expected_version), p_idempotency_key);
  if context->'replay_result' <> 'null'::jsonb then return context->'replay_result'; end if;
  select * into private_group from app_private.private_groups where occurrence_id = p_occurrence_id for update;
  if private_group.occurrence_id is null then raise exception 'NOT_FOUND' using errcode = 'P0002'; end if;
  if p_expected_version is distinct from private_group.version then raise exception 'VERSION_CONFLICT'; end if;
  select * into occ from app_private.occurrences where id = p_occurrence_id;
  if occ.state <> 'forming' then raise exception 'STATE_CONFLICT'; end if;
  if p_payment_due_at is null or not isfinite(p_payment_due_at) or p_payment_due_at <= now() or p_payment_due_at >= occ.start_at then
    raise exception 'INVALID_TIME';
  end if;
  update app_private.private_groups set payment_due_at = p_payment_due_at, version = version + 1, updated_at = now()
    where occurrence_id = occ.id returning * into private_group;
  return app_private.booking_finish(context, occ.id, private_group.version,
    jsonb_build_object('payment_due_at', private_group.payment_due_at),
    'private_group_payment_extended', jsonb_build_object('resource_id', occ.id));
end $$;

-- Cancels a group that holds no money: every held seat is released through the existing seat
-- cancellation (which refuses funded seats), then the session, and the request returns to review.
create function api.cancel_private_group(p_occurrence_id uuid, p_reason text, p_expected_version integer,
  p_idempotency_key text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := app_private.require_actor();
  context jsonb;
  private_group app_private.private_groups%rowtype;
  occ app_private.occurrences%rowtype;
  seat record;
  released uuid[] := '{}';
begin
  perform app_private.require_role(actor, 'admin');
  context := app_private.booking_begin(actor, 'cancel_private_group', jsonb_build_object('occurrence_id', p_occurrence_id,
    'reason', p_reason, 'expected_version', p_expected_version), p_idempotency_key);
  if context->'replay_result' <> 'null'::jsonb then return context->'replay_result'; end if;
  if p_reason is null or length(btrim(p_reason)) not between 1 and 2000 then raise exception 'VALIDATION_ERROR'; end if;
  perform app_private.booking_lock_occurrence_finances(array[p_occurrence_id]);
  select * into private_group from app_private.private_groups where occurrence_id = p_occurrence_id for update;
  if private_group.occurrence_id is null then raise exception 'NOT_FOUND' using errcode = 'P0002'; end if;
  if p_expected_version is distinct from private_group.version then raise exception 'VERSION_CONFLICT'; end if;
  select * into occ from app_private.occurrences where id = p_occurrence_id for update;
  if occ.state <> 'forming' then raise exception 'STATE_CONFLICT'; end if;
  if exists(select 1 from app_private.operation_proposals where occurrence_id = occ.id
      and state in ('proposed','accepted','approved') and expires_at > now()) then
    raise exception 'STATE_CONFLICT';
  end if;
  if exists(select 1 from app_private.receipts r join app_private.review_cases k on k.receipt_id = r.id
      join app_private.enrollments e on e.id = r.enrollment_id where e.occurrence_id = occ.id and k.state <> 'resolved') then
    raise exception 'STATE_CONFLICT';
  end if;
  for seat in select id, version from app_private.enrollments where occurrence_id = occ.id and state = 'held' order by id loop
    perform api.cancel_enrollment(seat.id, p_reason, null, seat.version, gen_random_uuid()::text);
    released := array_append(released, seat.id);
  end loop;
  update app_private.occurrences set state = 'cancelled', meeting_status = 'revoked', version = version + 1, updated_at = now()
    where id = occ.id returning * into occ;
  update app_private.tutor_reservations set active = false where occurrence_id = occ.id;
  update app_private.tutoring_requests set state = 'reviewing', matched_occurrence_id = null, version = version + 1, updated_at = now()
    where id = private_group.request_id and state = 'matched' and matched_occurrence_id = occ.id;
  return app_private.booking_finish(context, occ.id, private_group.version,
    jsonb_build_object('state', occ.state, 'released_enrollment_ids', to_jsonb(released)),
    'occurrence_cancelled', jsonb_build_object('resource_id', occ.id, 'occurrence_id', occ.id));
end $$;

-- What the create form needs: sellable group offers with the learner price, and approved tutors.
create function api.get_private_group_options() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare actor uuid := app_private.require_actor();
begin
  if not app_private.support_staff(actor) then raise exception 'FORBIDDEN' using errcode = '42501'; end if;
  perform app_private.request_assert_staff(actor);
  return jsonb_build_object(
    'offers', (select coalesce(jsonb_agg(jsonb_build_object('offer_id', o.id, 'subject_id', s.id, 'subject', s.title,
          'group_size', o.target_tier, 'duration_minutes', o.duration_minutes,
          'price_minor', (select (tier->>'seat_price_minor')::bigint from jsonb_array_elements(price.customer_pricing->'group_tiers') tier
              where (tier->>'group_size')::int = o.target_tier)
        ) order by s.title, o.target_tier, o.duration_minutes, o.id), '[]'::jsonb)
      from app_private.offers o
      join app_private.subjects s on s.id = o.subject_id
      join app_private.pricing_versions price on price.id = o.pricing_version_id
      where o.format = 'group' and app_private.booking_offer_sellable(o.id)),
    'tutors', (select coalesce(jsonb_agg(jsonb_build_object('tutor_id', t.id, 'display_name', v.display_name,
          'subject_ids', to_jsonb(v.subject_ids)) order by v.display_name, t.id), '[]'::jsonb)
      from app_private.tutors t
      join app_private.tutor_profile_versions v on v.id = t.approved_profile_version_id and v.state = 'approved'
      join app_private.accounts a on a.id = t.account_id
      where a.active and app_private.has_role(t.account_id, 'tutor')));
end $$;

-- Staff name a friend by the whole verified email of the learner or of their booking guardian.
create function api.find_private_group_learners(p_email text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := app_private.require_actor();
  wanted text := lower(btrim(coalesce(p_email, '')));
begin
  if not app_private.support_staff(actor) then raise exception 'FORBIDDEN' using errcode = '42501'; end if;
  perform app_private.request_assert_staff(actor);
  if length(wanted) not between 3 and 320 or position('@' in wanted) = 0 then raise exception 'VALIDATION_ERROR'; end if;
  return jsonb_build_object('items', (
    with owners as (
      select c.account_id from app_private.verified_contacts c
        join app_private.accounts a on a.id = c.account_id
        where c.channel = 'email' and c.destination = wanted and c.verified_at is not null and c.revoked_at is null and a.active
          and exists(select 1 from app_private.auth_account(c.account_id) u where u.email_confirmed_at is not null
            and not u.is_anonymous and u.deleted_at is null and (u.banned_until is null or u.banned_until <= now()))
    ), matched as (
      select l.id from app_private.learners l where l.account_id in (select account_id from owners)
      union
      select g.learner_id from app_private.guardian_links g where g.guardian_account_id in (select account_id from owners)
        and g.revoked_at is null and g.valid_from <= now() and g.valid_until > now() and 'booking' = any(g.scopes)
    )
    select coalesce(jsonb_agg(jsonb_build_object('learner_id', l.id, 'display_name', person.display_name)
        order by person.display_name, l.id), '[]'::jsonb)
      from matched f
      join app_private.learners l on l.id = f.id
      join app_private.accounts account on account.id = l.account_id and account.active
      join app_private.people person on person.id = l.person_id));
end $$;

-- Scheduling a session now goes through the shared helper.
do $$
declare definition text; first_at integer; last_at integer;
begin
  definition := pg_get_functiondef('app_private.booking_command_before_financial_entry(text,jsonb,text)'::regprocedure);
  first_at := position($m$elsif p_name='create_occurrence' then$m$ in definition);
  last_at := position($m$target:=case when p_name='accept_quote'$m$ in definition);
  if first_at = 0 or last_at <= first_at then raise exception 'PRIVATE_GROUP_SOURCE_CHANGED create_occurrence'; end if;
  execute substr(definition, 1, first_at - 1) || $m$elsif p_name='create_occurrence' then
  occ:=app_private.booking_insert_occurrence(p_input);
  resource:=occ.id; version:=1; result:=jsonb_build_object('occurrence_id',occ.id,'state',occ.state); perform set_config('response.status','201',true);
 else
  $m$ || substr(definition, last_at);
end $$;

-- Guarded source patches: each old text must appear exactly the expected number of times.
do $$
declare patch record; definition text;
begin
  for patch in select * from (values
    -- A private group seat is held until the session starts.
    ('app_private.booking_new_hold(uuid,uuid,uuid,uuid,uuid,integer,timestamptz)',
     $o$expiry:=least(now()+make_interval(mins=>least((policy->>'hold_minutes')::numeric,2147483647)::int),occ.confirmation_deadline_at,coalesce(p_expires_at,'infinity'));$o$,
     $n$expiry:=least(case when p_amendment_id is null and app_private.is_private_group(occ.id) then occ.start_at else now()+make_interval(mins=>least((policy->>'hold_minutes')::numeric,2147483647)::int) end,occ.confirmation_deadline_at,coalesce(p_expires_at,'infinity'));$n$, 1),
    -- Outsiders cannot reserve or queue for a private group.
    ('app_private.booking_command_before_financial_entry(text,jsonb,text)',
     $o$if p_name in ('reserve_enrollment','join_waitlist') and not app_private.booking_offer_sellable(occ.offer_id) then$o$,
     $n$if p_name in ('reserve_enrollment','join_waitlist') and (not app_private.booking_offer_sellable(occ.offer_id) or app_private.is_private_group(occ.id)) then$n$, 1),
    ('app_private.booking_available_seats(app_private.occurrences)',
     $o$o.confirmation_deadline_at > now() and not exists ($o$,
     $n$o.confirmation_deadline_at > now() and not app_private.is_private_group(o.id) and not exists ($n$, 1),
    ('app_private.booking_occurrence_dto(uuid)',
     $o$'waitlist_available',o.state='forming' and o.confirmation_deadline_at>now()$o$,
     $n$'waitlist_available',o.state='forming' and o.confirmation_deadline_at>now() and not app_private.is_private_group(o.id)$n$, 1),
    ('app_private.booking_read(text,jsonb,text,integer)',
     $o$p_kind<>'occurrences' or(o.offer_id=$o$,
     $n$p_kind<>'occurrences' or(not app_private.is_private_group(o.id) and o.offer_id=$n$, 1),
    ('app_private.booking_public_offer_dto(uuid,jsonb)',
     $o$from app_private.occurrences where offer_id=p_id and$o$,
     $n$from app_private.occurrences where not app_private.is_private_group(id) and offer_id=p_id and$n$, 2),
    ('app_private.catalog_read_page(text,jsonb,text,integer)',
     $o$from app_private.occurrences scheduled where scheduled.offer_id=o.id and$o$,
     $n$from app_private.occurrences scheduled where not app_private.is_private_group(scheduled.id) and scheduled.offer_id=o.id and$n$, 1),
    -- A group paid before the tutor fee was set confirms when the fee is approved.
    ('app_private.booking_command_before_financial_entry(text,jsonb,text)',
     $o$result:=jsonb_build_object('fee_agreement_id',fee_id);$o$,
     $n$result:=jsonb_build_object('fee_agreement_id',fee_id);
if p_input->>'purpose'='initial' and app_private.is_private_group(occ.id) then
 perform app_private.booking_try_confirm_locked(occ.id,context);
 select * into occ from app_private.occurrences where id=occ.id;
 version:=occ.version;
end if;$n$, 1),
    -- A private seat says which terms apply to it; while held it also tells its learner the payment date, and nothing about the others.
    ('app_private.booking_enrollment_dto(uuid)',
     $o$return app_private.booking_enrollment_dto_before_transfer(p_id)||jsonb_build_object('transfer_link',link);$o$,
     $n$return app_private.booking_enrollment_dto_before_transfer(p_id)||jsonb_build_object('transfer_link',link)
  ||coalesce((select jsonb_build_object('private_group',true) from app_private.enrollments e
      join app_private.private_groups g on g.occurrence_id=e.occurrence_id where e.id=p_id),'{}'::jsonb)
  ||coalesce((select jsonb_build_object('payment_due_at',g.payment_due_at,
        -- The deposit is quoted here because funding reports nothing until the price is accepted.
        'deposit_minor',app_private.booking_deposit(q.customer_price_minor,app_private.policy_content(q.policy_version_id)))
      from app_private.enrollments e
      join app_private.private_groups g on g.occurrence_id=e.occurrence_id
      join app_private.quotes q on q.id=e.current_quote_id where e.id=p_id and e.state='held'),'{}'::jsonb);$n$, 1),
    -- Nobody is moved into a private group.
    ('app_private.booking_proposal_command_before_financial_entry(text,jsonb,text)',
     $o$select * into destination from app_private.occurrences where id=(terms->>'destination_occurrence_id')::uuid and state='forming' and start_at>now();$o$,
     $n$select * into destination from app_private.occurrences where id=(terms->>'destination_occurrence_id')::uuid and state='forming' and start_at>now() and not app_private.is_private_group(id);$n$, 1),
    -- A rescheduled private group keeps its seats and quotes until the new start.
    ('app_private.booking_proposal_command_before_financial_entry(text,jsonb,text)',
     $o$start_time,end_time,least(q.expires_at,occ.confirmation_deadline_at),false);$o$,
     $n$start_time,end_time,case when app_private.is_private_group(occ.id) then occ.confirmation_deadline_at else least(q.expires_at,occ.confirmation_deadline_at) end,false);$n$, 1),
    ('app_private.booking_proposal_command_before_financial_entry(text,jsonb,text)',
     $o$hold_expires_at=case when state='held' then least(hold_expires_at,newq.expires_at) else hold_expires_at end$o$,
     $n$hold_expires_at=case when state='held' then case when app_private.is_private_group(occ.id) then newq.expires_at else least(hold_expires_at,newq.expires_at) end else hold_expires_at end$n$, 1)
  ) as p(signature, old_text, new_text, expected)
  loop
    definition := pg_get_functiondef(patch.signature::regprocedure);
    if (length(definition) - length(replace(definition, patch.old_text, ''))) / length(patch.old_text) <> patch.expected then
      raise exception 'PRIVATE_GROUP_SOURCE_CHANGED %', patch.signature;
    end if;
    execute replace(definition, patch.old_text, patch.new_text);
  end loop;
end $$;

alter function app_private.is_private_group(uuid) owner to git_tutor_commands;
alter function app_private.private_group_deadline() owner to git_tutor_commands;
alter function app_private.booking_insert_occurrence(jsonb) owner to git_tutor_commands;
alter function api.create_private_group(uuid,uuid,uuid,timestamptz,timestamptz,uuid[],timestamptz,text) owner to git_tutor_commands;
revoke all on function app_private.is_private_group(uuid), app_private.private_group_deadline(),
  app_private.booking_insert_occurrence(jsonb) from public, anon, authenticated, service_role, git_tutor_worker;
revoke all on function api.create_private_group(uuid,uuid,uuid,timestamptz,timestamptz,uuid[],timestamptz,text)
  from public, anon, service_role, git_tutor_worker;
grant execute on function api.create_private_group(uuid,uuid,uuid,timestamptz,timestamptz,uuid[],timestamptz,text) to authenticated;
alter function api.list_private_groups(uuid,integer) owner to git_tutor_commands;
alter function api.extend_private_group_payment(uuid,timestamptz,integer,text) owner to git_tutor_commands;
alter function api.cancel_private_group(uuid,text,integer,text) owner to git_tutor_commands;
alter function api.get_private_group_options() owner to git_tutor_commands;
alter function api.find_private_group_learners(text) owner to git_tutor_commands;
revoke all on function api.list_private_groups(uuid,integer), api.extend_private_group_payment(uuid,timestamptz,integer,text),
  api.cancel_private_group(uuid,text,integer,text), api.get_private_group_options(), api.find_private_group_learners(text)
  from public, anon, service_role, git_tutor_worker;
grant execute on function api.list_private_groups(uuid,integer), api.extend_private_group_payment(uuid,timestamptz,integer,text),
  api.cancel_private_group(uuid,text,integer,text), api.get_private_group_options(), api.find_private_group_learners(text)
  to authenticated;

revoke create on schema app_private from git_tutor_commands;
revoke create on schema api from git_tutor_commands;
notify pgrst, 'reload schema';
