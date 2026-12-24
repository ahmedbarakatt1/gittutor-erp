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
     $n$from app_private.occurrences scheduled where not app_private.is_private_group(scheduled.id) and scheduled.offer_id=o.id and$n$, 1)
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

revoke create on schema app_private from git_tutor_commands;
revoke create on schema api from git_tutor_commands;
notify pgrst, 'reload schema';
