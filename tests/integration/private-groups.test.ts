import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
vi.mock('server-only', () => ({}));
import { privateGroupFixture, GROUP3_PRICE, GROUP3_DEPOSIT } from '../helpers/private-groups';
import { reserveFutureAmendment } from '../helpers/financial-booking';
import { anonymousClient, loadLocalSupabase } from '../helpers/supabase';
import { getGroupAmendment, getOperationProposal, listMyEnrollments } from '../../src/modules/booking/queries';
import { invokePrivateGroupCommand } from '../../src/modules/private-groups/commands';
import { findPrivateGroupLearners, getPrivateGroupOptions, listPrivateGroups } from '../../src/modules/private-groups/queries';
import { catalogFixtureIds } from '../../tools/catalog-seed';

describe('private group for friends who come together', () => {
  let f: Awaited<ReturnType<typeof privateGroupFixture>>;
  beforeAll(async () => { f = await privateGroupFixture(); }, 180_000);
  afterAll(async () => { await f?.close(); });

  test('customer service creates a private group of three from a request', async () => {
    const requestId = await f.request();
    const args = f.groupArgs(requestId);
    const response = await f.reviewer.rpc('create_private_group', args);
    expect(response.error).toBeNull();
    expect(response.status).toBe(201);
    const data = response.data as { occurrence_id: string; enrollment_ids: string[] };
    const occurrence = await f.session(data.occurrence_id);
    expect(occurrence).toMatchObject({ state: 'forming', format: 'group', target_tier: 3 });
    expect(occurrence.confirmation_deadline_at).toEqual(occurrence.start_at);
    const seats = await f.seats(data.occurrence_id);
    expect(seats.map(seat => seat.learner_id)).toEqual(f.learners.slice(0, 3));
    for (const seat of seats) {
      expect(seat).toMatchObject({ state: 'held', hold_kind: 'ordinary' });
      expect(seat.hold_expires_at).toEqual(occurrence.start_at);
      expect(seat.quote_expires_at).toEqual(occurrence.start_at);
      expect(Number(seat.customer_price_minor)).toBe(GROUP3_PRICE);
    }
    const request = (await f.database.query('select state, matched_occurrence_id from app_private.tutoring_requests where id=$1', [requestId])).rows[0];
    expect(request).toEqual({ state: 'matched', matched_occurrence_id: data.occurrence_id });
    const notices = await f.database.query("select count(*)::int n from app_private.domain_events where event_type='enrollment_held' and aggregate_id = any($1::uuid[])", [data.enrollment_ids]);
    expect(notices.rows[0].n).toBe(3);
    expect((await f.reviewer.rpc('create_private_group', args)).data).toEqual(data);
  });

  test('a learner cannot create a private group', async () => {
    const requestId = await f.request();
    expect((await f.students[0].rpc('create_private_group', f.groupArgs(requestId))).error?.message).toBe('FORBIDDEN');
  });

  test('group size, request learner and payment date are enforced without partial records', async () => {
    const requestId = await f.request();
    const counts = async () => (await f.database.query(
      'select (select count(*)::int from app_private.occurrences where tutor_id=$1) occurrences, (select count(*)::int from app_private.private_groups where request_id=$2) groups',
      [f.tutorId, requestId])).rows[0];
    const before = await counts();
    const refused = async (overrides: Record<string, unknown>, code: string) =>
      expect((await f.reviewer.rpc('create_private_group', f.groupArgs(requestId, overrides))).error?.message).toBe(code);
    await refused({ p_learner_ids: f.learners.slice(0, 2) }, 'CAPACITY_CONFLICT');
    await refused({ p_learner_ids: f.learners.slice(1, 4) }, 'VALIDATION_ERROR');
    await refused({ p_learner_ids: [f.learners[0], f.learners[0], f.learners[1]] }, 'VALIDATION_ERROR');
    await refused({ p_payment_due_at: new Date(Date.now() - 60_000).toISOString() }, 'INVALID_TIME');
    const times = f.interval();
    await refused({ p_start_at: times.start_at, p_end_at: times.end_at, p_payment_due_at: times.start_at }, 'INVALID_TIME');
    expect(await counts()).toEqual(before);
    await f.create(requestId);
    await refused({}, 'STATE_CONFLICT');
  });

  test('a private group is invisible and closed to outsiders', async () => {
    const { occurrence_id: occurrenceId } = await f.create(await f.request());
    const outsider = f.students[3];
    const listed = await outsider.rpc('list_offer_occurrences', { p_offer_id: catalogFixtureIds.group3_offer, p_limit: 100 });
    expect(listed.error).toBeNull();
    expect(JSON.stringify(listed.data)).not.toContain(occurrenceId);
    const offers = await outsider.rpc('list_public_offers', { p_limit: 100 });
    expect(offers.error).toBeNull();
    expect(JSON.stringify(offers.data)).not.toContain(occurrenceId);
    for (const name of ['reserve_enrollment', 'join_waitlist']) {
      const refused = await outsider.rpc(name, { p_occurrence_id: occurrenceId, p_learner_id: f.learners[3], p_idempotency_key: randomUUID() });
      expect(refused.error?.message).toBe('NOT_FOUND');
    }
    const otherRequest = await f.request('group3', 3);
    const matches = await f.reviewer.rpc('list_tutoring_request_matches', { p_request_id: otherRequest, p_limit: 100 });
    expect(matches.error).toBeNull();
    expect(JSON.stringify(matches.data)).not.toContain(occurrenceId);
    const seats = await f.database.query('select app_private.booking_available_seats(o) n from app_private.occurrences o where id=$1', [occurrenceId]);
    expect(seats.rows[0].n).toBe(0);
  });

  /** A new group with every friend's quote accepted. */
  async function acceptedGroup(overrides: Record<string, unknown> = {}) {
    const requestId = await f.request();
    const { occurrence_id: occurrenceId } = await f.create(requestId, overrides);
    const seats = await f.seats(occurrenceId);
    for (const [index, seat] of seats.entries()) await f.accept(seat.id, index);
    return { requestId, occurrenceId, seatIds: seats.map(seat => seat.id as string) };
  }

  async function listed(occurrenceId: string) {
    const page = await f.reviewer.rpc('list_private_groups', { p_limit: 100 });
    expect(page.error).toBeNull();
    return (page.data as { items: Record<string, unknown>[] }).items.find(item => item.occurrence_id === occurrenceId);
  }

  const states = async (occurrenceId: string) => (await f.seats(occurrenceId)).map(seat => seat.state);

  test('nobody counts as paid before accepting the price', async () => {
    const { occurrence_id: occurrenceId } = await f.create(await f.request());
    const seats = (await listed(occurrenceId))!.seats as Record<string, unknown>[];
    expect(seats).toHaveLength(3);
    for (const seat of seats) expect(seat).toMatchObject({ accepted: false, deposit_paid: false, receipt_pending: false, required_minor: GROUP3_DEPOSIT });
  });

  test('each friend accepts and pays the deposit, and the group confirms', async () => {
    const group = await acceptedGroup();
    await f.approveFee(group.occurrenceId);
    for (const [index, seat] of group.seatIds.entries()) {
      expect((await f.session(group.occurrenceId)).state).toBe('forming');
      await f.pay(seat, index);
    }
    expect((await f.session(group.occurrenceId)).state).toBe('confirmed');
    expect(await states(group.occurrenceId)).toEqual(['confirmed', 'confirmed', 'confirmed']);
    expect(await listed(group.occurrenceId)).toBeUndefined();
    // A confirmed seat keeps the private-group terms although its payment date is gone.
    const seat = await f.rpc('get_enrollment', { p_enrollment_id: group.seatIds[0] }, f.students[0]);
    expect(seat).toMatchObject({ private_group: true });
    expect(seat).not.toHaveProperty('payment_due_at');
  });

  test('approving the tutor fee last confirms a fully paid group', async () => {
    const group = await acceptedGroup();
    for (const [index, seat] of group.seatIds.entries()) await f.pay(seat, index);
    expect((await f.session(group.occurrenceId)).state).toBe('forming');
    expect(await listed(group.occurrenceId)).toMatchObject({ fee_approved: false });
    await f.approveFee(group.occurrenceId);
    expect((await f.session(group.occurrenceId)).state).toBe('confirmed');
  });

  test('a passed payment date releases nothing and shows on the staff list', async () => {
    const due = new Date(Date.now() + 8000).toISOString();
    const group = await acceptedGroup({ p_payment_due_at: due });
    await f.pay(group.seatIds[1], 1);
    await f.submitReceipt(group.seatIds[2], 2);
    await new Promise(resolve => setTimeout(resolve, Math.max(0, Date.parse(due) - Date.now()) + 1500));
    await f.database.query('select app_private.process_occurrence_booking_due($1,$2)', [group.occurrenceId, randomUUID()]);
    expect(await states(group.occurrenceId)).toEqual(['held', 'held', 'held']);
    const item = await listed(group.occurrenceId);
    expect(item).toMatchObject({ overdue: true, group_size: 3, fee_approved: false, change_pending: false });
    const seat = (learner: number) => (item!.seats as Record<string, unknown>[]).find(row => row.learner_id === f.learners[learner]);
    expect(seat(0)).toMatchObject({ accepted: true, deposit_paid: false, receipt_pending: false, price_minor: GROUP3_PRICE, required_minor: GROUP3_DEPOSIT });
    expect(seat(1)).toMatchObject({ accepted: true, deposit_paid: true, receipt_pending: false });
    expect(seat(2)).toMatchObject({ accepted: true, deposit_paid: false, receipt_pending: true });
    expect(JSON.stringify(item)).not.toMatch(/fee_minor|compensation|62500/);
    expect((await f.students[0].rpc('list_private_groups', { p_limit: 25 })).error?.message).toBe('FORBIDDEN');
  });

  test('staff move the payment date', async () => {
    const { occurrence_id: occurrenceId } = await f.create(await f.request());
    const start = (await f.session(occurrenceId)).start_at as Date;
    const later = new Date(start.getTime() - 3_600_000).toISOString();
    const args = { p_occurrence_id: occurrenceId, p_payment_due_at: later, p_expected_version: 1, p_idempotency_key: randomUUID() };
    expect((await f.students[0].rpc('extend_private_group_payment', args)).error?.message).toBe('FORBIDDEN');
    const extended = await f.reviewer.rpc('extend_private_group_payment', args);
    expect(extended.error).toBeNull();
    expect(extended.data).toMatchObject({ resource_id: occurrenceId, version: 2 });
    expect((await f.reviewer.rpc('extend_private_group_payment', { ...args, p_idempotency_key: randomUUID() })).error?.message).toBe('VERSION_CONFLICT');
    const past = { ...args, p_expected_version: 2, p_payment_due_at: start.toISOString(), p_idempotency_key: randomUUID() };
    expect((await f.reviewer.rpc('extend_private_group_payment', past)).error?.message).toBe('INVALID_TIME');
  });

  test('an admin cancels an unpaid group and the request returns to review', async () => {
    const group = await acceptedGroup();
    const args = () => ({ p_occurrence_id: group.occurrenceId, p_reason: 'Friends did not pay', p_expected_version: 1, p_idempotency_key: randomUUID() });
    expect((await f.reviewer.rpc('cancel_private_group', args())).error?.message).toBe('FORBIDDEN');
    const cancelled = await f.admin.rpc('cancel_private_group', args());
    expect(cancelled.error).toBeNull();
    expect((await f.session(group.occurrenceId)).state).toBe('cancelled');
    expect(await states(group.occurrenceId)).toEqual(['cancelled', 'cancelled', 'cancelled']);
    const nets = await f.database.query("select (finance_private.finance_charge_balance(id)->>'commercial_net_minor')::int net from finance_private.charges where enrollment_id = any($1::uuid[])", [group.seatIds]);
    expect(nets.rows.map(row => row.net)).toEqual([0, 0, 0]);
    const request = (await f.database.query('select state, matched_occurrence_id from app_private.tutoring_requests where id=$1', [group.requestId])).rows[0];
    expect(request).toEqual({ state: 'reviewing', matched_occurrence_id: null });
    const reserved = await f.database.query('select active from app_private.tutor_reservations where occurrence_id=$1', [group.occurrenceId]);
    expect(reserved.rows).toEqual([{ active: false }]);
  });

  test('a group holding money or an unreviewed receipt is not cancelled directly', async () => {
    const paid = await acceptedGroup();
    await f.pay(paid.seatIds[2], 2);
    const cancel = (occurrenceId: string) => f.admin.rpc('cancel_private_group', { p_occurrence_id: occurrenceId, p_reason: 'Friends did not pay', p_expected_version: 1, p_idempotency_key: randomUUID() });
    expect((await cancel(paid.occurrenceId)).error?.message).toBe('CONSENT_REQUIRED');
    expect(await states(paid.occurrenceId)).toEqual(['held', 'held', 'held']);
    const waiting = await acceptedGroup();
    await f.submitReceipt(waiting.seatIds[0], 0);
    expect((await cancel(waiting.occurrenceId)).error?.message).toBe('STATE_CONFLICT');
    expect(await states(waiting.occurrenceId)).toEqual(['held', 'held', 'held']);
  });

  test('a learner sees their own payment date and nothing about their friends', async () => {
    const { occurrence_id: occurrenceId } = await f.create(await f.request());
    const mine = async () => (await f.rpc('list_my_enrollments', { p_limit: 100 }, f.students[0]) as { items: Record<string, unknown>[] }).items;
    const due = (await f.database.query('select payment_due_at from app_private.private_groups where occurrence_id=$1', [occurrenceId])).rows[0].payment_due_at as Date;
    const private_seat = (await mine()).find(item => (item.occurrence as { occurrence_id: string }).occurrence_id === occurrenceId)!;
    expect(Date.parse(private_seat.payment_due_at as string)).toBe(due.getTime());
    // The amount is shown before the price is accepted, while no charge exists yet.
    expect(private_seat.deposit_minor).toBe(GROUP3_DEPOSIT);
    // The page chooses the private-group terms from this, not from the payment date, which ends with the hold.
    expect(private_seat.private_group).toBe(true);
    for (const friend of f.learners.slice(1, 3)) expect(JSON.stringify(private_seat)).not.toContain(friend);
    const open = String((await f.occurrence('private')).occurrence_id);
    await f.reserve(open, 0);
    const ordinary = (await mine()).find(item => (item.occurrence as { occurrence_id: string }).occurrence_id === open)!;
    expect(ordinary).not.toHaveProperty('payment_due_at');
    expect(ordinary).not.toHaveProperty('private_group');
  });

  test('staff find a friend by the exact email of the learner or their guardian', async () => {
    const find = async (email: string, client = f.reviewer) => client.rpc('find_private_group_learners', { p_email: email });
    const ids = async (email: string) => ((await find(email)).data as { items: { learner_id: string }[] }).items.map(item => item.learner_id);
    expect(await ids(f.learnerActors[1].email.toUpperCase())).toEqual([f.learners[1]]);
    expect(await ids(f.learnerActors[1].email.slice(0, -5))).toEqual([]);
    const actors = loadLocalSupabase().actors;
    const linked = await f.database.query('select id from app_private.learners where account_id = any($1::uuid[]) order by id', [[actors.learner_a.id, actors.learner_b.id]]);
    const guarded = await ids(actors.guardian_a.email);
    expect(guarded).toEqual(expect.arrayContaining(linked.rows.map(row => row.id)));
    expect(guarded).not.toContain(f.learners[1]);
    expect((await find(f.learnerActors[1].email, f.students[0])).error?.message).toBe('FORBIDDEN');
  });

  const release = async (seat: { id: string; version: number }) => f.rpc('cancel_enrollment', {
    p_enrollment_id: seat.id, p_reason: 'Did not pay the deposit', p_remedy_proposal_id: null,
    p_expected_version: seat.version, p_idempotency_key: randomUUID(),
  });

  test('an unpaid friend is released and the others confirm a group of two', async () => {
    const group = await acceptedGroup();
    await f.pay(group.seatIds[0], 0);
    await f.pay(group.seatIds[1], 1);
    await release((await f.seats(group.occurrenceId))[2]);
    const fee = await f.approveFee(group.occurrenceId, 2, 'amendment');
    const proposed = await f.rpc('propose_group_amendment', {
      p_occurrence_id: group.occurrenceId, p_add_learner_ids: [], p_remove_enrollment_ids: [], p_target_tier: 2,
      p_fee_agreement_id: fee.fee_agreement_id, p_replacement_policy_version_id: catalogFixtureIds.group2_policy,
      p_expires_at: new Date(Date.now() + 600_000).toISOString(), p_reason: 'Two friends continue',
      p_expected_version: (await f.session(group.occurrenceId)).version, p_idempotency_key: randomUUID(),
    });
    const amendmentId = proposed.amendment_id as string;
    for (const [client, view] of [[f.students[0], 'customer'], [f.students[1], 'customer'], [f.tutor, 'tutor']] as const) {
      const terms = await getGroupAmendment(client, amendmentId, { view });
      await f.rpc('accept_group_amendment', { p_amendment_id: amendmentId, p_terms_hash: terms.terms_hash, p_expected_version: terms.version, p_idempotency_key: randomUUID() }, client);
    }
    // Two friends pay 575 each, so the 50% deposit rises from 275 to 287.50.
    for (const index of [0, 1]) await reserveFutureAmendment(f, amendmentId, group.seatIds[index], index, 28750 - GROUP3_DEPOSIT, await f.account());
    const ready = await getGroupAmendment(f.admin, amendmentId, { view: 'admin' });
    await f.rpc('commit_group_amendment', { p_amendment_id: amendmentId, p_expected_version: ready.version, p_idempotency_key: randomUUID() });
    expect(await f.session(group.occurrenceId)).toMatchObject({ state: 'confirmed', target_tier: 2 });
    const seats = await f.seats(group.occurrenceId);
    expect(seats.map(seat => [seat.state, Number(seat.customer_price_minor)])).toEqual([['confirmed', 57500], ['confirmed', 57500], ['cancelled', GROUP3_PRICE]]);
  });

  test('a rescheduled private group keeps its seats until the new start', async () => {
    const group = await acceptedGroup();
    await f.approveFee(group.occurrenceId); // The tutor can only agree to a new time once the fee is set.
    const before = await f.session(group.occurrenceId);
    const later = (value: Date) => new Date(value.getTime() + 3 * 3_600_000).toISOString();
    const start = later(before.start_at as Date), end = later(before.end_at as Date);
    const created = await f.rpc('create_operation_proposal', {
      p_kind: 'reschedule', p_target_id: group.occurrenceId,
      p_requested_terms: { target_type: 'occurrence', start_at: start, end_at: end, time_zone: 'Africa/Cairo', expires_at: new Date(Date.now() + 600_000).toISOString() },
      p_reason: 'Friends asked for a later hour', p_expected_version: before.version, p_idempotency_key: randomUUID(),
    });
    const proposalId = created.resource_id as string;
    for (const [client, view] of [[f.students[0], 'customer'], [f.students[1], 'customer'], [f.students[2], 'customer'], [f.tutor, 'tutor']] as const) {
      const terms = await getOperationProposal(client, proposalId, { view });
      await f.rpc('accept_operation_proposal', { p_proposal_id: proposalId, p_terms_hash: terms.terms_hash, p_expected_version: terms.version, p_idempotency_key: randomUUID() }, client);
    }
    const review = await getOperationProposal(f.admin, proposalId, { view: 'admin' });
    await f.rpc('approve_operation_proposal', { p_proposal_id: proposalId, p_terms_hash: review.terms_hash, p_decision: 'approved', p_reason: 'Everyone agreed', p_expected_version: review.version, p_idempotency_key: randomUUID() });
    await f.rpc('reschedule_occurrence', {
      p_occurrence_id: group.occurrenceId, p_start_at: start, p_end_at: end, p_time_zone: 'Africa/Cairo', p_reason: 'Commit the accepted time',
      p_accepted_proposal_id: proposalId, p_expected_version: (await f.session(group.occurrenceId)).version, p_idempotency_key: randomUUID(),
    });
    const after = await f.session(group.occurrenceId);
    expect((after.start_at as Date).toISOString()).toBe(start);
    expect(after.confirmation_deadline_at).toEqual(after.start_at);
    for (const seat of await f.seats(group.occurrenceId)) {
      expect(seat.state).toBe('held');
      expect(seat.hold_expires_at).toEqual(after.start_at);
      expect(seat.quote_expires_at).toEqual(after.start_at);
    }
  });

  test('nobody can transfer into a private group', async () => {
    const { occurrence_id: privateId } = await f.create(await f.request());
    await release((await f.seats(privateId))[2]);
    const open = String((await f.occurrence('group')).occurrence_id);
    const source = await f.reserve(open, 3);
    const response = await f.students[3].rpc('create_operation_proposal', {
      p_kind: 'reschedule', p_target_id: source.enrollment_id as string,
      p_requested_terms: { target_type: 'enrollment', destination_occurrence_id: privateId, expires_at: new Date(Date.now() + 600_000).toISOString() },
      p_reason: 'Join the friends', p_expected_version: source.version as number, p_idempotency_key: randomUUID(),
    });
    expect(response.error?.message).toBe('NOT_FOUND');
  });

  test('the API accepts what the database returns', async () => {
    const requestId = await f.request();
    const created = await invokePrivateGroupCommand(f.reviewer, 'create_private_group', f.groupArgs(requestId));
    expect(created.status).toBe(201);
    const { occurrence_id: occurrenceId } = created.data as { occurrence_id: string };
    const page = await listPrivateGroups(f.reviewer, { limit: 100 });
    expect(page.items.map(item => item.occurrence_id)).toContain(occurrenceId);
    const first = await listPrivateGroups(f.reviewer, { limit: 1 });
    expect(first.next_cursor).toBe(first.items[0].occurrence_id);
    const second = await listPrivateGroups(f.reviewer, { limit: 1, cursor: first.next_cursor });
    expect(second.items[0].occurrence_id).not.toBe(first.items[0].occurrence_id);
    const options = await getPrivateGroupOptions(f.reviewer);
    expect(options.offers.map(offer => offer.offer_id)).toContain(catalogFixtureIds.group3_offer);
    const found = await findPrivateGroupLearners(f.reviewer, f.learnerActors[2].email);
    expect(found.items.map(item => item.learner_id)).toEqual([f.learners[2]]);
    const start = (await f.session(occurrenceId)).start_at as Date;
    const extended = await invokePrivateGroupCommand(f.reviewer, 'extend_private_group_payment', {
      p_occurrence_id: occurrenceId, p_payment_due_at: new Date(start.getTime() - 60_000).toISOString(), p_expected_version: 1, p_idempotency_key: randomUUID(),
    });
    expect(extended.data.version).toBe(2);
    const cancelled = await invokePrivateGroupCommand(f.admin, 'cancel_private_group', {
      p_occurrence_id: occurrenceId, p_reason: 'Synthetic cleanup', p_expected_version: 2, p_idempotency_key: randomUUID(),
    });
    expect(cancelled.status).toBe(200);
    const listedSeats = (await listMyEnrollments(f.students[0], { limit: 100 })).items;
    expect(listedSeats.length).toBeGreaterThan(0);
  });

  test('a guardian who asked for the group sees their learner seat and accepts its price', async () => {
    const actors = loadLocalSupabase().actors;
    const guardian = anonymousClient();
    expect((await guardian.auth.signInWithPassword({ email: actors.guardian_a.email, password: actors.guardian_a.password })).error).toBeNull();
    const learnerId = (await f.database.query('select id from app_private.learners where account_id=$1', [actors.learner_a.id])).rows[0].id as string;
    const asked = await f.rpc('create_tutoring_request', {
      p_learner_id: learnerId, p_topic: 'Limits', p_course: 'Calculus I', p_description: 'Three friends studying together',
      p_preferred_times: 'Evenings', p_format: 'group3', p_idempotency_key: randomUUID(),
    }, guardian);
    await f.database.query("update app_private.tutoring_requests set state='submitted', version=version+1 where id=$1", [asked.resource_id]);
    const times = f.interval(30);
    const { occurrence_id: occurrenceId } = await f.create(asked.resource_id as string, {
      p_learner_ids: [learnerId, f.learners[1], f.learners[2]], p_start_at: times.start_at, p_end_at: times.end_at,
      p_payment_due_at: new Date(Date.parse(times.start_at) - 7_200_000).toISOString(),
    });
    // Narrowed to the session's own time: a seeded learner can have more upcoming seats than one page holds.
    const listed = (await f.rpc('list_my_enrollments', { p_learner_id: learnerId, p_from: times.start_at, p_to: times.end_at, p_limit: 100 }, guardian)) as { items: Record<string, unknown>[] };
    const seat = listed.items.find(item => (item.occurrence as { occurrence_id: string }).occurrence_id === occurrenceId)!;
    expect(seat).toMatchObject({ deposit_minor: GROUP3_DEPOSIT, payment_due_at: expect.any(String) });
    const quoteId = (await f.database.query('select current_quote_id from app_private.enrollments where id=$1', [seat.enrollment_id])).rows[0].current_quote_id;
    const quote = await f.rpc('get_quote', { p_quote_id: quoteId }, guardian);
    await f.rpc('accept_quote', { p_quote_id: quoteId, p_quote_hash: quote.quote_hash, p_expected_version: quote.version, p_idempotency_key: randomUUID() }, guardian);
    expect((await f.database.query('select count(*)::int as n from app_private.quote_acceptances where quote_id=$1', [quoteId])).rows[0].n).toBe(1);
    await guardian.auth.signOut({ scope: 'local' });
  });

  const requestLink = async (requestId: string) => (await f.database.query(
    'select state, version, matched_occurrence_id, customer_reply from app_private.tutoring_requests where id=$1', [requestId])).rows[0];
  const review = (requestId: string, version: number, state: string, occurrenceId: string | null, reply = 'Your group session is ready.') =>
    f.reviewer.rpc('review_tutoring_request', {
      p_request_id: requestId, p_state: state, p_customer_reply: reply, p_occurrence_id: occurrenceId,
      p_expected_version: version, p_idempotency_key: randomUUID(),
    });
  const groupCount = async (requestId: string) =>
    (await f.database.query('select count(*)::int n from app_private.private_groups where request_id=$1', [requestId])).rows[0].n as number;

  // Days of their own, past the ones the helper counter and the guardian test use.
  const onDay = (offset: number) => {
    const times = f.interval(offset);
    return { p_start_at: times.start_at, p_end_at: times.end_at, p_payment_due_at: new Date(Date.parse(times.start_at) - 7_200_000).toISOString() };
  };

  test('a reply keeps the private group session and cannot take it off the request', async () => {
    const requestId = await f.request();
    const { occurrence_id: occurrenceId } = await f.create(requestId, onDay(41));
    const before = await requestLink(requestId);
    const another = String((await f.occurrence('group', f.interval(42))).occurrence_id);
    for (const [state, occurrence] of [['reviewing', null], ['needs_information', null], ['matched', another]] as const) {
      expect((await review(requestId, before.version, state, occurrence)).error?.message).toBe('STATE_CONFLICT');
    }
    expect(await requestLink(requestId)).toEqual(before);
    // The group session is shorter than the sessions staff may newly propose; keeping it is still allowed.
    expect((await review(requestId, before.version, 'matched', occurrenceId)).error).toBeNull();
    expect(await requestLink(requestId)).toEqual({ ...before, version: before.version + 1, customer_reply: 'Your group session is ready.' });
    expect((await review(requestId, before.version + 1, 'closed', null, 'Closed on request.')).error).toBeNull();
  });

  test('a request whose group session was already removed cannot get a second group', async () => {
    const requestId = await f.request();
    await f.create(requestId, onDay(43));
    // What a reply could leave behind before the session was protected.
    await f.database.query("update app_private.tutoring_requests set state='reviewing', matched_occurrence_id=null, version=version+1 where id=$1", [requestId]);
    expect((await f.reviewer.rpc('create_private_group', f.groupArgs(requestId, onDay(44)))).error?.message).toBe('STATE_CONFLICT');
    expect(await groupCount(requestId)).toBe(1);
  });

  test('once the requester is released the request can move, but the friends keep the only group', async () => {
    const requestId = await f.request();
    const { occurrence_id: occurrenceId } = await f.create(requestId, onDay(45));
    await release((await f.seats(occurrenceId))[0]);
    const before = await requestLink(requestId);
    expect((await review(requestId, before.version, 'reviewing', null, 'We will look for another time.')).error).toBeNull();
    expect((await f.reviewer.rpc('create_private_group', f.groupArgs(requestId, onDay(46)))).error?.message).toBe('STATE_CONFLICT');
    expect(await groupCount(requestId)).toBe(1);
  });

  test('a group in which nobody holds a place does not block a new one', async () => {
    const requestId = await f.request();
    const { occurrence_id: occurrenceId } = await f.create(requestId, onDay(47));
    for (const seat of await f.seats(occurrenceId)) await release(seat);
    expect((await f.reviewer.rpc('create_private_group', f.groupArgs(requestId, onDay(48)))).error).toBeNull();
    expect(await groupCount(requestId)).toBe(2);
  });

  test('staff pick from sellable group offers and approved tutors without fee details', async () => {
    const options = await f.reviewer.rpc('get_private_group_options', {});
    expect(options.error).toBeNull();
    const data = options.data as { offers: Record<string, unknown>[]; tutors: Record<string, unknown>[] };
    expect(data.offers.find(offer => offer.offer_id === catalogFixtureIds.group3_offer)).toMatchObject({ group_size: 3, price_minor: GROUP3_PRICE });
    expect(data.tutors.map(tutor => tutor.tutor_id)).toContain(f.tutorId);
    expect(JSON.stringify(data)).not.toMatch(/fee_|compensation/);
    expect((await f.students[0].rpc('get_private_group_options', {})).error?.message).toBe('FORBIDDEN');
  });
});
