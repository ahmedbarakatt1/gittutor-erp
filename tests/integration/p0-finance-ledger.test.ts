import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { expect, test, vi } from 'vitest';
import { POST } from '../../src/app/api/v1/[...path]/route';
import { financeSummarySchema } from '../../src/modules/analytics/finance';
import { getTutorStatement, listPayoutDestinations, listPayouts } from '../../src/modules/tutor_pay/payroll';
import { catalogFixtureIds } from '../../tools/catalog-seed';
import { completionFixture } from '../helpers/completion';
import { paymentFixture } from '../helpers/payments';
import { approvePayrollEarning, payrollTools } from '../helpers/payroll';
import { loadLocalSupabase } from '../helpers/supabase';

vi.mock('server-only', () => ({}));

type Fixture = Awaited<ReturnType<typeof paymentFixture>>;
type SessionClient = { auth: { getSession(): Promise<{ data: { session: object | null } }> } };

// Cookie-bound call of the sanitized payroll route. No dev server.
async function postPayroll(client: SessionClient | null, path: string, fields: Record<string, unknown>) {
  const config = loadLocalSupabase();
  const origin = 'http://localhost:3000';
  vi.stubEnv('APP_BASE_URL', origin);
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', config.url);
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY', config.publishable_key);
  const request = new NextRequest(`${origin}/api/v1/${path}`, {
    method: 'POST', headers: { origin, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() }, body: JSON.stringify(fields),
  });
  if (client) {
    const session = (await client.auth.getSession()).data.session;
    if (!session) throw new Error('REAL_AUTH_SESSION_REQUIRED');
    request.cookies.set(`sb-${new URL(config.url).hostname.split('.')[0]}-auth-token`, `base64-${Buffer.from(JSON.stringify(session)).toString('base64url')}`);
  }
  const response = await POST(request, { params: Promise.resolve({ path: path.split('/') }) });
  const body = await response.json() as { code?: string; data?: { payout_attempt_id?: string; state?: string; reserved_minor?: number } };
  return { status: response.status, code: body.code ?? null, data: body.data ?? null };
}

// Run application RPCs under a genuine local session inside the rollback-only fixture.
async function asAdmin(f: Fixture) {
  const { data, error } = await f.admin.auth.getClaims();
  if (error || !data || data.claims.sub !== f.adminId) throw new Error('VERIFIED_TEST_ADMIN_REQUIRED');
  await f.database.query("select set_config('request.jwt.claims',$1,true)", [JSON.stringify(data.claims)]);
  await f.database.query('set local role authenticated');
}

test('GT-607 only a reviewer-verified wallet version can reserve the tutor payout', async () => {
  const f = await completionFixture({ isolatedLearners: true });
  const tools = await payrollTools(f);
  try {
    const earning = await approvePayrollEarning(f);
    await f.rpc('set_tutor_payout_methods', {
      p_tutor_id: f.tutorId, p_channels: ['vodafone_cash'], p_expected_version: 1, p_idempotency_key: randomUUID(),
    });
    const submitted = await tools.transport(f.tutor).submit(await tools.actor(f.tutor), {
      p_channel: 'vodafone_cash', p_identifier: '+2010' + '0'.repeat(8),
      p_payee_name: 'Synthetic tutor wallet', p_idempotency_key: randomUUID(),
    });
    const [wallet] = (await listPayoutDestinations(f.tutor)).items;
    expect(submitted.data).toMatchObject({ destination_id: wallet.destination_id, verification_status: 'unverified' });
    expect(wallet).toMatchObject({ channel: 'vodafone_cash', verified_version_id: null, verification_status: 'unverified' });
    const approval = {
      p_destination_id: wallet.destination_id, p_decision: 'verified', p_expected_version: wallet.version,
      p_evidence_file_id: await tools.evidence('verify_payout_destination', wallet.destination_id),
      p_reason: 'Synthetic ownership reviewed against wallet evidence', p_idempotency_key: randomUUID(),
    };
    for (const client of [f.tutor, f.reviewer, f.learner]) {
      const denied = await client.rpc('verify_payout_destination', { ...approval, p_validation_artifact_id: randomUUID() });
      expect(denied.error?.message).toBe('FORBIDDEN');
    }
    const authorize = {
      p_tutor_id: f.tutorId, p_destination_version_id: wallet.destination_id,
      p_allocations: [{ earning_id: earning, amount_minor: 25000 }], p_idempotency_key: randomUUID(),
    };
    expect((await f.admin.rpc('authorize_payout', authorize)).error?.message).toBe('DESTINATION_UNVERIFIED');
    const payoutBody = {
      tutor_id: f.tutorId, destination_version_id: wallet.destination_id,
      allocations: [{ earning_id: earning, amount_minor: 25000 }],
    };
    expect(await postPayroll(null, 'payouts', payoutBody)).toMatchObject({ status: 401, code: 'AUTH_REQUIRED' });
    for (const client of [f.tutor, f.reviewer, f.learner]) {
      expect(await postPayroll(client, 'payouts', payoutBody)).toMatchObject({ status: 403, code: 'FORBIDDEN' });
    }
    expect(await postPayroll(f.admin, 'payouts', { ...payoutBody, note: 'not a payout field' })).toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
    expect(await postPayroll(f.admin, 'payouts', payoutBody)).toMatchObject({ status: 409, code: 'DESTINATION_UNVERIFIED' });
    expect((await listPayouts(f.tutor)).items).toEqual([]);
    expect(await getTutorStatement(f.tutor)).toMatchObject({ reserved_minor: 0, available_minor: 25000 });
    const verified = await tools.transport(f.admin).verify(await tools.actor(f.admin), approval);
    const [current] = (await listPayoutDestinations(f.tutor)).items;
    expect(current).toMatchObject({ destination_id: wallet.destination_id, verification_status: 'verified' });
    expect(current.verified_version_id).toBeTruthy();
    expect(verified.data).toMatchObject({ destination_version_id: current.verified_version_id });
    const allowed = await postPayroll(f.admin, 'payouts', {
      ...payoutBody, destination_version_id: current.verified_version_id,
    });
    expect(allowed).toMatchObject({ status: 201, data: { state: 'pending', reserved_minor: 25000 } });
    expect((await listPayouts(f.tutor)).items).toMatchObject([{
      payout_attempt_id: allowed.data?.payout_attempt_id, channel: 'vodafone_cash',
      destination_id: wallet.destination_id, destination_version_id: current.verified_version_id,
    }]);
  } finally { vi.unstubAllEnvs(); await tools.close(); await f.close(); }
}, 60000);

test('GT-1501 cancellation leaves the settled 45000 advance in the gross advance queue with no fee or second payment', async () => {
  const f = await paymentFixture({ isolatedLearners: true });
  const tools = await payrollTools(f);
  try {
    const account = await f.receiving(), destination = await tools.destination();
    const meeting = await f.occurrence('group');
    const fee = await f.rpc('approve_tutor_fee', {
      p_occurrence_id: meeting.occurrence_id, p_tutor_id: f.tutorId, p_fee_minor: 45000,
      p_currency: 'EGP', p_duration_minutes: 60, p_compensation_policy_version_id: catalogFixtureIds.group_pricing,
      p_target_tier: 2, p_purpose: 'initial', p_reason: 'Synthetic planned fee, not a cancellation award',
      p_expected_version: meeting.version, p_idempotency_key: randomUUID(),
    });
    const db = f.database, attempt = randomUUID();
    await db.query('begin');
    try {
      // A historical advance predates any earning. Do not invent an allocation or
      // use the normal authorization path (it correctly requires an earned fee).
      await db.query(`insert into finance_private.payout_attempts
        (id,tutor_id,destination_version_id,amount_minor,authorized_by,command_id)
        values($1,$2,$3,45000,$4,$5)`, [attempt, f.tutorId, destination.versionId, f.adminId, randomUUID()]);
      const evidence = await f.evidence({ purpose: 'payout_reconciliation', parentType: 'payout_attempt', parentId: attempt });
      const reference = `synthetic-advance-${meeting.occurrence_id}`;
      await asAdmin(f);
      const paid = await db.query(`select api.reconcile_payout($1,'settled',$2,$3,$4,now(),1,$5) as result`,
        [attempt, account.id, reference, evidence, randomUUID()]);
      expect(paid.rows[0].result.state).toBe('settled');
      const key = randomUUID();
      const cancel = () => db.query(`select api.cancel_occurrence($1,'No cancellation award agreed',null,$2,$3) as result`,
        [meeting.occurrence_id, fee.version, key]);
      const cancelled = await cancel();
      expect(cancelled.rows[0].result.state).toBe('cancelled');
      expect((await cancel()).rows).toEqual(cancelled.rows);
      const queue = await db.query(`select api.list_tutor_obligations('2000-01-01',
        (now() at time zone 'Africa/Cairo')::date,now(),$1,'advance') as report`, [f.tutorId]);
      expect(queue.rows[0].report.items).toMatchObject([{
        tutor_id: f.tutorId, advance_minor: 45000, net_payable_minor: -45000, payable_minor: 0,
      }]);
      const sources = await db.query(`select api.list_tutor_obligation_entries('2000-01-01',
        (now() at time zone 'Africa/Cairo')::date,now(),$1) as report`, [f.tutorId]);
      expect(sources.rows[0].report.items).toMatchObject([{
        source_id: attempt, source_type: 'payout_settled', account_code: 'tutor_payable', signed_minor: 45000,
      }]);
      const statement = await db.query('select api.get_tutor_statement($1) as report', [f.tutorId]);
      expect(statement.rows[0].report).toMatchObject({ earned_minor: 0, owed_minor: 0, available_minor: 0 });
      await db.query('reset role');
      const cash = await db.query(`select l.signed_minor::int, o.external_reference, p.id
        from finance_private.ledger_lines l join finance_private.payout_outcomes o on o.ledger_transaction_id=l.transaction_id
        join finance_private.payout_attempts p on p.id=o.payout_attempt_id where l.receiving_account_id=$1
        and l.account_code='channel_cash' and o.outcome='settled'`, [account.id]);
      expect(cash.rows).toEqual([{ signed_minor: -45000, external_reference: reference, id: attempt }]);
      expect((await db.query('select id from finance_private.payout_attempts where tutor_id=$1', [f.tutorId])).rows).toEqual([{ id: attempt }]);
      expect((await db.query('select id from finance_private.tutor_earnings where occurrence_id=$1', [meeting.occurrence_id])).rows).toEqual([]);
    } finally { await db.query('rollback'); }
  } finally { await tools.close(); await f.close(); }
}, 60000);

test('GT-1504 primary entries reconcile 155000 receipts and 25000 disbursements to cash, obligations and earned result', async () => {
  const f = await paymentFixture({ isolatedLearners: true });
  const db = f.database;
  try {
    const account = await f.receiving();
    await db.query('begin');
    try {
      // SCN-LEDGER begins with the primary entries already posted. Isolate a
      // historical Cairo day and give unrelated entries the same opaque label.
      const day = '2001-03-14';
      const summary = async () => financeSummarySchema.parse((await db.query(
        'select api.get_finance_summary($1,$1,now()) as report', [day])).rows[0].report);
      await asAdmin(f);
      const opening = await summary();
      expect(opening.source_entry_count).toBe(0);
      expect(Object.values(opening.balances).every(amount => BigInt(amount) === BigInt(0))).toBe(true);
      await db.query('reset role');
      const journals: [string, string, number][] = [
        ['receivable', 'deferred_package_obligation', 100000],
        ['channel_cash', 'unapplied_customer_funds', 100000],
        ['unapplied_customer_funds', 'receivable', 100000],
        ['deferred_package_obligation', 'tuition_revenue', 50000],
        ['receivable', 'deferred_tuition', 50000],
        ['channel_cash', 'unapplied_customer_funds', 55000],
        ['unapplied_customer_funds', 'receivable', 50000],
        ['deferred_tuition', 'tuition_revenue', 50000],
        ['tutor_expense', 'tutor_payable', 45000],
        ['tutor_payable', 'channel_cash', 15000],
      ];
      const line = (account_code: string, signed_minor: number) => ({
        account_code, signed_minor, receiving_account_id: account_code === 'channel_cash' ? account.id : null,
      });
      const transactionIds = new Set<string>();
      for (const [debit, credit, amount] of journals) {
        const source = randomUUID();
        const posted = await db.query(`select finance_private.finance_post_balanced($1,'synthetic_journal',$2,'EGP',$3,$4,$5) as id`, [
          `synthetic-ledger:${source}`, source, `${day}T09:00:00Z`,
          JSON.stringify([line(debit, amount), line(credit, -amount)]), { actor_account_id: f.adminId, command_id: randomUUID() },
        ]);
        transactionIds.add(posted.rows[0].id);
      }
      expect(transactionIds.size).toBe(journals.length);
      const proof = await f.evidence({ purpose: 'expense_evidence', parentType: 'expense', parentId: null });
      await asAdmin(f);
      const expense = (await db.query(`select api.record_expense('marketing',10000,'EGP',$1,
        'Synthetic promotion',$2,$3) as result`, [`${day}T10:00:00Z`, proof, randomUUID()])).rows[0].result;
      await db.query('reset role');
      const paymentProof = await f.evidence({ purpose: 'expense_settlement', parentType: 'expense', parentId: expense.expense_id });
      await asAdmin(f);
      const payment = await db.query(`select api.record_expense_settlement($1,10000,$2,$3,$4,$5,$6,$7) as result`, [
        expense.expense_id, account.id, `synthetic-expense-${randomUUID()}`, `${day}T11:00:00Z`, paymentProof, expense.version, randomUUID(),
      ]);
      expect(payment.rows[0].result.remaining_payable_minor).toBe(0);
      const report = await summary();
      expect(report).toMatchObject({
        currency: 'EGP', grain: 'ledger_line', ledger_balanced: true, source_entry_count: 24,
        period: {
          cash_inflow_minor: 155000, cash_outflow_minor: 25000, net_cash_movement_minor: 130000,
          earned_revenue_minor: 100000, tutor_expense_minor: 45000, operating_expense_minor: 10000,
          promotional_subsidy_minor: 0, operating_profit_minor: 45000,
        },
        balances: {
          cash_minor: 130000, receivable_minor: 0, customer_credit_minor: 5000, package_obligation_minor: 50000,
          deferred_tuition_minor: 0, tutor_payable_minor: 30000, expense_payable_minor: 0,
        },
      });
      const { period, balances } = report;
      expect(BigInt(period.cash_inflow_minor) - BigInt(period.cash_outflow_minor)).toBe(BigInt(balances.cash_minor));
      expect(BigInt(balances.package_obligation_minor) + BigInt(balances.customer_credit_minor)
        + BigInt(balances.tutor_payable_minor) + BigInt(period.operating_profit_minor)).toBe(BigInt(balances.cash_minor));
      const drilldown = await db.query(`select api.list_finance_entries($1,$1,now()) as report`, [day]);
      const detail: { transaction_id: string; source_id: string; source_type: string; account_code: string; signed_minor: number; receiving_account_id: string | null }[] = drilldown.rows[0].report.items;
      expect(detail).toHaveLength(report.source_entry_count);
      expect(new Set(detail.filter(row => transactionIds.has(row.transaction_id)).map(row => row.transaction_id))).toEqual(transactionIds);
      expect(detail).toContainEqual(expect.objectContaining({ source_id: expense.expense_id, account_code: 'operating_expense', signed_minor: 10000 }));
      const entries = detail.filter(row => row.account_code === 'channel_cash');
      expect(entries.map(row => row.signed_minor).sort((a, b) => a - b)).toEqual([-15000, -10000, 55000, 100000]);
      expect(entries.reduce((sum, row) => sum + row.signed_minor, 0)).toBe(130000);
      expect(new Set(entries.map(row => row.receiving_account_id))).toEqual(new Set([account.id]));
      expect(detail.filter(row => row.source_type === 'synthetic_journal').reduce((sum, row) => sum + row.signed_minor, 0)).toBe(0);
    } finally { await db.query('rollback'); }
  } finally { await f.close(); }
}, 60000);
