import { randomUUID } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { catalogFixtureIds } from '../../tools/catalog-seed';
import { raceBookingCalls } from '../helpers/booking';
import { claimedSettledReceipt } from '../helpers/payment-review';
import { paymentFixture } from '../helpers/payments';
import { createVerifiedRefund } from '../helpers/refunds';
import { adminDatabase, authClient } from '../helpers/supabase';

vi.mock('server-only', () => ({}));

test('GT-1314 one full cash refund or credit restoration commits and their values sum to 50000', async () => {
  const f = await paymentFixture();
  try {
    const account = await f.receiving(), transfer = await f.transfer(account.id, 150000), receipt = await f.receipt(account.versionId, 150000);
    const claimed = await f.rpc('claim_review_case', { p_case_id: receipt.case_id, p_expected_version: 1, p_idempotency_key: randomUUID() }, f.reviewer);
    const allocated = await f.rpc('allocate_transfer', { p_case_id: receipt.case_id, p_transfer_id: transfer.id, p_evidence_version: 1, p_payment_plan_id: null, p_allocations: [{ charge_id: f.chargeId, amount_minor: 150000 }], p_expected_version: claimed.version, p_idempotency_key: randomUUID() }, f.reviewer);
    const held = await f.hold(), purchaseVersion = (await f.database.query('select version from app_private.package_purchases where id=$1', [f.purchaseId])).rows[0].version;
    const reserved = await f.rpc('reserve_package_credit', { p_package_id: f.purchaseId, p_enrollment_id: held.enrollmentId, p_credit_quanta: 1000, p_coverage_proposal_id: null, p_expected_version: purchaseVersion, p_idempotency_key: randomUUID() }, f.learner);
    const allocation = (await f.database.query('select id from app_private.package_reservation_allocations where reservation_id=$1', [reserved.resource_id])).rows[0].id;
    const consumed = (await f.database.query('select app_private.package_consume_allocation_kernel($1,1000,$2) data', [allocation, { command_id: randomUUID() }])).rows[0].data;
    await f.database.query("select finance_private.finance_adjust_charge($1,-50000,'commercial','synthetic_historical_remedy',$2,now(),'Guarded historical source credit',$3,'remedy-credit')", [f.chargeId, consumed.movement_id, { command_id: randomUUID(), actor_account_id: f.adminId }]);
    const cashPlan = randomUUID(), restorationPlan = randomUUID();
    for (const [id, mode] of [[cashPlan, 'cash'], [restorationPlan, 'restoration']]) {
      await f.database.query("insert into finance_private.financial_remedy_plans(id,source_type,source_id,consumption_id,policy_version_id,approved_by,credit_quanta,value_minor,mode,terms_hash,source_ancestry,command_id) values($1,'package_consumption',$2,$2,$3,$4,1000,50000,$5,repeat('e',64),$6,$7)", [id, consumed.movement_id, f.policyId, f.adminId, mode, { allocation_ids: allocated.allocation_ids }, randomUUID()]);
    }
    const refund = await createVerifiedRefund(f, 50000, transfer.id);
    const version = (await f.database.query('select version from app_private.package_purchases where id=$1', [f.purchaseId])).rows[0].version;
    const calls = [
      { client: f.admin, name: 'approve_refund', args: { p_refund_id: refund.refundId, p_remedy_id: cashPlan, p_destination_version_id: refund.destinationVersionId, p_amount_minor: 50000, p_reason: 'Competing original-source cash remedy', p_expected_version: refund.version, p_idempotency_key: randomUUID() } },
      { client: f.admin, name: 'restore_package_credit', args: { p_consumption_id: consumed.movement_id, p_credit_quanta: 1000, p_remedy_id: restorationPlan, p_reason: 'Competing original-service restoration', p_expected_version: version, p_idempotency_key: randomUUID() } },
    ];
    const results = await raceBookingCalls(calls);
    for (let index = 0; index < results.length; index++) if (results[index].error === 'RETRYABLE_CONFLICT') results[index] = (await raceBookingCalls([calls[index]]))[0];
    expect(results.filter(row => !row.error)).toHaveLength(1);
    const winner = results.findIndex(row => !row.error), loser = 1 - winner;
    expect(results[loser].error).toBe('REMEDY_RESERVED');
    expect(await f.rpc(calls[winner].name, calls[winner].args)).toEqual(results[winner].data);
    await expect(f.rpc(calls[loser].name, calls[loser].args)).rejects.toThrow('REMEDY_RESERVED');
    const cap = (await f.database.query(`select
      coalesce(sum(r.value_minor) filter (where r.mode='cash'),0)::int cash,
      coalesce(sum(r.value_minor) filter (where r.mode='restoration'),0)::int restored,
      count(*) filter (where r.value_minor=50000)::int full_remedies
      from app_private.remedy_reservations r join finance_private.remedy_sources s on s.id=r.source_id
      where s.consumption_id=$1 and r.state in ('reserved','consumed')`, [consumed.movement_id])).rows[0];
    expect(cap).toEqual({ cash: winner === 0 ? 50000 : 0, restored: winner === 0 ? 0 : 50000, full_remedies: 1 });
    expect(cap.cash + cap.restored).toBe(50000);
    expect((await f.database.query('select state,approved_minor::int from finance_private.refunds where id=$1', [refund.refundId])).rows).toEqual([
      winner === 0 ? { state: 'approved', approved_minor: 50000 } : { state: 'requested', approved_minor: null },
    ]);
  } finally { await f.close(); }
}, 60000);

test('GT-1411 a pre-commit outbox failure leaves no balance, resolved flag or confirmation, and the restarted retry commits one', async () => {
  const f = await paymentFixture({ charge: 'enrollment', isolatedLearners: true });
  try {
    const occurrence = (await f.database.query('select occurrence_id from app_private.enrollments where id=$1', [f.enrollmentId])).rows[0].occurrence_id;
    await f.rpc('approve_tutor_fee', { p_occurrence_id: occurrence, p_tutor_id: f.tutorId, p_fee_minor: 25000, p_currency: 'EGP', p_duration_minutes: 60,
      p_compensation_policy_version_id: catalogFixtureIds.private_pricing, p_target_tier: null, p_purpose: 'initial', p_reason: 'Synthetic exact seat fee', p_expected_version: 1, p_idempotency_key: randomUUID() });
    const { caseId, approval } = await claimedSettledReceipt(f);
    const counts = async () => (await f.database.query(`select r.state,
      (select count(*)::int from finance_private.payment_allocations where review_case_id=r.id) allocations,
      (select count(*)::int from app_private.audit_events where action='transfer_allocated' and aggregate_id=r.id) audit,
      (select count(*)::int from app_private.domain_events where aggregate_id=r.id and event_type='transfer_allocated') events,
      (select count(*)::int from app_private.outbox_jobs j join app_private.domain_events d on d.id=j.event_id
        where d.aggregate_id=r.id and d.event_type='transfer_allocated' and j.purpose='notifications.route') notices,
      (select count(*)::int from app_private.booking_commitments b join app_private.enrollments e on e.occurrence_id=b.occurrence_id where e.id=$2 and e.state='confirmed') confirmations,
      finance_private.finance_charge_balance($3) balance
      from app_private.review_cases r where r.id=$1`, [caseId, f.enrollmentId, f.chargeId])).rows[0];
    const before = await counts();
    expect(before).toMatchObject({ state: 'claimed', allocations: 0, audit: 0, events: 0, notices: 0, confirmations: 0, balance: { allocated_cash_minor: 0, receivable_minor: 50000 } });
    const token = (await f.reviewer.auth.getSession()).data.session!.access_token;
    await f.database.query('begin');
    try {
      await f.database.query(`create function pg_temp.fail_resolution_outbox() returns trigger language plpgsql as $$ begin
        if exists(select 1 from app_private.domain_events where id=new.event_id and event_type='transfer_allocated' and aggregate_id=tg_argv[0]::uuid) then
          if not exists(select 1 from app_private.review_cases where id=tg_argv[0]::uuid and state='resolved')
            or not exists(select 1 from finance_private.payment_allocations where review_case_id=tg_argv[0]::uuid) then
            raise exception 'SYNTHETIC_WRONG_FAILURE_POINT';
          end if;
          raise exception 'SYNTHETIC_RESOLUTION_ROLLBACK';
        end if;
        return new;
      end $$`);
      await f.database.query(`create trigger fail_resolution_outbox before insert on app_private.outbox_jobs for each row execute function pg_temp.fail_resolution_outbox('${caseId}')`);
      await f.database.query("select set_config('request.jwt.claims',$1,true)", [Buffer.from(token.split('.')[1], 'base64url').toString()]);
      await f.database.query('set local role authenticated');
      await expect(f.database.query('select api.allocate_transfer($1,$2,$3,$4,$5::jsonb,$6,$7)', [
        approval.p_case_id, approval.p_transfer_id, approval.p_evidence_version, approval.p_payment_plan_id,
        JSON.stringify(approval.p_allocations), approval.p_expected_version, approval.p_idempotency_key,
      ])).rejects.toThrow('SYNTHETIC_RESOLUTION_ROLLBACK');
    } finally { await f.database.query('rollback'); }
    expect(await counts()).toEqual(before);
    const restarted = await authClient('cs_a');
    try {
      const committed = await f.rpc('allocate_transfer', approval, restarted);
      expect(committed.allocation_ids).toHaveLength(1);
      expect(await f.rpc('allocate_transfer', approval, restarted)).toEqual(committed);
    } finally { await restarted.auth.signOut({ scope: 'local' }); }
    expect(await counts()).toMatchObject({ state: 'resolved', allocations: 1, audit: 1, events: 1, notices: 1, confirmations: 1, balance: { allocated_cash_minor: 50000, receivable_minor: 0 } });
  } finally { await f.close(); }
}, 60000);

for (const firstOperation of ['allocation', 'reversal'] as const) {
  test(`GT-1412 ${firstOperation} order keeps net collections at 0, the 50000 debt open, and links a committed allocation to its reversal`, async () => {
    const f = await paymentFixture({ charge: 'enrollment' }), connections = await Promise.all([adminDatabase(), adminDatabase()]);
    try {
      const account = await f.receiving(), transfer = await f.transfer(account.id, 50000), receipt = await f.receipt(account.versionId, 50000);
      const claim = await f.rpc('claim_review_case', { p_case_id: receipt.case_id, p_expected_version: 1, p_idempotency_key: randomUUID() }, f.reviewer);
      const evidence = await f.evidence({ purpose: 'transfer_reversal', parentType: 'transfer', parentId: transfer.id });
      const bankSql = 'select api.record_transfer_reversal($1,$2,$3,$4,$5,$6,$7) data';
      const allocationSql = 'select api.allocate_transfer($1,$2,$3,$4,$5,$6,$7) data';
      const bankArgs = [transfer.id, randomUUID(), 50000, new Date(Date.now() - 1000).toISOString(), evidence, transfer.version + (firstOperation === 'allocation' ? 1 : 0), randomUUID()];
      const allocationArgs = [receipt.case_id, transfer.id, 1, null, JSON.stringify([{ charge_id: f.chargeId, amount_minor: 50000 }]), claim.version, randomUUID()];
      const order = firstOperation === 'allocation' ? ['allocation', 'reversal'] : ['reversal', 'allocation'];
      const pids: number[] = [];
      for (let i = 0; i < 2; i++) {
        const client = order[i] === 'allocation' ? f.reviewer : f.admin, token = (await client.auth.getSession()).data.session!.access_token;
        await connections[i].query('begin');
        pids.push((await connections[i].query('select pg_backend_pid() pid')).rows[0].pid);
        await connections[i].query("select set_config('request.jwt.claims',$1,true)", [Buffer.from(token.split('.')[1], 'base64url').toString()]);
        await connections[i].query('set local role authenticated');
      }
      const execute = (i: number) => connections[i].query(order[i] === 'allocation' ? allocationSql : bankSql, order[i] === 'allocation' ? allocationArgs : bankArgs)
        .then(result => ({ data: result.rows[0].data, error: null as string | null }), error => ({ data: null, error: (error as Error).message }));
      const first = await execute(0);
      expect(first.error).toBeNull();
      const secondPromise = execute(1);
      let observed = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        const blockers = (await f.database.query('select pg_blocking_pids($1) ids', [pids[1]])).rows[0].ids as number[];
        if (blockers.includes(pids[0])) { observed = true; break; }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(observed).toBe(true);
      await connections[0].query('commit');
      let second = await secondPromise;
      if (second.error) await connections[1].query('rollback'); else await connections[1].query('commit');
      if (firstOperation === 'allocation' && second.error === 'RETRYABLE_CONFLICT') {
        expect((await f.database.query('select count(*)::int count from finance_private.transfer_reversals where transfer_id=$1', [transfer.id])).rows[0].count).toBe(0);
        const retried = await f.admin.rpc('record_transfer_reversal', { p_transfer_id: bankArgs[0], p_external_reversal_id: bankArgs[1], p_amount_minor: bankArgs[2], p_effective_at: bankArgs[3], p_evidence_file_id: bankArgs[4], p_expected_version: bankArgs[5], p_idempotency_key: bankArgs[6] });
        second = { data: retried.data, error: retried.error?.message ?? null };
      }
      const reversed = firstOperation === 'reversal' ? first.data : second.data;
      if (firstOperation === 'reversal') expect(second.error).toBe('TRANSFER_UNSETTLED'); else expect(second.error).toBeNull();
      const allocation = firstOperation === 'allocation' ? first.data.allocation_ids[0] : null;
      const currentVersion = (await f.database.query('select version from finance_private.incoming_transfers where id=$1', [transfer.id])).rows[0].version;
      const resolved = await f.rpc('resolve_transfer_reversal', { p_reversal_id: reversed.reversal_id, p_allocations: allocation ? [{ allocation_id: allocation, amount_minor: 50000 }] : [], p_unapplied_minor: allocation ? 0 : 50000, p_reason: 'Exact ordered source loss attribution', p_expected_version: currentVersion, p_idempotency_key: randomUUID() });
      expect(resolved.remaining_unresolved_minor).toBe(0);
      expect((await f.database.query('select finance_private.finance_transfer_balance($1) data', [transfer.id])).rows[0].data).toMatchObject({ gross_settled_minor: 50000, reversed_minor: 50000, net_allocated_minor: 0, available_minor: 0, unapplied_signed_minor: 0 });
      expect((await f.database.query('select finance_private.finance_charge_balance($1) data', [f.chargeId])).rows[0].data).toMatchObject({ allocated_cash_minor: 0, receivable_minor: 50000 });
      expect((await f.database.query("select coalesce(sum(signed_minor),0)::int total from finance_private.ledger_lines where transfer_id=$1 and account_code='channel_cash'", [transfer.id])).rows[0].total).toBe(0);
      expect((await f.database.query('select coalesce(sum(finance_private.finance_credit_available(id)),0)::int credit from finance_private.customer_credit_lots where transfer_id=$1', [transfer.id])).rows[0].credit).toBe(0);
      if (allocation) {
        expect((await f.database.query('select amount_minor::int,reversal_kind from finance_private.allocation_reversals where allocation_id=$1', [allocation])).rows).toEqual([{ amount_minor: 50000, reversal_kind: 'bank_reversal' }]);
      } else {
        expect((await f.database.query('select count(*)::int n from finance_private.payment_allocations where transfer_id=$1', [transfer.id])).rows[0].n).toBe(0);
      }
    } finally {
      await Promise.all(connections.map(async connection => { await connection.query('rollback'); await connection.end(); }));
      await f.close();
    }
  }, 60000);
}
