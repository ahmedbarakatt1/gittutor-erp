import { randomUUID } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { invokeAnalyticsCommand } from '../../src/modules/analytics/queries';
import { getOccurrenceDelivery } from '../../src/modules/teaching/queries';
import { getTutorStatement, listPayouts } from '../../src/modules/tutor_pay/payroll';
import { claimWorkerJobs } from '../../src/worker/claims';
import { executeLeasedJob, ProviderOutcomeUnknown, type JobHandler } from '../../src/worker/execute';
import { raceBookingCalls } from '../helpers/booking';
import { calendarFixture } from '../helpers/calendar';
import { completionFixture } from '../helpers/completion';
import { groupCompletionFixture } from '../helpers/group-completion';
import { approvePayrollEarning, payrollTools } from '../helpers/payroll';

vi.mock('server-only', () => ({}));

type Group = Awaited<ReturnType<typeof groupCompletionFixture>>;

async function recordGroup(f: Group, unmarked = false) {
  const start = await f.rpc('start_occurrence', {
    p_occurrence_id: f.occurrenceId, p_actual_start_at: f.actualStart,
    p_expected_version: 2, p_idempotency_key: randomUUID(),
  }, f.tutor);
  const entries = f.seats.map((enrollment_id, index) => ({
    enrollment_id, reason: null,
    attendance: unmarked && index === 2 ? 'unmarked' : 'present',
    attended_seconds: unmarked && index === 2 ? 0 : 3600,
  }));
  const attendance = await f.rpc('record_attendance', {
    p_occurrence_id: f.occurrenceId, p_actual_start_at: f.actualStart, p_actual_end_at: f.actualEnd,
    p_entries: entries, p_expected_version: start.version, p_idempotency_key: randomUUID(),
  }, f.tutor);
  return {
    p_occurrence_id: f.occurrenceId, p_attendance_version: attendance.attendance_version,
    p_topic_summary: 'Synthetic group exercise on derivatives', p_delivery_exception_ids: [],
    p_expected_version: attendance.version, p_idempotency_key: randomUUID(),
  };
}

async function submitGroup(f: Group) {
  const submitted = await f.rpc('submit_completion', await recordGroup(f), f.tutor);
  return {
    p_occurrence_id: f.occurrenceId, p_completion_version: 1, p_approved_remedy_ids: [],
    p_expected_version: submitted.version, p_idempotency_key: randomUUID(),
  };
}

test('GT-604 two concurrent deliveries of the same group approval commit one 62500 payable', async () => {
  const f = await groupCompletionFixture({ isolatedLearners: true });
  try {
    const args = await submitGroup(f);
    const call = { client: f.admin, name: 'approve_completion', args };
    const results = await raceBookingCalls([call, call]);
    expect(results.map(row => row.error)).toEqual([null, null]);
    expect(results[1].data).toEqual(results[0].data);
    const report = await getOccurrenceDelivery(f.admin, f.occurrenceId, 'admin');
    expect(report.state).toBe('completed');
    expect(report.roster.map(row => row.attendance)).toEqual(['present', 'present', 'present']);
    const postings = await f.database.query(`
      select e.id, e.fee_agreement_id, e.amount_minor::int, l.signed_minor::int
      from finance_private.tutor_earnings e
      join finance_private.ledger_lines l on l.transaction_id=e.ledger_transaction_id
      where e.occurrence_id=$1 and l.account_code='tutor_payable'`, [f.occurrenceId]);
    expect(postings.rows).toEqual([{
      id: results[0].data.base_earning_id, fee_agreement_id: f.feeId, amount_minor: 62500, signed_minor: -62500,
    }]);
    expect(await getTutorStatement(f.tutor)).toMatchObject({ earned_minor: 62500, owed_minor: 62500 });
  } finally { await f.close(); }
}, 90000);

test('GT-801 one unmarked learner blocks submission of a three-person completion', async () => {
  const f = await groupCompletionFixture({ isolatedLearners: true });
  try {
    const args = await recordGroup(f, true);
    expect((await f.tutor.rpc('submit_completion', args)).error?.message).toBe('POLICY_INCOMPLETE');
    const report = await getOccurrenceDelivery(f.tutor, f.occurrenceId);
    expect(report.required_actions).toContain('ROSTER_OUTCOME_REQUIRED');
    expect(report.roster).toHaveLength(3);
    expect(report.roster.filter(row => row.attendance === 'unmarked')).toMatchObject([{ enrollment_id: f.seats[2] }]);
    expect(report).toMatchObject({ state: 'in_progress', can_submit: false, completion: null, earning: null });
    const stored = await f.database.query(`select
      (select count(*)::int from app_private.completions where occurrence_id=$1) as completions,
      (select count(*)::int from finance_private.tutor_earnings where occurrence_id=$1) as earnings`, [f.occurrenceId]);
    expect(stored.rows[0]).toEqual({ completions: 0, earnings: 0 });
  } finally { await f.close(); }
}, 90000);

test('GT-802 a reviewed attendance reason preserves the signed roster and identifies the amendment by completion and version', async () => {
  const f = await completionFixture({ isolatedLearners: true });
  try {
    await approvePayrollEarning(f);
    const original = await getOccurrenceDelivery(f.admin, f.occurrenceId, 'admin');
    const completion = original.completion!;
    expect(completion).toMatchObject({ state: 'approved', version: 2 });
    const entry = { enrollment_id: f.enrollmentId, attendance: 'present', attended_seconds: 3600, reason: null };
    expect(original.roster).toMatchObject([entry]);
    // The factual amendment changes the attendance evidence, not qualification or money.
    const correction = { ...entry, reason: 'Verified attendance via the alternate classroom register' };
    const evidence = await f.evidence({ purpose: 'completion_amendment', parentType: 'completion', parentId: completion.completion_id });
    const args = {
      p_completion_id: completion.completion_id, p_corrected_facts: { attendance_corrections: [correction] },
      p_evidence_file_id: evidence, p_reason: 'Resolve disputed attendance source',
      p_expected_version: completion.version, p_idempotency_key: randomUUID(),
    };
    expect((await f.tutor.rpc('amend_completion', args)).error?.message).toBe('FORBIDDEN');
    const changed = await f.rpc('amend_completion', args);
    expect(await f.rpc('amend_completion', args)).toEqual(changed);
    const report = await getOccurrenceDelivery(f.admin, f.occurrenceId, 'admin');
    expect(report.roster).toMatchObject([correction]);
    expect(report.earning).toEqual(original.earning);
    expect(changed.adjustment_ids).toEqual([]);
    expect(await getTutorStatement(f.tutor)).toMatchObject({ earned_minor: 25000, owed_minor: 25000 });
    expect(report.completion).toMatchObject({ completion_id: completion.completion_id, version: 3 });
    const history = await f.database.query(`
      select a.entries, m.id, m.actor_account_id, m.reason, m.evidence_file_id,
        m.old_facts->'attendance_corrections' as prior, m.new_facts->'attendance_corrections' as corrected
      from app_private.completions c join app_private.attendance_snapshots a on a.id=c.attendance_id
      join app_private.completion_amendments m on m.completion_id=c.id
      where c.id=$1 and m.version=$2`, [report.completion!.completion_id, report.completion!.version]);
    expect(history.rows).toEqual([{
      entries: [entry], id: changed.amendment_id, actor_account_id: f.adminId, reason: args.p_reason,
      evidence_file_id: evidence, prior: [entry], corrected: [correction],
    }]);
  } finally { await f.close(); }
}, 60000);

test('GT-1214 replay posts a single linked 2500 correction without changing charges or cash', async () => {
  const f = await groupCompletionFixture({ isolatedLearners: true });
  try {
    const approved = await f.rpc('approve_completion', await submitGroup(f));
    const balances = async () => (await f.database.query(`
      select id, finance_private.finance_charge_balance(id) as balance
      from finance_private.charges where enrollment_id=any($1::uuid[]) order by id`, [f.seats])).rows;
    const cash = async () => (await f.database.query(`
      select id, signed_minor from finance_private.ledger_lines
      where account_code='channel_cash' and receiving_account_id=$1 order by id`, [f.account.id])).rows;
    const original = await balances(), receipts = await cash();
    expect(original).toHaveLength(3);
    expect(receipts.length).toBeGreaterThan(0);
    const evidence = await f.evidence({ purpose: 'earning_adjustment', parentType: 'tutor_earning', parentId: approved.base_earning_id as string });
    const args = {
      p_earning_id: approved.base_earning_id, p_delta_minor: 2500, p_effective_at: new Date().toISOString(),
      p_evidence_file_id: evidence, p_reason: 'Synthetic approved fee correction',
      p_expected_version: 1, p_idempotency_key: randomUUID(),
    };
    const result = await f.rpc('adjust_tutor_earning', args);
    expect(await f.rpc('adjust_tutor_earning', args)).toEqual(result);
    const rows = await f.database.query(`
      select e.amount_minor::int, e.fee_agreement_id, a.id, a.delta_minor::int, a.reason, a.actor_account_id, a.evidence_file_id
      from finance_private.tutor_earnings e join finance_private.earning_adjustments a on a.earning_id=e.id
      where e.id=$1`, [approved.base_earning_id]);
    expect(rows.rows).toEqual([{
      amount_minor: 62500, fee_agreement_id: f.feeId, id: result.adjustment_id, delta_minor: 2500,
      reason: args.p_reason, actor_account_id: f.adminId, evidence_file_id: evidence,
    }]);
    const lines = await f.database.query(`
      select l.account_code, l.signed_minor::int from finance_private.ledger_lines l
      join finance_private.ledger_transactions t on t.id=l.transaction_id where t.command_id=$1 order by l.account_code`, [result.command_id]);
    expect(lines.rows).toEqual([
      { account_code: 'tutor_expense', signed_minor: 2500 }, { account_code: 'tutor_payable', signed_minor: -2500 },
    ]);
    expect(await getTutorStatement(f.tutor)).toMatchObject({ earned_minor: 65000, owed_minor: 65000, settled_minor: 0 });
    expect(await balances()).toEqual(original);
    expect(await cash()).toEqual(receipts);
  } finally { await f.close(); }
}, 90000);

test('GT-1502 a future booking cannot finalize presence, publish completion or qualify a new learner', async () => {
  const f = await calendarFixture({ isolatedLearners: true });
  try {
    await invokeAnalyticsCommand(f.admin, 'record_learner_history', {
      p_learner_id: f.learnerId, p_history_complete: true, p_reason: 'Synthetic learner with no prior attendance',
      p_evidence_file_id: await f.evidence({ purpose: 'analytics_evidence', parentType: 'analytics', parentId: null }),
      p_expected_version: 1, p_idempotency_key: randomUUID(),
    });
    const session = await getOccurrenceDelivery(f.tutor, f.occurrenceId);
    expect(Date.parse(session.start_at)).toBeGreaterThan(Date.now());
    expect(session).toMatchObject({ completion: null, earning: null, roster: [{ attendance: 'unmarked' }] });
    expect((await f.database.query('select 1 from app_private.analytics_attendance(now()) where learner_id=$1', [f.learnerId])).rows).toEqual([]);
    const target = { p_occurrence_id: f.occurrenceId, p_expected_version: session.version };
    expect((await f.tutor.rpc('record_attendance', {
      ...target, p_actual_start_at: session.start_at, p_actual_end_at: session.end_at,
      p_entries: [{ enrollment_id: f.enrollmentId, attendance: 'present', attended_seconds: 3600, reason: null }],
      p_idempotency_key: randomUUID(),
    })).error?.message).toBe('INVALID_TIME');
    expect((await f.tutor.rpc('submit_completion', {
      ...target, p_attendance_version: 1, p_topic_summary: 'Premature completion',
      p_delivery_exception_ids: [], p_idempotency_key: randomUUID(),
    })).error?.message).toBe('STATE_CONFLICT');
    expect((await f.admin.rpc('approve_completion', {
      ...target, p_completion_version: 1, p_approved_remedy_ids: [], p_idempotency_key: randomUUID(),
    })).error?.message).toBe('STATE_CONFLICT');
    expect(await getOccurrenceDelivery(f.tutor, f.occurrenceId)).toMatchObject({
      state: 'confirmed', completion: null, earning: null, attendance_version: 0,
      roster: [{ enrollment_id: f.enrollmentId, attendance: 'unmarked', attended_seconds: 0 }],
    });
    const effects = await f.database.query(`select
      (select count(*)::int from app_private.attendance_snapshots where occurrence_id=$1) as snapshots,
      (select count(*)::int from app_private.domain_events where aggregate_id=$1 and event_type='completion_approved') as approvals,
      (select count(*)::int from finance_private.tutor_earnings where occurrence_id=$1) as earnings,
      (select count(*)::int from app_private.analytics_attendance(now()) where learner_id=$2) as attended`, [f.occurrenceId, f.learnerId]);
    expect(effects.rows[0]).toEqual({ snapshots: 0, approvals: 0, earnings: 0, attended: 0 });
    const history = await f.database.query(`select history_complete from app_private.learner_history_reviews
      where learner_id=$1 order by version desc limit 1`, [f.learnerId]);
    expect(history.rows).toEqual([{ history_complete: true }]);
    // Cohort rows exist only for linked inquiries. No row, or a row that is not newly taught, is zero qualification.
    const cohort = await f.database.query(`select row_data from app_private.analytics_cohort_rows(
      (now() at time zone 'Africa/Cairo')::date-1, (now() at time zone 'Africa/Cairo')::date,
      now(), 30, null, null, null, null) as cohort(row_data) where row_data->>'learner_id'=$1`, [f.learnerId]);
    expect(cohort.rows.filter(row => row.row_data.newly_taught === true || row.row_data.attended === true || row.row_data.first_attendance_at !== null)).toEqual([]);
  } finally { await f.close(); }
}, 60000);

test('GT-608 GT-1503 lost payout acknowledgement blocks redispatch and two settled results post 62500 once', async () => {
  const f = await groupCompletionFixture({ isolatedLearners: true });
  const tools = await payrollTools(f);
  try {
    const approved = await f.rpc('approve_completion', await submitGroup(f));
    const destination = await tools.destination();
    const authorize = {
      p_tutor_id: f.tutorId, p_destination_version_id: destination.versionId,
      p_allocations: [{ earning_id: approved.base_earning_id, amount_minor: 62500 }], p_idempotency_key: randomUUID(),
    };
    const pending = await f.rpc('authorize_payout', authorize);
    const attempt = pending.payout_attempt_id as string;
    const proof = await tools.evidence('reconcile_payout', attempt);
    const reference = `synthetic-payout-${attempt}`;
    // Payouts are manual. Attach a test-only recording bank to the real authorization
    // event; exercise the actual leased worker's dispatch/reconciliation fence.
    const purpose = `synthetic.payout.${attempt}`;
    const job = await f.database.query(`select app_private.enqueue_event(id,event_type,aggregate_id,payload,$2) as id
      from app_private.domain_events where aggregate_id=$1 and event_type='payout_authorized'`, [attempt, purpose]);
    expect(job.rows).toHaveLength(1);
    const sends: { attempt: string; reference: string; amount: number }[] = [], lookups: string[] = [];
    const bank: JobHandler = {
      execute: async request => {
        const instruction = (await listPayouts(f.tutor)).items.find(row => row.payout_attempt_id === request.aggregate_id);
        if (!instruction) throw new Error('Missing authorized payout');
        sends.push({ attempt: instruction.payout_attempt_id, reference, amount: instruction.amount_minor });
        // Acceptance happened, but the worker loses the lease before receiving the response.
        await f.database.query("update app_private.outbox_jobs set lease_expires_at=now()-interval '1 second' where id=$1", [request.id]);
        throw new ProviderOutcomeUnknown('Synthetic bank timed out after accepting the transfer');
      },
      reconcile: async request => {
        lookups.push(request.aggregate_id);
        return { outcome: 'unknown' };
      },
    };
    const [first] = await claimWorkerJobs(tools.worker, purpose, 'fake');
    expect(first).toMatchObject({ id: job.rows[0].id, aggregate_id: attempt, requires_reconciliation: false });
    expect(await executeLeasedJob(tools.worker, first, bank)).toBe('lease_lost');
    const uncertain = await f.rpc('reconcile_payout', {
      p_payout_attempt_id: attempt, p_outcome: 'unknown', p_receiving_account_id: null,
      p_external_reference: reference, p_evidence_file_id: proof, p_settled_at: null,
      p_expected_version: pending.version, p_idempotency_key: randomUUID(),
    });
    expect(uncertain).toMatchObject({ state: 'unknown', owed_minor: 62500, available_minor: 0 });
    expect(await f.rpc('authorize_payout', authorize)).toEqual(pending);
    expect((await f.admin.rpc('authorize_payout', { ...authorize, p_idempotency_key: randomUUID() })).error?.message).toBe('INSUFFICIENT_PAYABLE');
    expect((await f.admin.rpc('retry_payout', {
      p_payout_attempt_id: attempt, p_destination_version_id: destination.versionId,
      p_expected_version: uncertain.version, p_idempotency_key: randomUUID(),
    })).error?.message).toBe('STATE_CONFLICT');
    const [retry] = await claimWorkerJobs(tools.worker, purpose, 'fake');
    expect(retry).toMatchObject({ id: first.id, requires_reconciliation: true });
    expect(await executeLeasedJob(tools.worker, retry, bank)).toBe('reconciliation');
    expect(await claimWorkerJobs(tools.worker, purpose, 'fake')).toEqual([]);
    expect(sends).toEqual([{ attempt, reference, amount: 62500 }]);
    expect(lookups).toEqual([attempt]);
    expect((await listPayouts(f.admin, { tutor_id: f.tutorId })).items).toMatchObject([{
      payout_attempt_id: attempt, state: 'unknown', can_retry: false, amount_minor: 62500,
    }]);
    expect(await getTutorStatement(f.tutor)).toMatchObject({
      earned_minor: 62500, settled_minor: 0, reserved_minor: 62500, owed_minor: 62500, available_minor: 0,
    });
    const postings = async () => (await f.database.query(`
      select l.account_code, l.signed_minor::int, l.receiving_account_id
      from finance_private.ledger_transactions t join finance_private.ledger_lines l on l.transaction_id=t.id
      where t.source_id=$1 order by l.account_code`, [attempt])).rows;
    expect(await postings()).toEqual([]);
    const [bankReceipt] = sends;
    const confirmed = {
      p_payout_attempt_id: bankReceipt.attempt, p_outcome: 'settled', p_receiving_account_id: f.account.id,
      p_external_reference: bankReceipt.reference, p_evidence_file_id: await tools.evidence('reconcile_payout', attempt),
      p_settled_at: new Date().toISOString(), p_expected_version: uncertain.version, p_idempotency_key: randomUUID(),
    };
    const settled = await f.rpc('reconcile_payout', confirmed);
    expect(settled).toMatchObject({ state: 'settled', owed_minor: 0 });
    expect(await f.rpc('reconcile_payout', confirmed)).toEqual(settled);
    expect((await f.admin.rpc('reconcile_payout', {
      ...confirmed, p_expected_version: settled.version, p_idempotency_key: randomUUID(),
    })).error?.message).toBe('STATE_CONFLICT');
    expect(await postings()).toEqual([
      { account_code: 'channel_cash', signed_minor: -62500, receiving_account_id: f.account.id },
      { account_code: 'tutor_payable', signed_minor: 62500, receiving_account_id: null },
    ]);
    expect((await listPayouts(f.tutor)).items).toMatchObject([{
      payout_attempt_id: attempt, external_reference: reference, state: 'settled', allocations: authorize.p_allocations,
    }]);
    expect(await getTutorStatement(f.tutor)).toMatchObject({
      earned_minor: 62500, settled_minor: 62500, owed_minor: 0, reserved_minor: 0, available_minor: 0,
    });
    const outcomes = await f.database.query(`select outcome, external_reference, ledger_transaction_id is not null as posted
      from finance_private.payout_outcomes where payout_attempt_id=$1 order by recorded_at, outcome desc`, [attempt]);
    expect(outcomes.rows).toEqual([
      { outcome: 'unknown', external_reference: reference, posted: false },
      { outcome: 'settled', external_reference: reference, posted: true },
    ]);
    const wages = await f.database.query(`select e.id, l.signed_minor::int from finance_private.tutor_earnings e
      join finance_private.ledger_lines l on e.ledger_transaction_id=l.transaction_id
      where e.tutor_id=$1 and l.account_code='tutor_expense'`, [f.tutorId]);
    expect(wages.rows).toEqual([{ id: approved.base_earning_id, signed_minor: 62500 }]);
  } finally { await tools.close(); await f.close(); }
}, 90000);
