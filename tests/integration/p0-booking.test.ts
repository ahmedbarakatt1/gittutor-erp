import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { POST } from '../../src/app/api/v1/[...path]/route';
import { catalogFixtureIds as catalog } from '../../tools/catalog-seed';
import { getEnrollment, getGroupAmendment, getOperationProposal, getTutorAvailability, listAdminOccurrences, listOfferOccurrences } from '../../src/modules/booking/queries';
import { getPaymentInstructions, listMyCharges } from '../../src/modules/payments/queries';
import { raceBookingCalls, type BookingJson } from '../helpers/booking';
import { paymentFixture } from '../helpers/payments';
import { settleEnrollment } from '../helpers/financial-booking';
import { groupRemovalFixture } from '../helpers/group-removal';
import { loadLocalSupabase } from '../helpers/supabase';
import { createVerifiedRefund } from '../helpers/refunds';

vi.mock('server-only', () => ({}));

type Fixture = Awaited<ReturnType<typeof paymentFixture>>;
type Interval = ReturnType<Fixture['interval']>;
let f: Fixture;
let receiving: Awaited<ReturnType<Fixture['receiving']>>;

beforeAll(async () => {
  f = await paymentFixture({ isolatedLearners: true });
  receiving = await f.receiving();
}, 120_000);
beforeEach(async ({ task, onTestFinished }) => {
  if (!/^GT-(201|202|303) /.test(task.name)) return;
  const grant = await f.rpc('grant_staff_role', {
    p_account_id: f.learnerActors[3].id, p_role: 'admin', p_reason: 'Independent synthetic scheduling officer', p_idempotency_key: randomUUID(),
  });
  onTestFinished(async () => {
    await f.rpc('revoke_staff_role', { p_role_grant_id: grant.role_grant_id, p_reason: 'Synthetic scheduling duty ended', p_expected_version: grant.version, p_idempotency_key: randomUUID() });
  });
});
afterAll(async () => { await f?.close(); });

function fee(id: string, version: number, tier: 2 | 3 | null) {
  return f.rpc('approve_tutor_fee', {
    p_occurrence_id: id, p_tutor_id: f.tutorId, p_fee_minor: tier === 2 ? 45000 : tier === 3 ? 62500 : 25000,
    p_currency: 'EGP', p_duration_minutes: 60, p_compensation_policy_version_id: tier ? catalog.group_pricing : catalog.private_pricing,
    p_target_tier: tier, p_purpose: 'initial', p_reason: 'Exact initial synthetic agreement', p_expected_version: version, p_idempotency_key: randomUUID(),
  });
}

function reserveCall(id: string, index: number) {
  return { client: f.students[index], name: 'reserve_enrollment', args: { p_occurrence_id: id, p_learner_id: f.learners[index], p_idempotency_key: randomUUID() } };
}

async function consent(seat: BookingJson, index: number) {
  const quote = await f.rpc('get_quote', { p_quote_id: seat.quote_id }, f.students[index]);
  return f.rpc('accept_quote', { p_quote_id: seat.quote_id, p_quote_hash: quote.quote_hash, p_expected_version: quote.version, p_idempotency_key: randomUUID() }, f.students[index]);
}

// Funding before the initial fee leaves the roster eligible but forming. This lets us race
// actual versioned confirmations, not just the temporary holds that precede payment.
async function confirmOnce(id: string, version: unknown, seatIds: string[]) {
  const results = await raceBookingCalls([f.admin, f.students[3]].map(client => ({
    client, name: 'confirm_occurrence', args: { p_occurrence_id: id, p_expected_version: version, p_idempotency_key: randomUUID() },
  })));
  expect(results.filter(r => r.error === null)).toHaveLength(1);
  expect(results.find(r => r.error)?.error).toBe('VERSION_CONFLICT');
  expect(results.find(r => r.data)?.data).toMatchObject({ state: 'confirmed', confirmed_enrollment_ids: [...seatIds].sort() });
  const commitments = await f.database.query('select kind, jsonb_array_length(roster) as size from app_private.booking_commitments where occurrence_id=$1', [id]);
  expect(commitments.rows).toEqual([{ kind: 'initial', size: seatIds.length }]);
}

test('GT-201 two prepaid learners racing one private interval leave one funded booking and one tutor slot', async () => {
  const times = f.interval(), id = (await f.occurrence('private', times)).occurrence_id as string;
  const alternative = await f.occurrence('private');
  const sources = [];
  for (const index of [0, 1]) {
    const transfer = await f.transfer(receiving.id, 50000, true, false);
    const evidence = await f.evidence({ purpose: 'payer_ownership', parentType: 'transfer', parentId: transfer.id });
    await f.rpc('bind_transfer_payer', { p_transfer_id: transfer.id, p_payer_account_id: f.learnerActors[index].id,
      p_evidence_file_id: evidence, p_reason: 'Independent synthetic payer', p_expected_version: transfer.version, p_idempotency_key: randomUUID() }, f.reviewer);
    sources.push(transfer.id);
  }
  const results = await raceBookingCalls([reserveCall(id, 0), reserveCall(id, 1)]);
  expect(results.filter(r => r.data)).toHaveLength(1);
  const winner = results.findIndex(r => r.data), loser = 1 - winner;
  expect(results[loser].error).toBe('CAPACITY_CONFLICT');
  const seat = results[winner].data;
  expect(seat.customer_price_minor).toBe(50000);
  await consent(seat, winner);
  const charge = (await getEnrollment(f.students[winner], seat.enrollment_id)).funding.charge_id!;
  const file = await f.evidence({ purpose: 'payment_receipt', parentType: 'charge', parentId: charge,
    uploaderId: f.learnerActors[winner].id, learnerId: f.learners[winner], chargeId: charge });
  const receipt = await f.rpc('submit_receipt', { p_enrollment_id: seat.enrollment_id, p_charge_id: charge, p_file_id: file,
    p_receiving_account_version_id: receiving.versionId, p_channel: 'instapay', p_transferred_amount_minor: 50000, p_currency: 'EGP',
    p_reference: 'Winner source only', p_transferred_at: null, p_idempotency_key: randomUUID() }, f.students[winner]);
  const claim = await f.rpc('claim_review_case', { p_case_id: receipt.case_id, p_expected_version: 1, p_idempotency_key: randomUUID() }, f.reviewer);
  await f.rpc('allocate_transfer', { p_case_id: receipt.case_id, p_transfer_id: sources[winner], p_evidence_version: 1, p_payment_plan_id: null,
    p_allocations: [{ charge_id: charge, amount_minor: 50000 }], p_expected_version: claim.version, p_idempotency_key: randomUUID() }, f.reviewer);
  await confirmOnce(id, (await fee(id, 1, null)).version, [seat.enrollment_id]);
  const slots = await f.database.query(`select r.occurrence_id, o.state, e.learner_id, e.state as seat, r.start_at, r.end_at
    from app_private.tutor_reservations r join app_private.occurrences o on o.id=r.occurrence_id
    left join app_private.enrollments e on e.occurrence_id=o.id
    where r.tutor_id=$1 and r.active and r.start_at<$3 and r.end_at>$2`, [f.tutorId, times.start_at, times.end_at]);
  expect(slots.rows).toEqual([{ occurrence_id: id, state: 'confirmed', learner_id: f.learners[winner], seat: 'confirmed', start_at: new Date(times.start_at), end_at: new Date(times.end_at) }]);
  for (const index of [winner, loser]) {
    const balance = await f.database.query('select finance_private.finance_transfer_balance($1) as balance', [sources[index]]);
    expect(balance.rows[0].balance).toMatchObject({ gross_settled_minor: 50000, net_allocated_minor: index === winner ? 50000 : 0, available_minor: index === winner ? 0 : 50000 });
  }
  const alternatives = await listOfferOccurrences(f.students[loser], { offer_id: catalog.private_offer, occurrence_id: alternative.occurrence_id as string });
  expect(alternatives.items).toMatchObject([{ occurrence_id: alternative.occurrence_id, available_seats: 1 }]);
}, 120_000);

test('GT-202 the last group seat counts an unexpired hold through competing admission and funded confirmation', async () => {
  const id = (await f.occurrence('group')).occurrence_id as string;
  const capacity = await f.rpc('change_occurrence_capacity', { p_occurrence_id: id, p_capacity: 2, p_reason: 'Two physical places', p_expected_version: 1, p_idempotency_key: randomUUID() });
  const first = await f.reserve(id);
  const results = await raceBookingCalls([reserveCall(id, 1), reserveCall(id, 2)]);
  expect(results.filter(r => r.data)).toHaveLength(1);
  expect(results.find(r => r.error)?.error).toBe('CAPACITY_CONFLICT');
  const winner = results.findIndex(r => r.data) + 1, last = results[winner - 1].data;
  const occupancy = async () => (await f.database.query(`select o.state, o.capacity,
    count(*) filter(where e.state='held' and e.hold_expires_at>now())::int as holds,
    count(*) filter(where e.state='confirmed')::int as confirmed, array_agg(e.id order by e.id) as ids
    from app_private.occurrences o join app_private.enrollments e on e.occurrence_id=o.id where o.id=$1 group by o.id`, [id])).rows[0];
  const ids = [first.enrollment_id as string, last.enrollment_id as string].sort();
  expect(await occupancy()).toEqual({ state: 'forming', capacity: 2, holds: 2, confirmed: 0, ids });
  await consent(first, 0); await consent(last, winner);
  await settleEnrollment(f, first.enrollment_id as string, 0, 57500, receiving);
  await settleEnrollment(f, last.enrollment_id, winner, 57500, receiving);
  await confirmOnce(id, (await fee(id, capacity.version as number, 2)).version, ids);
  expect(await occupancy()).toEqual({ state: 'confirmed', capacity: 2, holds: 0, confirmed: 2, ids });
}, 120_000);

test('GT-203 concurrent group booking and consent retries expose one seat, one invoice and one payable request', async () => {
  const id = (await f.occurrence('group')).occurrence_id as string;
  const call = reserveCall(id, 0);
  const seats = await raceBookingCalls([call, call]);
  expect(seats.map(r => r.error)).toEqual([null, null]);
  const seat = seats[0].data;
  expect(seats[1].data).toEqual(seat);
  const quote = await f.rpc('get_quote', { p_quote_id: seat.quote_id }, f.learner);
  const accept = { client: f.learner, name: 'accept_quote', args: { p_quote_id: seat.quote_id, p_quote_hash: quote.quote_hash, p_expected_version: 1, p_idempotency_key: randomUUID() } };
  const accepted = await raceBookingCalls([accept, accept]);
  expect(accepted.map(r => r.error)).toEqual([null, null]);
  expect(accepted[1].data).toEqual(accepted[0].data);
  expect(await f.rpc(call.name, call.args, f.learner)).toEqual(seat);
  const rows = await f.database.query(`select e.id, e.state, e.learner_id, q.id as quote, a.terms_hash, c.id as charge, c.amount_minor::int as amount,
    ca.charge_id as payable, l.signed_minor::int as receivable from app_private.enrollments e
    left join app_private.quotes q on q.enrollment_id=e.id left join app_private.quote_acceptances a on a.quote_id=q.id
    left join finance_private.charges c on c.enrollment_id=e.id left join finance_private.charge_accounts ca on ca.charge_id=c.id
    left join finance_private.ledger_lines l on l.charge_id=c.id and l.account_code='receivable' where e.occurrence_id=$1`, [id]);
  const charge = rows.rows[0].charge;
  expect(rows.rows).toEqual([{ id: seat.enrollment_id, state: 'held', learner_id: f.learnerId, quote: seat.quote_id, terms_hash: quote.quote_hash,
    charge: expect.any(String), amount: 57500, payable: charge, receivable: 57500 }]);
  // The payment API keys collection instructions to the payable charge, not a separate gateway intent.
  const requests = (await listMyCharges(f.learner, { learner_id: f.learnerId })).items.filter(c => c.enrollment_id === seat.enrollment_id);
  expect(requests).toMatchObject([{ charge_id: charge, funding_quote_id: seat.quote_id, balance_minor: 57500 }]);
  const instructions = await getPaymentInstructions(f.learner, charge);
  expect(instructions).toMatchObject({ charge: requests[0], required_for_confirmation_minor: 28750, additional_required_minor: 28750 });
  expect(instructions.channels.filter(c => c.receiving_account_version_id === receiving.versionId)).toHaveLength(1);
  expect((await getPaymentInstructions(f.learner, charge)).charge).toEqual(requests[0]);
}, 120_000);

test('GT-204 a private request crossing the final ten minutes of a confirmed group loses while adjacency succeeds', async () => {
  const times = f.interval(), id = (await f.occurrence('group', times)).occurrence_id as string;
  await fee(id, 1, 2);
  for (const index of [0, 1]) {
    const seat = await f.reserve(id, index);
    await consent(seat, index);
    await settleEnrollment(f, seat.enrollment_id as string, index, 57500, receiving);
  }
  expect((await listAdminOccurrences(f.admin, { occurrence_id: id })).items[0].occurrence.state).toBe('confirmed');
  const at = (minutes: number) => new Date(Date.parse(times.start_at) + minutes * 60_000).toISOString();
  // The adjacent control is BEFORE the group, so it cannot itself explain the rejected interval.
  const requests = [50, -60].map(offset => ({ client: f.admin, name: 'create_occurrence', args: {
    p_offer_id: catalog.private_offer, p_tutor_id: f.tutorId, p_start_at: at(offset), p_end_at: at(offset + 60),
    p_time_zone: 'Africa/Cairo', p_target_tier: null, p_idempotency_key: randomUUID(),
  } }));
  const [overlap, adjacent] = await raceBookingCalls(requests);
  expect(overlap.error).toBe('SCHEDULE_CONFLICT'); expect(adjacent.error).toBeNull();
  const reserved = await f.database.query(`select o.id, o.format, o.state, r.start_at, r.end_at from app_private.tutor_reservations r
    join app_private.occurrences o on o.id=r.occurrence_id where r.tutor_id=$1 and r.active and r.start_at<$3 and r.end_at>$2 order by r.start_at`, [f.tutorId, at(-60), at(110)]);
  expect(reserved.rows).toEqual([
    { id: adjacent.data.occurrence_id, format: 'private', state: 'forming', start_at: new Date(at(-60)), end_at: new Date(times.start_at) },
    { id, format: 'group', state: 'confirmed', start_at: new Date(times.start_at), end_at: new Date(times.end_at) },
  ]);
}, 120_000);

async function approveMove(id: string, version: number, times: Interval, count: number, actor = f.admin) {
  const proposal = await f.rpc('create_operation_proposal', { p_kind: 'reschedule', p_target_id: id,
    p_requested_terms: { target_type: 'occurrence', ...times, time_zone: 'Africa/Cairo', expires_at: new Date(Date.now() + 600_000).toISOString() },
    p_expected_version: version, p_reason: 'Propose an exact alternate interval', p_idempotency_key: randomUUID() }, actor);
  const proposalId = proposal.proposal_id as string;
  for (const client of [...f.students.slice(0, count), f.tutor]) {
    const view = await getOperationProposal(client, proposalId, { view: client === f.tutor ? 'tutor' : 'customer' });
    expect(view.can_accept).toBe(true);
    await f.rpc('accept_operation_proposal', { p_proposal_id: proposalId, p_terms_hash: view.terms_hash, p_expected_version: view.version, p_idempotency_key: randomUUID() }, client);
  }
  const review = await getOperationProposal(actor, proposalId, { view: 'admin' });
  await f.rpc('approve_operation_proposal', { p_proposal_id: proposalId, p_terms_hash: review.terms_hash, p_decision: 'approved',
    p_reason: 'Authorize exactly the accepted time', p_expected_version: review.version, p_idempotency_key: randomUUID() }, actor);
  return proposalId;
}

function move(id: string, version: number, times: Interval, proposal: string | null) {
  return { p_occurrence_id: id, p_start_at: times.start_at, p_end_at: times.end_at, p_time_zone: 'Africa/Cairo',
    p_accepted_proposal_id: proposal, p_reason: 'Commit selected time', p_expected_version: version, p_idempotency_key: randomUUID() };
}

async function competingMoves(id: string, funded: boolean) {
  const actors = [f.admin, f.students[3]], times = [f.interval(), f.interval()];
  const read = async (actor: typeof f.admin) => (await listAdminOccurrences(actor, { occurrence_id: id })).items[0].occurrence;
  const [a, b] = await Promise.all(actors.map(read));
  expect(a).toEqual(b); expect(a.state).toBe(funded ? 'confirmed' : 'forming');
  if (!funded) expect(a.version).toBe(1);
  const calls = [];
  for (const [index, actor] of actors.entries()) {
    const proposal = funded ? await approveMove(id, a.version, times[index], 1, actor) : null;
    calls.push({ client: actor, name: 'reschedule_occurrence', args: move(id, a.version, times[index], proposal) });
  }
  const results = await raceBookingCalls(calls);
  expect(results.filter(r => r.data)).toHaveLength(1);
  const winner = results.findIndex(r => r.data), loser = 1 - winner;
  expect(results[loser].error).toBe('VERSION_CONFLICT');
  const saved = await read(actors[loser]);
  expect(saved).toMatchObject({ occurrence_id: id, version: a.version + 1, state: a.state });
  expect(new Date(saved.start_at).toISOString()).toBe(times[winner].start_at);
  expect(new Date(saved.end_at).toISOString()).toBe(times[winner].end_at);
  const slots = await f.database.query('select start_at,end_at from app_private.tutor_reservations where active and occurrence_id=$1', [id]);
  expect(slots.rows).toEqual([{ start_at: new Date(saved.start_at), end_at: new Date(saved.end_at) }]);
  if (!funded) {
    await f.occurrence('private', times[loser]);
    const retry = await actors[loser].rpc('reschedule_occurrence', move(id, saved.version, times[loser], null));
    expect(retry.error?.message).toBe('SCHEDULE_CONFLICT');
    expect(await read(actors[loser])).toEqual(saved);
  }
}

test('GT-303 two staff read version one and the loser reloads the winner before a conflicting retry', async () => {
  await competingMoves((await f.occurrence()).occurrence_id as string, false);
}, 120_000);

test('GT-303 two independently approved moves of a funded meeting commit one accepted interval', async () => {
  const id = (await f.occurrence()).occurrence_id as string;
  const seat = await f.reserve(id); await consent(seat, 0); await fee(id, 1, null);
  await settleEnrollment(f, seat.enrollment_id as string, 0, 50000, receiving);
  await competingMoves(id, true);
  expect(await getEnrollment(f.learner, seat.enrollment_id as string)).toMatchObject({ state: 'confirmed', funding: { allocated_minor: 50000, balance_minor: 0 } });
}, 120_000);

test('GT-1609 excluding a funded interval races real confirmation on the tutor schedule lock', async () => {
  const times = f.interval(), id = (await f.occurrence('private', times)).occurrence_id as string;
  const seat = await f.reserve(id); await consent(seat, 0);
  await settleEnrollment(f, seat.enrollment_id as string, 0, 50000, receiving);
  const agreement = await fee(id, 1, null);
  const before = await getTutorAvailability(f.tutor);
  expect(before.committed_occurrence_ids).toContain(id);
  expect(await getEnrollment(f.learner, seat.enrollment_id as string)).toMatchObject({ state: 'held', funding: { eligible: true } });
  // Forming reservations already occupy the interval, so either lock order must reject its removal.
  const [edit, confirmation] = await raceBookingCalls([
    { client: f.tutor, name: 'set_availability', args: { p_tutor_id: f.tutorId, p_weekly_intervals: before.weekly_intervals,
      p_dated_exceptions: [{ local_date: times.start_at.slice(0, 10), intervals: [] }], p_expected_version: before.version,
      p_reason: 'Time off excluding the pending class', p_idempotency_key: randomUUID() } },
    { client: f.admin, name: 'confirm_occurrence', args: { p_occurrence_id: id, p_expected_version: agreement.version, p_idempotency_key: randomUUID() } },
  ]);
  expect(edit).toEqual({ data: null, error: 'SCHEDULE_CONFLICT' });
  expect(confirmation.error).toBeNull();
  expect(confirmation.data).toMatchObject({ state: 'confirmed', confirmed_enrollment_ids: [seat.enrollment_id] });
  expect([edit, confirmation].filter(result => result.error === null)).toHaveLength(1);
  expect((await f.database.query("select count(*)::int as n from app_private.enrollments where occurrence_id=$1 and state='cancelled'", [id])).rows[0].n).toBe(0);
  expect(await getTutorAvailability(f.tutor)).toEqual(before);
  const rows = await f.database.query(`select o.state,e.state as enrollment, o.availability_version, r.active,r.start_at,r.end_at,
    app_private.booking_schedule_covered($2::jsonb,$3::jsonb,r.start_at,r.end_at) as covered
    from app_private.occurrences o join app_private.enrollments e on e.occurrence_id=o.id
    join app_private.tutor_reservations r on r.occurrence_id=o.id where o.id=$1`, [id, JSON.stringify(before.weekly_intervals), JSON.stringify(before.dated_exceptions)]);
  expect(rows.rows).toEqual([{ state: 'confirmed', enrollment: 'confirmed', availability_version: before.version, active: true, start_at: new Date(times.start_at), end_at: new Date(times.end_at), covered: true }]);

  // Now the commitment already exists. Re-submit as the real tutor through the Next HTTP handler.
  const local = loadLocalSupabase(), origin = 'http://localhost:3000';
  vi.stubEnv('APP_BASE_URL', origin);
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', local.url);
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY', local.publishable_key);
  try {
    const session = (await f.tutor.auth.getSession()).data.session!;
    const request = new NextRequest(`${origin}/api/v1/availability`, {
      method: 'POST', headers: { origin, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
      body: JSON.stringify({ tutor_id: f.tutorId, weekly_intervals: before.weekly_intervals,
        dated_exceptions: [{ local_date: times.start_at.slice(0, 10), intervals: [] }], reason: 'Exclude an existing class', expected_version: before.version }),
    });
    request.cookies.set(`sb-${new URL(local.url).hostname.split('.')[0]}-auth-token`, `base64-${Buffer.from(JSON.stringify(session)).toString('base64url')}`);
    const response = await POST(request, { params: Promise.resolve({ path: ['availability'] }) });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'SCHEDULE_CONFLICT', field_errors: { conflicting_occurrence_ids: [id] } });
  } finally { vi.unstubAllEnvs(); }
  expect(await getTutorAvailability(f.tutor)).toEqual(before);
  expect(await getEnrollment(f.learner, seat.enrollment_id as string)).toMatchObject({ state: 'confirmed', occurrence: { occurrence_id: id, version: confirmation.data.version, state: 'confirmed' } });
}, 120_000);

async function formingAddition(target: 3 | 4) {
  const base = target === 3 ? 2 : 3, originalPrice = target === 3 ? 57500 : 55000;
  const proposedPrice = target === 3 ? 55000 : 50000, total = target === 3 ? 165000 : 200000;
  const proposedFee = target === 3 ? 62500 : 72500, termsVersion = target === 3 ? 2 : 3;
  const policy = target === 3 ? catalog.group3_policy : catalog.group4_policy;
  const times = f.interval();
  const occurrence = await f.rpc('create_occurrence', { p_offer_id: target === 3 ? catalog.group2_offer : catalog.group3_offer,
    p_tutor_id: f.tutorId, p_start_at: times.start_at, p_end_at: times.end_at, p_time_zone: 'Africa/Cairo',
    p_target_tier: base, p_idempotency_key: randomUUID() });
  const id = occurrence.occurrence_id as string, originals: string[] = [];
  for (let index = 0; index < base; index++) {
    const seat = await f.reserve(id, index); await consent(seat, index);
    originals.push(seat.enrollment_id as string);
  }
  let version = 1;
  let openingFee: string | null = null;
  const transfers: string[] = [];
  // An amendment always confirms its target. A consented time change is what issues
  // accepted quote version two without confirming. The tutor can accept that change
  // only while the current fee is approved. Pay the 55000 quotes before that fee:
  // confirmation requires both, so the roster stays forming.
  if (target === 4) {
    for (const [index, enrollment] of originals.entries()) {
      transfers.push((await settleEnrollment(f, enrollment, index, originalPrice, receiving)).transferId);
    }
    const agreed = await fee(id, version, 3);
    openingFee = agreed.fee_agreement_id as string;
    version = agreed.version as number;
    const next = f.interval();
    const proposal = await approveMove(id, version, next, base);
    version = (await f.rpc('reschedule_occurrence', move(id, version, next, proposal))).version as number;
  }
  const history = async () => (await f.database.query(`select q.id,q.version,q.customer_price_minor::int as price,q.terms_hash,a.id as acceptance,a.accepted_at
    from app_private.quotes q join app_private.quote_acceptances a on a.quote_id=q.id and a.terms_hash=q.terms_hash
    where q.enrollment_id=any($1::uuid[]) and q.version<$2 order by q.id`, [originals, termsVersion])).rows;
  const historical = await history();
  expect(historical.filter(row => row.version === termsVersion - 1 && row.price === originalPrice)).toHaveLength(base);
  expect(historical).toHaveLength(base * (termsVersion - 1));
  if (target === 3) {
    for (const [index, enrollment] of originals.entries()) {
      transfers.push((await settleEnrollment(f, enrollment, index, originalPrice, receiving)).transferId);
    }
  }
  // An initial fee would let the added seat auto-confirm the old tier and stale this quote.
  const prospective = await f.rpc('approve_tutor_fee', { p_occurrence_id: id, p_tutor_id: f.tutorId, p_fee_minor: proposedFee,
    p_currency: 'EGP', p_duration_minutes: 60, p_compensation_policy_version_id: catalog.group_pricing, p_target_tier: target,
    p_purpose: 'amendment', p_reason: 'Exact prospective fee', p_expected_version: version, p_idempotency_key: randomUUID() });
  const ledger = async () => (await f.database.query(`select l.id,l.transaction_id,l.account_code,l.signed_minor from finance_private.ledger_lines l
    where l.enrollment_id in (select id from app_private.enrollments where occurrence_id=$1)
       or l.charge_id in (select c.id from finance_private.charges c join app_private.enrollments e on e.id=c.enrollment_id where e.occurrence_id=$1)
       or l.transfer_id=any($2::uuid[]) order by l.id`, [id, transfers])).rows;
  const allocationRows = async () => (await f.database.query('select * from finance_private.payment_allocations where transfer_id=any($1::uuid[]) order by id', [transfers])).rows;
  const before = await ledger();
  const allocationsBeforeQuote = await allocationRows();
  expect(before.filter(l => l.account_code === 'channel_cash')).toHaveLength(base);
  expect(allocationsBeforeQuote).toHaveLength(base);
  const proposal = await f.rpc('propose_group_amendment', { p_occurrence_id: id, p_add_learner_ids: [f.learners[base]], p_remove_enrollment_ids: [],
    p_target_tier: target, p_fee_agreement_id: prospective.fee_agreement_id, p_replacement_policy_version_id: policy,
    p_expires_at: new Date(Date.now() + 600_000).toISOString(), p_reason: 'Offer the lower per-seat rate', p_expected_version: version, p_idempotency_key: randomUUID() });
  const amendment = proposal.amendment_id as string;
  const quoted = await ledger();
  expect(quoted).toEqual(before);
  expect(quoted.length - before.length).toBe(0);
  expect(await allocationRows()).toEqual(allocationsBeforeQuote);
  const terms = (await f.database.query(`select q.id,q.base_terms_version,q.version,q.customer_price_minor::int as price,t.learner_id,t.enrollment_id,
    sum(q.customer_price_minor) over ()::int as total from app_private.operation_customer_terms t join app_private.quotes q on q.id=t.proposed_quote_id
    where t.proposal_id=$1`, [amendment])).rows;
  expect(terms).toHaveLength(target);
  expect(terms.map(t => t.id).sort()).toEqual([...(proposal.affected_quote_ids as string[])].sort());
  for (const t of terms) {
    expect(t).toMatchObject({ base_terms_version: termsVersion, price: proposedPrice, total });
    if (originals.includes(t.enrollment_id)) expect(t.version).toBe(termsVersion);
  }
  const added = terms.find(t => t.learner_id === f.learners[base]).enrollment_id;
  expect((await f.database.query('select id from finance_private.charges where enrollment_id=$1', [added])).rows).toEqual([]);
  const commit = () => ({ p_amendment_id: amendment, p_expected_version: proposal.version, p_idempotency_key: randomUUID() });
  for (const client of [...f.students.slice(0, target), f.tutor]) {
    expect((await f.admin.rpc('commit_group_amendment', commit())).error?.message).toBe('CONSENT_REQUIRED');
    const view = await getGroupAmendment(client, amendment, { view: client === f.tutor ? 'tutor' : 'customer' });
    expect(view.can_accept).toBe(true);
    expect(view.terms).toMatchObject(client === f.tutor ? { fee_agreement_id: prospective.fee_agreement_id, fee_minor: proposedFee } : { customer_price_minor: proposedPrice });
    await f.rpc('accept_group_amendment', { p_amendment_id: amendment, p_terms_hash: view.terms_hash, p_expected_version: view.version, p_idempotency_key: randomUUID() }, client);
  }
  expect((await f.admin.rpc('commit_group_amendment', commit())).error?.message).toBe('INSUFFICIENT_FUNDS');
  expect((await ledger()).filter(l => l.account_code === 'channel_cash')).toEqual(before.filter(l => l.account_code === 'channel_cash'));
  transfers.push((await settleEnrollment(f, added, base, proposedPrice, receiving)).transferId);
  const allocations = async () => (await f.database.query('select * from finance_private.payment_allocations where transfer_id=any($1::uuid[]) order by id', [transfers])).rows;
  const paid = await allocations(); expect(paid).toHaveLength(target);
  const cash = (await ledger()).filter(l => l.account_code === 'channel_cash');
  expect(cash).toHaveLength(target);
  expect((await f.tutor.rpc('commit_group_amendment', commit())).error?.message).toBe('FORBIDDEN');
  const snapshot = async () => (await f.database.query(`select o.state,o.target_tier,o.current_fee_agreement_id,o.quote_terms_version,
    count(*) filter(where e.state='confirmed')::int as confirmed from app_private.occurrences o join app_private.enrollments e on e.occurrence_id=o.id
    where o.id=$1 group by o.id`, [id])).rows[0];
  expect(await snapshot()).toEqual({ state: 'forming', target_tier: base, current_fee_agreement_id: openingFee, quote_terms_version: termsVersion - 1, confirmed: 0 });
  const args = commit(), committed = await f.rpc('commit_group_amendment', args);
  expect(committed.charge_adjustment_ids).toHaveLength(base);
  expect(await f.rpc('commit_group_amendment', args)).toEqual(committed);
  expect(await snapshot()).toEqual({ state: 'confirmed', target_tier: target, current_fee_agreement_id: prospective.fee_agreement_id, quote_terms_version: termsVersion, confirmed: target });
  expect(await history()).toEqual(historical);
  expect(await allocations()).toEqual(paid);
  for (const [index, transferId] of transfers.entries()) {
    const balance = await f.database.query('select finance_private.finance_transfer_balance($1) as balance', [transferId]);
    const gross = index < base ? originalPrice : proposedPrice;
    expect(balance.rows[0].balance).toMatchObject({ gross_settled_minor: gross, net_allocated_minor: proposedPrice, available_minor: gross - proposedPrice });
  }
  expect((await ledger()).filter(l => l.account_code === 'channel_cash')).toEqual(cash);
  const checked = await f.database.query(`select e.learner_id, q.id, q.customer_price_minor::int as price, finance_private.finance_charge_balance(c.id) as balance
    from app_private.enrollments e join app_private.quotes q on q.id=e.current_quote_id
    join app_private.quote_acceptances a on a.quote_id=q.id and a.terms_hash=q.terms_hash
    join app_private.operation_proposal_acceptances p on p.id=a.source_proposal_acceptance_id and p.proposal_id=$2 and p.participant_id=e.learner_id
    join finance_private.charges c on c.enrollment_id=e.id where e.occurrence_id=$1 and e.state='confirmed'`, [id, amendment]);
  expect(checked.rows.map(r => r.id).sort()).toEqual(terms.map(t => t.id).sort());
  for (const row of checked.rows) expect(row).toMatchObject({ price: proposedPrice, balance: { commercial_net_minor: proposedPrice, allocated_cash_minor: proposedPrice, receivable_minor: 0 } });
  const approval = await f.database.query(`select a.actor_account_id, b.target_tier, b.policy_version_id, b.fee_agreement_id, g.fee_minor::int as fee,
    (select sum((item->>'customer_price_minor')::int)::int from jsonb_array_elements(b.roster) item) as tuition
    from app_private.booking_commitments b join finance_private.tutor_fee_agreements g on g.id=b.fee_agreement_id
    join app_private.operation_proposal_approvals a on a.proposal_id=$2 and a.decision='approved'
    where b.occurrence_id=$1 and b.kind='amendment' and b.occurrence_version=$3`, [id, amendment, committed.occurrence_version]);
  expect(approval.rows).toEqual([{ actor_account_id: f.adminId, target_tier: target, policy_version_id: policy, fee_agreement_id: prospective.fee_agreement_id, fee: proposedFee, tuition: total }]);
}

test('GT-1206 forming two to three requires fresh consent and commits version two at 55000 without quote cash', async () => {
  await formingAddition(3);
}, 120_000);

test('GT-1207 forming three to four commits version three at 50000 and preserves prior acceptances and allocations', async () => {
  await formingAddition(4);
}, 120_000);

test('GT-1208 a guaranteed dropout rejects automatic three-tier repricing and leaves the accepted terms intact', async () => {
  const group = await groupRemovalFixture(4, true, { isolatedLearners: true });
  try {
    const original = async () => (await group.database.query(`select o.state,o.target_tier,o.current_fee_agreement_id, g.fee_minor::int as fee,
      p.content->'post_confirmation_dropout_price_guarantee' as guarantee, e.id,e.current_quote_id,q.customer_price_minor::int as price,
      finance_private.finance_charge_balance(c.id) as balance from app_private.occurrences o join app_private.policy_versions p on p.id=o.policy_version_id
      join finance_private.tutor_fee_agreements g on g.id=o.current_fee_agreement_id join app_private.enrollments e on e.occurrence_id=o.id
      join app_private.quotes q on q.id=e.current_quote_id join finance_private.charges c on c.enrollment_id=e.id
      where o.id=$1 and e.state='confirmed' order by e.id`, [group.occurrenceId])).rows;
    const before = await original(); expect(before).toHaveLength(4);
    for (const row of before) expect(row).toMatchObject({ state: 'confirmed', target_tier: 4, current_fee_agreement_id: group.feeId, fee: 72500,
      guarantee: true, price: 50000, balance: { commercial_net_minor: 50000, allocated_cash_minor: 50000, receivable_minor: 0 } });
    const proposal = await group.rpc('propose_group_amendment', { p_occurrence_id: group.occurrenceId, p_add_learner_ids: [],
      p_remove_enrollment_ids: [group.seats[3]], p_target_tier: 3, p_fee_agreement_id: group.feeId, p_replacement_policy_version_id: catalog.group3_policy,
      p_removed_remedy: 'cash_refund', p_expires_at: new Date(Date.now() + 600_000).toISOString(), p_reason: 'Attempt an automatic switch to the three-seat tariff',
      p_expected_version: group.current.version, p_idempotency_key: randomUUID() });
    const proposed = await group.database.query(`select q.customer_price_minor::int as price, q.target_tier, q.policy_version_id from app_private.operation_customer_terms t
      join app_private.quotes q on q.id=t.proposed_quote_id where t.proposal_id=$1 and t.enrollment_id<>$2`, [proposal.amendment_id, group.seats[3]]);
    expect(proposed.rows).toHaveLength(3);
    for (const row of proposed.rows) expect(row).toEqual({ price: 50000, target_tier: 3, policy_version_id: catalog.group3_policy });
    const automatic = await group.admin.rpc('commit_group_amendment', { p_amendment_id: proposal.amendment_id, p_expected_version: proposal.version, p_idempotency_key: randomUUID() });
    expect(automatic.error?.message).toBe('CONSENT_REQUIRED');
    expect(await original()).toEqual(before);
    for (const client of [...group.students, group.tutor]) {
      const view = await getGroupAmendment(client, proposal.amendment_id as string, { view: client === group.tutor ? 'tutor' : 'customer' });
      expect(view.can_accept).toBe(true);
      await group.rpc('accept_group_amendment', { p_amendment_id: proposal.amendment_id, p_terms_hash: view.terms_hash,
        p_expected_version: view.version, p_idempotency_key: randomUUID() }, client);
    }
    const committed = await group.rpc('commit_group_amendment', { p_amendment_id: proposal.amendment_id, p_expected_version: proposal.version, p_idempotency_key: randomUUID() });
    const remedies = await group.database.query('select id,mode,value_minor::int as amount from finance_private.financial_remedy_plans where proposal_id=$1', [proposal.amendment_id]);
    expect(remedies.rows).toEqual([{ id: expect.any(String), mode: 'cash', amount: 50000 }]);
    const payer = { ...group, learner: group.students[3], learnerId: group.learners[3], learnerAccountId: group.learnerActors[3].id };
    const refund = await createVerifiedRefund(payer, 50000, group.paid[3].transferId);
    const approved = await group.rpc('approve_refund', { p_refund_id: refund.refundId, p_remedy_id: remedies.rows[0].id,
      p_destination_version_id: refund.destinationVersionId, p_amount_minor: 50000, p_reason: 'Full guaranteed dropout refund',
      p_expected_version: refund.version, p_idempotency_key: randomUUID() });
    const attempt = await group.rpc('record_refund_attempt', { p_refund_id: refund.refundId, p_external_reference: randomUUID(),
      p_expected_version: approved.version, p_idempotency_key: randomUUID() });
    const evidence = await group.evidence({ purpose: 'refund_outcome', parentType: 'refund_attempt', parentId: attempt.attempt_id as string });
    const settled = await group.rpc('reconcile_refund', { p_refund_id: refund.refundId, p_attempt_id: attempt.attempt_id, p_outcome: 'settled',
      p_evidence_file_id: evidence, p_external_reference: randomUUID(), p_settled_at: new Date(Date.now() - 1000).toISOString(),
      p_expected_version: attempt.version, p_idempotency_key: randomUUID() });
    expect(settled.state).toBe('settled');
    const after = await original();
    expect(after.map(row => row.id).sort()).toEqual(group.seats.slice(0, 3).sort());
    for (const row of after) expect(row).toMatchObject({ state: 'confirmed', target_tier: 3, current_fee_agreement_id: group.feeId,
      price: 50000, fee: 72500, balance: { commercial_net_minor: 50000, allocated_cash_minor: 50000, receivable_minor: 0 } });
    // Re-applying the published three-person tariff after settlement is a new contract, not an automatic edit.
    const fee = await group.rpc('approve_tutor_fee', { p_occurrence_id: group.occurrenceId, p_tutor_id: group.tutorId, p_fee_minor: 62500,
      p_currency: 'EGP', p_duration_minutes: 60, p_compensation_policy_version_id: catalog.group_pricing, p_target_tier: 3, p_purpose: 'amendment',
      p_reason: 'Proposed three-person fee', p_expected_version: committed.occurrence_version, p_idempotency_key: randomUUID() });
    const reprice = await group.rpc('propose_group_amendment', { p_occurrence_id: group.occurrenceId, p_add_learner_ids: [], p_remove_enrollment_ids: [],
      p_target_tier: 3, p_fee_agreement_id: fee.fee_agreement_id, p_replacement_policy_version_id: catalog.group3_policy,
      p_expires_at: new Date(Date.now() + 600_000).toISOString(), p_reason: 'Apply the published three-person tariff',
      p_expected_version: committed.occurrence_version, p_idempotency_key: randomUUID() });
    const tariff = await group.database.query('select q.customer_price_minor::int as price from app_private.operation_customer_terms t join app_private.quotes q on q.id=t.proposed_quote_id where t.proposal_id=$1', [reprice.amendment_id]);
    expect(tariff.rows.map(row => row.price).sort()).toEqual([55000, 55000, 55000]);
    const denied = await group.admin.rpc('commit_group_amendment', { p_amendment_id: reprice.amendment_id, p_expected_version: reprice.version, p_idempotency_key: randomUUID() });
    expect(denied.error?.message).toBe('CONSENT_REQUIRED');
    expect(await original()).toEqual(after);
    const balances = await group.database.query(`select e.state,finance_private.finance_charge_balance(c.id) as balance from app_private.enrollments e
      join finance_private.charges c on c.enrollment_id=e.id where e.id=$1`, [group.seats[3]]);
    expect(balances.rows).toMatchObject([{ state: 'cancelled', balance: { commercial_net_minor: 0, allocated_cash_minor: 0, receivable_minor: 0 } }]);
    const cash = await group.database.query("select sum(signed_minor)::int as amount from finance_private.ledger_lines where account_code='channel_cash' and transfer_id=any($1::uuid[])", [group.paid.map(p => p.transferId)]);
    const tuition = after.reduce((sum, row) => sum + row.balance.commercial_net_minor, 0);
    expect({ tuition, cash: cash.rows[0].amount, contribution: tuition - after[0].fee }).toEqual({ tuition: 150000, cash: 150000, contribution: 77500 });
  } finally { await group.close(); }
}, 120_000);
