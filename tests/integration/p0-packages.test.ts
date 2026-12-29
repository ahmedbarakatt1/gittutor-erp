import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { expect, test } from 'vitest';
import { getOperationProposal } from '../../src/modules/booking/queries';
import { packageWorkflowLabel } from '../../src/modules/packages/workflow-label';
import { getMyPackage, getPackageProposal } from '../../src/modules/packages/queries';
import { cairoDate } from '../../src/modules/shared/primitives';
import { catalogFixtureIds } from '../../tools/catalog-seed';
import { fixtureId } from '../../tools/db-seed';
import { raceBookingCalls } from '../helpers/booking';
import { settleEnrollment } from '../helpers/financial-booking';
import { paymentFixture } from '../helpers/payments';
import { loadLocalSupabase } from '../helpers/supabase';
import { policyFixture } from '../unit/policy-vectors';

const named = 'named_entitlement_covers_eligible_occurrence';
const valueMode = 'allocated_value_with_explicit_top_up';
type Fixture = Awaited<ReturnType<typeof paymentFixture>>;
type Mode = typeof named | typeof valueMode;
const pricing = catalogFixtureIds.group_pricing;

// Purchase a distinct published contract for the 2000-quanta remedy and discounted single-unit cases.
async function contractFor(f: Fixture, units: number, price: number, mode: Mode) {
  if (units === 3000) return { purchaseId: f.purchaseId, chargeId: f.chargeId, policyId: f.policyId, offerId: f.offerId };
  const content = policyFixture('group');
  Object.assign(content, { group_target_size: 2, group_minimum_size: 2, group_capacity: 2,
    customer_pricing_version: pricing, compensation_policy_version: pricing,
    confirmation_funding_sources: ['verified_payment_allocation', mode === named ? 'reserved_named_package_entitlement' : 'reserved_eligible_package_value'] });
  const pack = content.package_contract as Record<string, unknown>;
  Object.assign(pack, { package_policy_version_id: null, eligible_offer_ids: null, grant_credit_quanta: units,
    purchase_value_minor: price, coverage_rule: mode, expiry_mode: 'days_from_grant', expiry_days: 90 });
  const policyId = String((await f.rpc('create_policy_draft', { p_kind: 'booking', p_scope: 'group', p_content: content, p_idempotency_key: randomUUID() })).resource_id);
  const offerId = String((await f.rpc('create_offer', { p_subject_id: fixtureId('subject_calculus'), p_format: 'group',
    p_duration_minutes: 60, p_capacity: 2, p_target_tier: 2, p_pricing_version_id: pricing, p_policy_version_id: policyId, p_idempotency_key: randomUUID() })).resource_id);
  Object.assign(pack, { package_policy_version_id: policyId, eligible_offer_ids: [offerId] });
  await f.rpc('update_policy_draft', { p_policy_version_id: policyId, p_content: content, p_expected_version: 1, p_idempotency_key: randomUUID() });
  await f.rpc('approve_policy_version', { p_policy_version_id: policyId, p_effective_at: new Date().toISOString(),
    p_approval_note: 'Synthetic funded exact package variant', p_expected_version: 2, p_idempotency_key: randomUUID() });
  await f.rpc('publish_offer', { p_offer_id: offerId, p_effective_at: new Date().toISOString(), p_expected_version: 1, p_idempotency_key: randomUUID() });
  const terms = await f.rpc('get_package_contract', { p_package_contract_version_id: policyId, p_learner_id: f.learnerId }, f.learner);
  const purchase = await f.rpc('purchase_package', { p_learner_id: f.learnerId, p_package_contract_version_id: policyId,
    p_accepted_terms_hash: terms.terms_hash, p_idempotency_key: randomUUID() }, f.learner);
  return { purchaseId: String(purchase.resource_id), chargeId: String(purchase.charge_id), policyId, offerId };
}

async function fund(f: Fixture, units = 3000, price = 150000, mode: Mode = named) {
  const source = await contractFor(f, units, price, mode);
  const account = await f.receiving();
  const transfer = await f.transfer(account.id, price);
  const file = await f.evidence({ purpose: 'payment_receipt', parentType: 'charge', parentId: source.chargeId,
    uploaderId: f.learnerAccountId, learnerId: f.learnerId, chargeId: source.chargeId });
  const receipt = await f.rpc('submit_receipt', { p_enrollment_id: null, p_charge_id: source.chargeId, p_file_id: file,
    p_receiving_account_version_id: account.versionId, p_channel: 'instapay', p_transferred_amount_minor: price,
    p_currency: 'EGP', p_reference: `synthetic-${randomUUID()}`, p_transferred_at: null, p_idempotency_key: randomUUID() }, f.learner);
  const claim = await f.rpc('claim_review_case', { p_case_id: receipt.case_id, p_expected_version: 1, p_idempotency_key: randomUUID() }, f.reviewer);
  const args = { p_case_id: receipt.case_id, p_transfer_id: transfer.id, p_evidence_version: 1, p_payment_plan_id: null,
    p_allocations: [{ charge_id: source.chargeId, amount_minor: price }], p_expected_version: claim.version, p_idempotency_key: randomUUID() };
  const allocation = await f.rpc('allocate_transfer', args, f.reviewer);
  expect(await f.rpc('allocate_transfer', args, f.reviewer)).toEqual(allocation);
  const current = (await getMyPackage(f.learner, source.purchaseId)).package;
  expect(current).toMatchObject({ purchase_state: 'activated', purchased_granted_credit_quanta: units,
    balances: { available_credit_quanta: units, available_value_minor: price, reserved_credit_quanta: 0 } });
  return { ...source, version: current.version, account, mode, transferId: transfer.id, receiptId: receipt.receipt_id, price };
}
type Funded = Awaited<ReturnType<typeof fund>>;

async function money(f: Fixture, source: Funded, enrollment?: string) {
  const cash = (await f.database.query(`select l.signed_minor::int,l.transfer_id from finance_private.ledger_lines l
    where l.account_code='channel_cash' and (l.transfer_id=$1 or l.package_purchase_id=$2 or l.enrollment_id=$3)`,
  [source.transferId, source.purchaseId, enrollment])).rows;
  expect(cash).toEqual([{ signed_minor: source.price, transfer_id: source.transferId }]);
  expect((await f.database.query('select id from app_private.receipts where charge_id=$1 or enrollment_id=$2',
    [source.chargeId, enrollment])).rows).toEqual([{ id: source.receiptId }]);
  expect((await f.database.query(`select id from finance_private.refunds where source_id=$1 or source_id in
    (select id from finance_private.charges where enrollment_id=$2)`, [source.chargeId, enrollment])).rows).toEqual([]);
  return (await f.database.query(`select -coalesce(sum(signed_minor) filter(where account_code='deferred_package_obligation'),0)::int liability,
    -coalesce(sum(signed_minor) filter(where account_code='tuition_revenue'),0)::int revenue
    from finance_private.ledger_lines where package_purchase_id=$1 or enrollment_id=$2`, [source.purchaseId, enrollment])).rows[0];
}

async function reserve(f: Fixture, source: Funded, tier: 2 | 4 = 2) {
  const times = f.interval();
  const occurrence = await f.rpc('create_occurrence', { p_offer_id: source.offerId, p_tutor_id: f.tutorId,
    p_start_at: times.start_at, p_end_at: times.end_at, p_time_zone: 'Africa/Cairo', p_target_tier: tier, p_idempotency_key: randomUUID() });
  const occurrenceId = String(occurrence.resource_id);
  const seat = await f.reserve(occurrenceId);
  const enrollmentId = String(seat.enrollment_id);
  const quote = await f.rpc('get_quote', { p_quote_id: seat.quote_id }, f.learner);
  expect(quote.customer_price_minor).toBe(tier === 2 ? 57500 : 50000);
  await f.rpc('accept_quote', { p_quote_id: seat.quote_id, p_quote_hash: quote.quote_hash, p_expected_version: quote.version, p_idempotency_key: randomUUID() }, f.learner);
  let proposal = null;
  if (source.mode === valueMode) {
    const created = await f.rpc('create_operation_proposal', { p_kind: 'package_coverage', p_target_id: enrollmentId,
      p_requested_terms: { target_type: 'enrollment', package_purchase_id: source.purchaseId, expected_package_version: source.version,
        credit_quanta: 1000, remaining_service_price_minor: null, expires_at: new Date(Date.now() + 600000).toISOString() },
      p_reason: 'Explicit agreement to the remaining monetary charge', p_expected_version: 1, p_idempotency_key: randomUUID() }, f.learner);
    proposal = String(created.proposal_id);
    const terms = await getPackageProposal(f.learner, proposal);
    await f.rpc('accept_operation_proposal', { p_proposal_id: proposal, p_terms_hash: terms.terms_hash,
      p_expected_version: terms.version, p_idempotency_key: randomUUID() }, f.learner);
  }
  const args = { p_package_id: source.purchaseId, p_enrollment_id: enrollmentId, p_credit_quanta: 1000,
    p_coverage_proposal_id: proposal, p_expected_version: source.version, p_idempotency_key: randomUUID() };
  const result = await f.rpc('reserve_package_credit', args, f.learner);
  expect(result.reserved_credit_quanta).toBe(1000);
  return { occurrenceId, enrollmentId, args, result, reservationId: String(result.reservation_id), tier };
}
type Seat = Awaited<ReturnType<typeof reserve>>;

async function movements(f: Fixture, seat: Seat) {
  return (await f.database.query(`select id,kind,original_movement_id,credit_quanta::int,value_minor::int
    from app_private.entitlement_movements where enrollment_id=$1 order by case when kind='reserve' then 0 else 1 end,kind`, [seat.enrollmentId])).rows;
}

async function report(f: Fixture) {
  const now = (await f.database.query('select clock_timestamp() as instant')).rows[0].instant as Date;
  const summary = await f.rpc('get_finance_summary', { p_from: '2000-01-01', p_to: cairoDate(now), p_as_of: now.toISOString() });
  const period = summary.period as Record<string, number | string>;
  const balances = summary.balances as Record<string, number | string>;
  return { revenue: BigInt(period.earned_revenue_minor), liability: BigInt(balances.package_obligation_minor) };
}

test('GT-1301 full allocation grants 3000 against one settled receipt without recognizing any of the 150000', async () => {
  const f = await paymentFixture();
  try {
    const source = await fund(f);
    expect(await money(f, source)).toEqual({ liability: 150000, revenue: 0 });
    expect((await f.database.query(`select m.kind,m.credit_quanta::int,m.value_minor::int,s.transfer_id
      from app_private.entitlement_movements m join finance_private.package_funding_sources s on s.original_lot_id=m.lot_id
      where m.purchase_id=$1`, [source.purchaseId])).rows).toEqual([{ kind: 'grant', credit_quanta: 3000, value_minor: 150000, transfer_id: source.transferId }]);
  } finally { await f.close(); }
}, 60000);

test('GT-1303 reservation replays return the same ID and an equivalent duplicate cannot debit a second unit', async () => {
  const f = await paymentFixture();
  try {
    const source = await fund(f);
    const seat = await reserve(f, source);
    const before = (await getMyPackage(f.learner, source.purchaseId)).package;
    expect(before.balances).toMatchObject({ available_credit_quanta: 2000, reserved_credit_quanta: 1000 });
    expect(await f.rpc('reserve_package_credit', seat.args, f.learner)).toEqual(seat.result);
    await expect(f.rpc('reserve_package_credit', { ...seat.args, p_expected_version: before.version,
      p_idempotency_key: randomUUID() }, f.learner)).rejects.toThrow('STATE_CONFLICT');
    expect((await getMyPackage(f.learner, source.purchaseId)).package).toEqual(before);
    expect((await f.database.query('select id,state from app_private.package_reservations where enrollment_id=$1',
      [seat.enrollmentId])).rows).toEqual([{ id: seat.reservationId, state: 'reserved' }]);
    expect(await movements(f, seat)).toMatchObject([{ kind: 'reserve', credit_quanta: 1000, value_minor: 50000 }]);
  } finally { await f.close(); }
}, 60000);

test('GT-1304 hold expiry runs twice and survives event redelivery on a restarted worker connection', async () => {
  const f = await paymentFixture();
  try {
    const source = await fund(f);
    const seat = await reserve(f, source);
    await f.database.query("update app_private.enrollments set hold_expires_at=now()-interval '1 second' where id=$1", [seat.enrollmentId]);
    const key = randomUUID();
    const connectionString = loadLocalSupabase().worker_database_url;
    if (!connectionString) throw new Error('LOCAL_WORKER_REQUIRED');
    const run = async (id: string) => {
      const client = new Client({ connectionString });
      await client.connect();
      try { return (await client.query('select app_private.process_occurrence_booking_due($1,$2) result', [seat.occurrenceId, id])).rows[0].result; }
      finally { await client.end(); }
    };
    const first = await run(key);
    expect(first.expired_enrollment_ids).toEqual([seat.enrollmentId]);
    expect((await run(randomUUID())).expired_enrollment_ids).toEqual([]);
    expect(await run(key)).toEqual(first);
    const rows = await movements(f, seat);
    expect(rows).toMatchObject([{ kind: 'reserve' }, { kind: 'release', original_movement_id: rows[0].id, credit_quanta: 1000, value_minor: 50000 }]);
    expect((await getMyPackage(f.learner, source.purchaseId)).package.balances).toMatchObject({
      available_credit_quanta: 3000, reserved_credit_quanta: 0, consumed_credit_quanta: 0, available_value_minor: 150000 });
    expect(await money(f, source, seat.enrollmentId)).toEqual({ liability: 150000, revenue: 0 });
  } finally { await f.close(); }
}, 60000);

async function fee(f: Fixture, seat: Seat) {
  return f.rpc('approve_tutor_fee', { p_occurrence_id: seat.occurrenceId, p_tutor_id: f.tutorId,
    p_fee_minor: seat.tier === 4 ? 72500 : 45000, p_currency: 'EGP', p_duration_minutes: 60,
    p_compensation_policy_version_id: pricing, p_target_tier: seat.tier, p_purpose: 'initial',
    p_reason: 'Exact synthetic group agreement', p_expected_version: 1, p_idempotency_key: randomUUID() });
}

test('GT-1306 fully approved pre-delivery cancellation preserves the reserve and releases all 1000 once', async () => {
  const f = await paymentFixture({ cancellationRefundBasisPoints: 10000 });
  try {
    const source = await fund(f);
    const seat = await reserve(f, source);
    await fee(f, seat);
    const [original] = await movements(f, seat);
    const version = (await f.database.query('select version from app_private.enrollments where id=$1', [seat.enrollmentId])).rows[0].version;
    const proposal = await f.rpc('create_operation_proposal', { p_kind: 'cancellation_remedy', p_target_id: seat.enrollmentId,
      p_requested_terms: { target_type: 'enrollment', remedy: 'package_entitlement_restoration', expires_at: new Date(Date.now() + 600000).toISOString() },
      p_reason: 'Cancel before service, return the full unit', p_expected_version: version, p_idempotency_key: randomUUID() }, f.learner);
    const reviewed = await f.rpc('revise_cancellation_proposal', { p_proposal_id: proposal.proposal_id, p_tutor_compensation_minor: 0,
      p_package_dispositions: [{ enrollment_id: seat.enrollmentId, released_credit_quanta: 1000, extinguished_credit_quanta: 0 }],
      p_reason: 'Restore in full without a cash component', p_expected_version: proposal.version, p_idempotency_key: randomUUID() });
    const id = String(reviewed.proposal_id);
    for (const [client, view] of [[f.learner, 'customer'], [f.tutor, 'tutor']] as const) {
      const terms = await getOperationProposal(client, id, { view });
      await f.rpc('accept_operation_proposal', { p_proposal_id: id, p_terms_hash: terms.terms_hash, p_expected_version: terms.version, p_idempotency_key: randomUUID() }, client);
    }
    const approval = await getOperationProposal(f.admin, id, { view: 'admin' });
    await f.rpc('approve_operation_proposal', { p_proposal_id: id, p_terms_hash: approval.terms_hash, p_decision: 'approved',
      p_reason: 'Reviewed full package return', p_expected_version: approval.version, p_idempotency_key: randomUUID() });
    const args = { p_enrollment_id: seat.enrollmentId, p_remedy_proposal_id: id,
      p_reason: 'Commit reviewed cancellation', p_expected_version: version, p_idempotency_key: randomUUID() };
    const result = await f.rpc('cancel_enrollment', args, f.learner);
    expect(result.state).toBe('cancelled');
    expect(await f.rpc('cancel_enrollment', args, f.learner)).toEqual(result);
    expect(await movements(f, seat)).toMatchObject([original, { kind: 'release', credit_quanta: 1000, value_minor: 50000, original_movement_id: original.id }]);
    expect((await f.database.query(`select p.state,d.released_credit_quanta::int,d.extinguished_credit_quanta::int
      from finance_private.package_cancellation_dispositions d join app_private.operation_proposals p on p.id=d.proposal_id
      where d.reservation_id=$1 and p.id=$2`, [seat.reservationId, id])).rows).toEqual([
      { state: 'committed', released_credit_quanta: 1000, extinguished_credit_quanta: 0 },
    ]);
    expect((await getMyPackage(f.learner, source.purchaseId)).package.balances).toMatchObject({
      available_credit_quanta: 3000, reserved_credit_quanta: 0, consumed_credit_quanta: 0 });
    expect(await money(f, source, seat.enrollmentId)).toEqual({ liability: 150000, revenue: 0 });
  } finally { await f.close(); }
}, 60000);

async function attendance(f: Fixture, source: Funded, seat: Seat, seconds: 1800 | 3600, offset = 2) {
  const roster = [seat.enrollmentId];
  for (let index = 1; index < seat.tier; index++) {
    const held = await f.reserve(seat.occurrenceId, index);
    const quote = await f.rpc('get_quote', { p_quote_id: held.quote_id }, f.students[index]);
    await f.rpc('accept_quote', { p_quote_id: held.quote_id, p_quote_hash: quote.quote_hash,
      p_expected_version: quote.version, p_idempotency_key: randomUUID() }, f.students[index]);
    roster.push(String(held.enrollment_id));
    await settleEnrollment(f, roster[index], index, seat.tier === 2 ? 57500 : 25000, source.account);
  }
  const agreement = await fee(f, seat);
  const confirmed = await f.rpc('confirm_occurrence', { p_occurrence_id: seat.occurrenceId, p_expected_version: 2, p_idempotency_key: randomUUID() });
  expect(confirmed).toMatchObject({ state: 'confirmed', confirmed_enrollment_ids: expect.arrayContaining(roster) });
  // Advance only the disposable synthetic schedule to historical time. No qualification,
  // agreement, approval, attendance or financial history is manufactured by the fixture.
  const start = new Date(Date.now() - offset * 3600 * 1000).toISOString();
  const end = new Date(Date.parse(start) + seconds * 1000).toISOString();
  await f.database.query(`with shifted as (update app_private.occurrences set start_at=$2,
    end_at=$2::timestamptz+interval '1 hour', confirmation_deadline_at=$2::timestamptz-interval '1 day'
    where id=$1 returning id,start_at,end_at) update app_private.tutor_reservations t set start_at=s.start_at,end_at=s.end_at
    from shifted s where t.occurrence_id=s.id`, [seat.occurrenceId, start]);
  const started = await f.rpc('start_occurrence', { p_occurrence_id: seat.occurrenceId, p_actual_start_at: start,
    p_expected_version: confirmed.version, p_idempotency_key: randomUUID() }, f.tutor);
  const recorded = await f.rpc('record_attendance', { p_occurrence_id: seat.occurrenceId, p_actual_start_at: start, p_actual_end_at: end,
    p_entries: roster.map(enrollment_id => ({ enrollment_id, attendance: 'present', attended_seconds: seconds, reason: null })),
    p_expected_version: started.version, p_idempotency_key: randomUUID() }, f.tutor);
  return { roster, recorded, agreement };
}

async function submit(f: Fixture, seat: Seat, recorded: Record<string, unknown>, version: unknown, reviews: string[]) {
  const submitted = await f.rpc('submit_completion', { p_occurrence_id: seat.occurrenceId, p_attendance_version: recorded.attendance_version,
    p_topic_summary: 'Controlled synthetic group lesson', p_delivery_exception_ids: reviews,
    p_expected_version: version, p_idempotency_key: randomUUID() }, f.tutor);
  expect(submitted.state).toBe('completion_pending');
  return { p_occurrence_id: seat.occurrenceId, p_completion_version: 1, p_approved_remedy_ids: reviews,
    p_expected_version: submitted.version, p_idempotency_key: randomUUID() };
}

async function full(f: Fixture, source: Funded, seat: Seat, offset = 2) {
  const { recorded } = await attendance(f, source, seat, 3600, offset);
  return submit(f, seat, recorded, recorded.version, []);
}

test('GT-1305 concurrent authenticated approvals consume one funded unit and recognize 50000 once', async () => {
  const f = await paymentFixture({ isolatedLearners: true });
  try {
    const source = await fund(f);
    const seat = await reserve(f, source);
    const args = await full(f, source, seat);
    const call = { client: f.admin, name: 'approve_completion', args };
    const responses = await raceBookingCalls([call, call]);
    expect(responses.map(r => r.error)).toEqual([null, null]);
    expect(responses[0].data.completion_id).toBeTruthy();
    expect(responses[1].data).toEqual(responses[0].data);
    const rows = await movements(f, seat);
    expect(rows).toMatchObject([{ kind: 'reserve' }, { kind: 'consume', original_movement_id: rows[0].id, credit_quanta: 1000, value_minor: 50000 }]);
    expect((await getMyPackage(f.learner, source.purchaseId)).package.balances).toMatchObject({
      available_credit_quanta: 2000, reserved_credit_quanta: 0, consumed_credit_quanta: 1000, available_value_minor: 100000 });
    expect(await money(f, source, seat.enrollmentId)).toEqual({ liability: 100000, revenue: 50000 });
  } finally { await f.close(); }
}, 90000);

test('GT-1307 a reviewed restoration reverses the original consumption once and retains the funded 2000-unit history', async () => {
  const f = await paymentFixture({ isolatedLearners: true });
  try {
    const source = await fund(f, 2000, 100000);
    const seat = await reserve(f, source);
    await f.rpc('approve_completion', await full(f, source, seat));
    const [held, consumed] = await movements(f, seat);
    expect(consumed).toMatchObject({ kind: 'consume', original_movement_id: held.id, credit_quanta: 1000, value_minor: 50000 });
    expect(await money(f, source, seat.enrollmentId)).toEqual({ liability: 50000, revenue: 50000 });
    // The given is an already approved historical remedy. Use the public restore command, not its movement kernel.
    const remedy = randomUUID();
    await f.database.query(`insert into finance_private.financial_remedy_plans(id,source_type,source_id,consumption_id,
      policy_version_id,approved_by,credit_quanta,value_minor,mode,terms_hash,source_ancestry,command_id)
      values($1,'package_consumption',$2,$2,$3,$4,1000,50000,'restoration',repeat('c',64),$5,$6)`,
    [remedy, consumed.id, source.policyId, f.adminId, { original_transfer_id: source.transferId }, randomUUID()]);
    const args = { p_consumption_id: consumed.id, p_credit_quanta: 1000, p_remedy_id: remedy,
      p_reason: 'Approved correction: affected learner did not receive this service',
      p_expected_version: (await getMyPackage(f.learner, source.purchaseId)).package.version, p_idempotency_key: randomUUID() };
    const restored = await f.rpc('restore_package_credit', args);
    expect(restored).toMatchObject({ restored_credit_quanta: 1000, restored_value_minor: 50000 });
    expect(await f.rpc('restore_package_credit', args)).toEqual(restored);
    const rows = await movements(f, seat);
    expect(rows).toMatchObject([held, consumed, { kind: 'restore', original_movement_id: consumed.id, credit_quanta: 1000, value_minor: 50000 }]);
    expect((await f.database.query(`select t.source_id,l.signed_minor::int from finance_private.ledger_transactions t
      join finance_private.ledger_lines l on l.transaction_id=t.id where t.source_type='package_restoration'
      and l.account_code='tuition_revenue' and l.package_purchase_id=$1`, [source.purchaseId])).rows).toEqual([{ source_id: rows[2].id, signed_minor: 50000 }]);
    expect((await getMyPackage(f.learner, source.purchaseId)).package.balances).toMatchObject({
      available_credit_quanta: 2000, reserved_credit_quanta: 0, consumed_credit_quanta: 0, available_value_minor: 100000 });
    expect(await money(f, source, seat.enrollmentId)).toEqual({ liability: 100000, revenue: 0 });
  } finally { await f.close(); }
}, 90000);

async function noFinalization(f: Fixture, seat: Seat) {
  expect(await movements(f, seat)).toMatchObject([{ kind: 'reserve', credit_quanta: 1000, value_minor: 50000 }]);
  expect((await f.database.query(`select
    (select count(*)::int from finance_private.tutor_earnings where occurrence_id=$1) earnings,
    (select count(*)::int from app_private.delivery_decisions d join app_private.enrollments e on e.id=d.enrollment_id where e.occurrence_id=$1) decisions,
    (select count(*)::int from finance_private.refunds where source_id in (select c.id from finance_private.charges c
      join app_private.enrollments e on e.id=c.enrollment_id where e.occurrence_id=$1)) refunds`, [seat.occurrenceId])).rows[0])
    .toEqual({ earnings: 0, decisions: 0, refunds: 0 });
}

test('GT-1308 GT-1309 half delivery remains financially pending until approved, then releases 500 and adjusts 72500 to 36250', async () => {
  const f = await paymentFixture({ groupTargetSize: 4, isolatedLearners: true });
  try {
    const source = await fund(f);
    const seat = await reserve(f, source, 4);
    const { recorded, roster, agreement } = await attendance(f, source, seat, 1800);
    await expect(submit(f, seat, recorded, recorded.version, [])).rejects.toThrow('POLICY_INCOMPLETE');
    expect((await f.database.query('select state, version from app_private.occurrences where id=$1', [seat.occurrenceId])).rows[0])
      .toEqual({ state: 'in_progress', version: recorded.version });
    await noFinalization(f, seat);
    expect(await money(f, source, seat.enrollmentId)).toEqual({ liability: 150000, revenue: 0 });
    const evidence = await f.evidence({ purpose: 'delivery_exception', parentType: 'occurrence', parentId: seat.occurrenceId });
    const review = await f.rpc('review_delivery_exception', { p_occurrence_id: seat.occurrenceId,
      p_attendance_version: recorded.attendance_version, p_tutor_fee_minor: 36250,
      p_enrollment_outcomes: roster.map((enrollment_id, i) => ({ enrollment_id, retained_charge_minor: i ? 25000 : 0,
        consume_credit_quanta: i ? 0 : 500, remedy_mode: i ? 'monetary_account_credit' : 'package_entitlement_restoration' })),
      p_reason: 'Reviewed 30-minute class against the 60-minute agreement', p_evidence_file_id: evidence,
      p_expected_version: recorded.version, p_idempotency_key: randomUUID() });
    const approval = await submit(f, seat, recorded, review.version, [String(review.delivery_exception_id)]);
    const pending = async () => (await f.database.query(`select o.state, o.version, o.duration_minutes,
      extract(epoch from (a.actual_end_at-a.actual_start_at))::int as seconds,
      c.delivery_exception_ids, ca.completion_id as approved
      from app_private.occurrences o join app_private.completions c on c.occurrence_id=o.id
      join app_private.attendance_snapshots a on a.id=c.attendance_id
      left join app_private.completion_approvals ca on ca.completion_id=c.id
      where o.id=$1`, [seat.occurrenceId])).rows;
    const beforeApproval = await pending();
    expect(beforeApproval).toEqual([{ state: 'completion_pending', version: approval.p_expected_version,
      duration_minutes: 60, seconds: 1800, delivery_exception_ids: [review.delivery_exception_id], approved: null }]);
    // A review has been proposed but not approved. Elapsed time is not approval.
    await expect(f.rpc('approve_completion', { ...approval, p_approved_remedy_ids: [], p_idempotency_key: randomUUID() })).rejects.toThrow('CONSENT_REQUIRED');
    expect((await f.database.query('select state,version from app_private.occurrences where id=$1', [seat.occurrenceId])).rows[0])
      .toEqual({ state: 'completion_pending', version: approval.p_expected_version });
    await noFinalization(f, seat);
    expect(await money(f, source, seat.enrollmentId)).toEqual({ liability: 150000, revenue: 0 });
    expect(await pending()).toEqual(beforeApproval);
    const result = await f.rpc('approve_completion', approval);
    const rows = await movements(f, seat);
    expect(rows).toMatchObject([{ kind: 'reserve' },
      { kind: 'consume', credit_quanta: 500, value_minor: 25000, original_movement_id: rows[0].id },
      { kind: 'release', credit_quanta: 500, value_minor: 25000, original_movement_id: rows[0].id }]);
    expect((await getMyPackage(f.learner, source.purchaseId)).package.balances).toMatchObject({
      consumed_credit_quanta: 500, reserved_credit_quanta: 0, available_credit_quanta: 2500, available_value_minor: 125000 });
    expect(await money(f, source, seat.enrollmentId)).toEqual({ liability: 125000, revenue: 25000 });
    expect((await f.database.query(`select a.id,a.fee_minor::int,e.amount_minor::int,j.delta_minor::int,
      (e.amount_minor+j.delta_minor)::int net from finance_private.tutor_earnings e
      join finance_private.tutor_fee_agreements a on a.id=e.fee_agreement_id
      join finance_private.earning_adjustments j on j.earning_id=e.id where e.id=$1`, [result.base_earning_id])).rows)
      .toEqual([{ id: agreement.fee_agreement_id, fee_minor: 72500, amount_minor: 72500, delta_minor: -36250, net: 36250 }]);
  } finally { await f.close(); }
}, 90000);

test('GT-1313 a zero-carry renewal leaves the original obligation visible without any source posting', async () => {
  const f = await paymentFixture();
  try {
    const source = await fund(f);
    const snapshot = async () => (await f.database.query(`select
      (select array_agg(id order by id) from app_private.entitlement_movements where purchase_id=$1) movements,
      (select array_agg(id order by id) from finance_private.ledger_lines where package_purchase_id=$1) lines`, [source.purchaseId])).rows[0];
    const before = await snapshot();
    const totals = await report(f);
    expect(packageWorkflowLabel(await getMyPackage(f.learner, source.purchaseId))).toBeNull();
    const renewed = await f.rpc('renew_package', { p_package_id: source.purchaseId, p_new_contract_version_id: source.policyId,
      p_transfer_credit_quanta: 0, p_accepted_terms_hash: (await f.contract()).terms_hash, p_conversion_proposal_id: null,
      p_expected_version: source.version, p_idempotency_key: randomUUID() }, f.learner);
    const detail = await getMyPackage(f.learner, source.purchaseId);
    expect(detail.renewal_page.items).toHaveLength(1);
    expect(detail.package.balances).toMatchObject({ available_credit_quanta: 3000, available_value_minor: 150000 });
    expect(await snapshot()).toEqual(before);
    expect(await money(f, source)).toEqual({ liability: 150000, revenue: 0 });
    // Renewal is represented by an edge, not a mutable status. Only the new contract is issued.
    const successor = (await getMyPackage(f.learner, String(renewed.successor_package_id))).package;
    expect(successor).toMatchObject({ purchase_state: 'pending_funding', purchased_granted_credit_quanta: 0, purchase_value_minor: 150000 });
    const linkedTotals = await report(f);
    expect(linkedTotals).toEqual({ revenue: totals.revenue, liability: totals.liability + 150000n });
    // The successor charge already exists. Applying the workflow label is a separate read.
    const successorSnapshot = async () => (await f.database.query(`select
      (select count(*)::int from app_private.entitlement_movements where purchase_id=$1) movements,
      (select array_agg(id order by id) from finance_private.ledger_lines where package_purchase_id=$1) lines`,
    [successor.package_purchase_id])).rows[0];
    const linked = await successorSnapshot();
    expect(linked.movements).toBe(0);
    const refreshed = await getMyPackage(f.learner, source.purchaseId);
    expect(packageWorkflowLabel(refreshed)).toBe('renewed');
    expect(packageWorkflowLabel(await getMyPackage(f.learner, successor.package_purchase_id))).toBeNull();
    expect(refreshed.package.balances).toEqual(detail.package.balances);
    expect(await snapshot()).toEqual(before);
    expect(await successorSnapshot()).toEqual(linked);
    expect(await money(f, source)).toEqual({ liability: 150000, revenue: 0 });
    expect(await report(f)).toEqual(linkedTotals);
  } finally { await f.close(); }
}, 60000);

test('GT-1316 expiry denies a new hold while protecting a confirmed pre-expiry allocation and auditing only available units', async () => {
  const f = await paymentFixture();
  try {
    const lot = await f.historicalBonus({ purchaseId: f.purchaseId, grantPolicyId: await f.grantPolicy(150000),
      expired: true, creditQuanta: 3000, valueMinor: 150000 });
    const seat = await f.hold();
    const reservation = randomUUID(), allocation = randomUUID();
    // Historical admission only: the fixture grant is 91 days old and the confirmed seat
    // reserved its unit two days before the immutable 90-day expiry. No expiry result is seeded.
    const reservedAt = new Date(lot.expiresAt.getTime() - 2 * 86400000);
    await f.database.query('begin');
    try {
      await f.database.query(`update app_private.occurrences set state='confirmed', start_at=$2::timestamptz-interval '1 day',
        end_at=$2::timestamptz-interval '23 hours',confirmation_deadline_at=$2::timestamptz-interval '2 days' where id=$1`,
      [seat.occurrenceId, lot.expiresAt]);
      await f.database.query("update app_private.enrollments set state='confirmed',hold_expires_at=null where id=$1", [seat.enrollmentId]);
      await f.database.query('select app_private.package_lock_purchase($1)', [f.purchaseId]);
      await f.database.query(`insert into app_private.package_reservations(id,purchase_id,learner_id,enrollment_id,quote_id,quote_hash,
        coverage_rule,required_credit_quanta,reserved_credit_quanta,allocated_value_minor,agreed_top_up_minor,expires_at,created_at)
        select $1,$2,$3,$4,id,terms_hash,$5,1000,1000,50000,0,$6,$7 from app_private.quotes where id=$8`,
      [reservation, f.purchaseId, f.learnerId, seat.enrollmentId, named, lot.expiresAt, reservedAt, seat.quoteId]);
      await f.database.query(`insert into app_private.package_reservation_allocations(id,reservation_id,lot_id,credit_quanta,value_minor,created_at)
        values($1,$2,$3,1000,50000,$4)`, [allocation, reservation, lot.lotId, reservedAt]);
      await f.database.query("select app_private.package_append_movement($1,'reserve',$2,$3,$4,$5)", [lot.lotId,
        { available_credit_quanta: -1000, available_value_minor: -50000, reserved_credit_quanta: 1000, reserved_value_minor: 50000 },
        { enrollment_id: seat.enrollmentId, reservation_id: reservation, allocation_id: allocation, credit_quanta: 1000, value_minor: 50000,
          from_bucket: 'available', to_bucket: 'reserved', effective_at: reservedAt.toISOString() },
        { actor_account_id: f.adminId, command_id: randomUUID() }, `historical:${allocation}`]);
      await f.database.query('commit');
    } catch (error) { await f.database.query('rollback'); throw error; }
    const other = await f.hold();
    await expect(f.rpc('reserve_package_credit', { p_package_id: f.purchaseId, p_enrollment_id: other.enrollmentId,
      p_credit_quanta: 1000, p_coverage_proposal_id: null, p_expected_version: 1, p_idempotency_key: randomUUID() }, f.learner))
      .rejects.toThrow('INSUFFICIENT_ENTITLEMENT');
    const due = await f.database.query('select app_private.process_package_due($1,$2) result', [f.purchaseId, randomUUID()]);
    expect(due.rows[0].result.expired_lot_ids).toEqual([lot.lotId]);
    expect((await f.database.query(`select r.id,r.state,e.state as seat,l.balances,l.expires_at from app_private.package_reservations r
      join app_private.enrollments e on e.id=r.enrollment_id join app_private.package_reservation_allocations a on a.reservation_id=r.id
      join app_private.package_lots l on l.id=a.lot_id where r.purchase_id=$1`, [f.purchaseId])).rows).toMatchObject([
      { id: reservation, state: 'reserved', seat: 'confirmed', expires_at: lot.expiresAt, balances: { available_credit_quanta: 0,
        reserved_credit_quanta: 1000, reserved_value_minor: 50000, expired_credit_quanta: 2000, expired_value_minor: 100000 } },
    ]);
    expect((await f.database.query(`select kind,credit_quanta::int,value_minor::int,policy_version_id,customer_reason_code
      from app_private.entitlement_movements where lot_id=$1 and kind not in ('grant','reserve')`, [lot.lotId])).rows).toEqual([
      { kind: 'expire', credit_quanta: 2000, value_minor: 100000, policy_version_id: f.policyId, customer_reason_code: 'original_contract_expiry' },
    ]);
  } finally { await f.close(); }
}, 60000);

test('GT-1318 both funded coverage modes at 50000 and 25000 reconcile deposits, full recognition and shared refund ceilings', async () => {
  const f = await paymentFixture({ isolatedLearners: true });
  try {
    let offset = 2;
    for (const [mode, price, debt, depositGap, earned] of [
      [named, 50000, 0, 0, 50000], [named, 25000, 0, 0, 25000],
      [valueMode, 50000, 7500, 0, 57500], [valueMode, 25000, 32500, 3750, 57500],
    ] as const) {
      const source = await fund(f, 1000, price, mode);
      const seat = await reserve(f, source);
      expect(seat.result).toMatchObject({ carrying_value_minor: price, top_up_minor: debt, reserved_credit_quanta: 1000 });
      const funding = async () => (await f.rpc('get_enrollment', { p_enrollment_id: seat.enrollmentId }, f.learner)).funding;
      expect(await funding()).toMatchObject({ reserved_credit_quanta: 1000, balance_minor: debt, eligible: depositGap === 0,
        additional_required_minor: depositGap, required_for_confirmation_minor: mode === named ? 0 : 28750,
        allocated_package_value_minor: mode === named ? 0 : price, net_charge_minor: mode === named ? 0 : 57500 });
      if (depositGap) {
        await settleEnrollment(f, seat.enrollmentId, 0, depositGap, source.account);
        expect(await funding()).toMatchObject({ eligible: true, allocated_minor: 3750, additional_required_minor: 0, balance_minor: 28750 });
      }
      const approval = await full(f, source, seat, offset);
      offset += 2;
      const before = await report(f);
      const completed = await f.rpc('approve_completion', approval);
      expect(await f.rpc('approve_completion', approval)).toEqual(completed);
      const after = await report(f);
      // The other group member is a fully paid standalone seat, not part of the package.
      expect(after.revenue - before.revenue).toBe(BigInt(earned + 57500));
      expect(before.liability - after.liability).toBe(BigInt(price));
      const rows = await movements(f, seat);
      expect(rows).toMatchObject([{ kind: 'reserve' }, { kind: 'consume', credit_quanta: 1000, value_minor: price, original_movement_id: rows[0].id }]);
      const lines = (await f.database.query(`select t.source_type,-sum(l.signed_minor)::int amount from finance_private.ledger_lines l
        join finance_private.ledger_transactions t on t.id=l.transaction_id where (l.enrollment_id=$1 or l.package_purchase_id=$2)
        and l.account_code='tuition_revenue' group by t.source_type order by t.source_type`, [seat.enrollmentId, source.purchaseId])).rows;
      expect(lines).toEqual([...(debt ? [{ source_type: 'approved_delivery', amount: debt }] : []), { source_type: 'package_consumption', amount: price }]);
      expect(await funding()).toMatchObject({ balance_minor: debt - depositGap });
      // Exercise the shared quantity/value limit inside a rollback, without issuing any benefit.
      await f.database.query('begin');
      try {
        const claim = (amount: number, branch: string) => f.database.query(
          'select app_private.package_reserve_remedy_kernel($1,$2,1000,$3,$4,$5)',
          [rows[1].id, randomUUID(), amount, branch, { command_id: randomUUID(), actor_account_id: f.adminId }]);
        await f.database.query('savepoint excess');
        await expect(claim(price + 1, 'cash')).rejects.toThrow('REMEDY_RESERVED');
        await f.database.query('rollback to savepoint excess');
        await claim(price, 'cash');
        expect((await f.database.query(`select s.eligible_value_minor::int,r.value_minor::int,r.credit_quanta::int,r.mode
          from finance_private.remedy_sources s join app_private.remedy_reservations r on r.source_id=s.id
          where s.consumption_id=$1`, [rows[1].id])).rows).toEqual([
          { eligible_value_minor: price, value_minor: price, credit_quanta: 1000, mode: 'cash' },
        ]);
        await expect(claim(price, 'restoration')).rejects.toThrow('REMEDY_RESERVED');
      } finally { await f.database.query('rollback'); }
    }
  } finally { await f.close(); }
}, 180000);
