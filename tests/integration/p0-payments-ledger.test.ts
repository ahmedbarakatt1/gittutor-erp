import { randomUUID } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { catalogFixtureIds } from '../../tools/catalog-seed';
import { authClient } from '../helpers/supabase';
import { paymentFixture } from '../helpers/payments';
import { claimedSettledReceipt } from '../helpers/payment-review';
import { createVerifiedRefund } from '../helpers/refunds';

vi.mock('server-only', () => ({}));

type Fixture = Awaited<ReturnType<typeof paymentFixture>>;

test('GT-1407 the same reference on two receiving accounts settles separately; only exact repeats deduplicate', async () => {
  const f = await paymentFixture({ isolatedLearners: true });
  try {
    const external = `synthetic-${randomUUID()}`, observed = new Date(Date.now() - 60000).toISOString();
    const accounts = [await f.receiving(), await f.receiving()];
    const ids: string[] = [];
    for (const account of accounts) {
      const file = await f.evidence({ purpose: 'statement', parentType: 'receiving_account', parentId: account.id });
      const input = { p_receiving_account_id: account.id, p_channel: 'instapay', p_external_id: external, p_amount_minor: 50000,
        p_currency: 'EGP', p_observed_at: observed, p_statement_evidence_file_id: file, p_idempotency_key: randomUUID() };
      expect((await f.reviewer.rpc('record_manual_transfer', { ...input, p_channel: 'vodafone_cash' })).error?.message).toBe('VALIDATION_ERROR');
      const row = await f.rpc('record_manual_transfer', input, f.reviewer);
      ids.push(String(row.transfer_id));
      const verify = { p_transfer_id: row.transfer_id, p_external_id: external, p_amount_minor: 50000, p_currency: 'EGP', p_settled_at: observed,
        p_statement_evidence_id: file, p_verification_note: 'Exact synthetic bank observation', p_expected_version: row.version, p_idempotency_key: randomUUID() };
      const settled = await f.rpc('verify_transfer_settlement', verify, f.reviewer);
      expect(await f.rpc('record_manual_transfer', input, f.reviewer)).toEqual(row);
      expect(await f.rpc('verify_transfer_settlement', verify, f.reviewer)).toEqual(settled);
      expect((await f.reviewer.rpc('record_manual_transfer', { ...input, p_idempotency_key: randomUUID() })).error?.message).toBe('DUPLICATE_TRANSFER');
    }
    expect(new Set(ids).size).toBe(2);
    expect((await f.database.query(`select t.id,t.receiving_account_id,t.channel,t.state,
      (select count(*)::int from finance_private.transfer_settlements where transfer_id=t.id) settlements,
      array(select signed_minor::int from finance_private.ledger_lines where transfer_id=t.id and account_code='channel_cash') cash
      from finance_private.incoming_transfers t where external_id=$1 order by array_position($2::uuid[],t.id)`, [external, ids])).rows)
      .toEqual(accounts.map((account, i) => ({ id: ids[i], receiving_account_id: account.id, channel: 'instapay', state: 'settled', settlements: 1, cash: [50000] })));
  } finally { await f.close(); }
}, 60000);

async function guardianSeats(f: Fixture, guardian: Fixture['learner'], amount: number) {
  const guardianId = (await guardian.auth.getUser()).data.user!.id;
  const targets: { charge_id: string; amount_minor: number }[] = [], enrollments: string[] = [];
  for (const learner of f.learners.slice(0, 2)) {
    const occurrence = await f.occurrence();
    const seat = await f.rpc('reserve_enrollment', { p_occurrence_id: occurrence.occurrence_id, p_learner_id: learner, p_idempotency_key: randomUUID() }, guardian);
    const quote = await f.rpc('get_quote', { p_quote_id: seat.quote_id }, guardian);
    expect(quote.customer_price_minor).toBe(50000);
    await f.rpc('accept_quote', { p_quote_id: seat.quote_id, p_quote_hash: quote.quote_hash, p_expected_version: quote.version, p_idempotency_key: randomUUID() }, guardian);
    enrollments.push(String(seat.enrollment_id));
    const charge = (await f.database.query('select id from finance_private.charges where enrollment_id=$1 and learner_id=$2', [seat.enrollment_id, learner])).rows[0].id;
    targets.push({ charge_id: charge, amount_minor: 50000 });
  }
  const account = await f.receiving(), source = await f.transfer(account.id, amount, true, false);
  const ownership = await f.evidence({ purpose: 'payer_ownership', parentType: 'transfer', parentId: source.id });
  await f.rpc('bind_transfer_payer', { p_transfer_id: source.id, p_payer_account_id: guardianId, p_evidence_file_id: ownership, p_reason: 'Confirmed guardian source', p_expected_version: source.version, p_idempotency_key: randomUUID() }, f.reviewer);
  const chargeId = targets[0].charge_id;
  const file = await f.evidence({ purpose: 'payment_receipt', parentType: 'charge', parentId: chargeId, uploaderId: guardianId, learnerId: f.learners[0], chargeId });
  const receipt = await f.rpc('submit_receipt', { p_enrollment_id: enrollments[0], p_charge_id: chargeId, p_file_id: file, p_receiving_account_version_id: account.versionId,
    p_channel: 'instapay', p_transferred_amount_minor: amount, p_currency: 'EGP', p_reference: source.externalId, p_transferred_at: null, p_idempotency_key: randomUUID() }, guardian);
  await f.rpc('claim_review_case', { p_case_id: receipt.case_id, p_expected_version: 1, p_idempotency_key: randomUUID() }, f.reviewer);
  const caseVersion = async () => (await f.database.query('select version from app_private.review_cases where id=$1', [receipt.case_id])).rows[0].version;
  const plan = async (items: typeof targets) => {
    const authorized = await f.rpc('authorize_payment_plan', { p_receipt_id: receipt.receipt_id, p_targets: items, p_expected_version: 1, p_idempotency_key: randomUUID() }, guardian);
    const link = await f.rpc('link_transfer_payment_plan', { p_case_id: receipt.case_id, p_transfer_id: source.id, p_payment_plan_id: authorized.payment_plan_id,
      p_expected_version: await caseVersion(), p_idempotency_key: randomUUID() }, f.reviewer);
    await f.rpc('accept_transfer_payment_plan', { p_transfer_id: source.id, p_payment_plan_id: authorized.payment_plan_id, p_plan_hash: link.plan_hash,
      p_expected_version: link.version, p_idempotency_key: randomUUID() }, guardian);
    return authorized.payment_plan_id;
  };
  const allocate = async (items: typeof targets, planId: unknown) => {
    const args = { p_case_id: receipt.case_id, p_transfer_id: source.id, p_evidence_version: 1, p_payment_plan_id: planId, p_allocations: items,
      p_expected_version: await caseVersion(), p_idempotency_key: randomUUID() };
    const result = await f.rpc('allocate_transfer', args, f.reviewer);
    expect(await f.rpc('allocate_transfer', args, f.reviewer)).toEqual(result);
    return result.allocation_ids as string[];
  };
  const bank = async () => (await f.database.query(`select t.id,l.id posting,l.signed_minor::int amount from finance_private.incoming_transfers t
    left join finance_private.ledger_lines l on l.transfer_id=t.id and l.account_code='channel_cash' where t.external_id=$1`, [source.externalId])).rows;
  const balances = async () => (await f.database.query(`select learner_id,finance_private.finance_charge_balance(id) b from finance_private.charges
    where id=any($1::uuid[]) order by array_position($1::uuid[],id)`, [targets.map(t => t.charge_id)])).rows;
  return { targets, source, bank, balances, plan, allocate };
}

test('GT-1409 one authorized guardian plan settles two 50000 learner debts with one bank posting', async () => {
  const f = await paymentFixture(), guardian = await authClient('guardian_a');
  try {
    const { targets, source, bank, balances, plan, allocate } = await guardianSeats(f, guardian, 100000);
    const ids = await allocate(targets, await plan(targets));
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    expect(await bank()).toEqual([{ id: source.id, posting: expect.any(String), amount: 100000 }]);
    const posted = (await f.database.query('select id,charge_id,amount_minor::int from finance_private.payment_allocations where transfer_id=$1', [source.id])).rows;
    expect(posted).toHaveLength(2);
    expect(posted.map(r => r.id).sort()).toEqual([...ids].sort());
    expect(posted).toEqual(expect.arrayContaining(targets.map(t => expect.objectContaining(t))));
    expect(await balances()).toMatchObject(f.learners.slice(0, 2).map(learner_id => ({ learner_id, b: { commercial_net_minor: 50000, allocated_cash_minor: 50000, receivable_minor: 0 } })));
    expect((await f.database.query('select finance_private.finance_transfer_balance($1) b', [source.id])).rows[0].b).toMatchObject({ gross_settled_minor: 100000, net_allocated_minor: 100000, available_minor: 0, unapplied_signed_minor: 0 });
  } finally { await guardian.auth.signOut({ scope: 'local' }); await f.close(); }
}, 60000);

test('GT-601 a full wrong-seat correction links the two learners and preserves the original cash posting', async () => {
  const f = await paymentFixture(), guardian = await authClient('guardian_a');
  try {
    const { targets, source, bank, balances, plan, allocate } = await guardianSeats(f, guardian, 50000);
    const [original] = await allocate([targets[0]], null), before = await bank();
    expect(before).toEqual([{ id: source.id, posting: expect.any(String), amount: 50000 }]);
    expect(await balances()).toMatchObject([{ learner_id: f.learners[0], b: { allocated_cash_minor: 50000 } }, { learner_id: f.learners[1], b: { allocated_cash_minor: 0 } }]);
    const args = { p_allocation_id: original, p_replacement_charge_id: targets[1].charge_id, p_payment_plan_id: await plan([targets[1]]), p_amount_minor: 50000,
      p_reason: 'Guardian confirmed the second learner was the intended recipient', p_expected_version: (await f.database.query('select version from finance_private.incoming_transfers where id=$1', [source.id])).rows[0].version, p_idempotency_key: randomUUID() };
    const corrected = await f.rpc('correct_allocation', args);
    expect(await f.rpc('correct_allocation', args)).toEqual(corrected);
    expect(await bank()).toEqual(before);
    expect(await balances()).toMatchObject([{ learner_id: f.learners[0], b: { allocated_cash_minor: 0, receivable_minor: 50000 } }, { learner_id: f.learners[1], b: { allocated_cash_minor: 50000, receivable_minor: 0 } }]);
    expect((await f.database.query(`select a.charge_id old_charge,b.charge_id new_charge,a.amount_minor::int original,r.amount_minor::int reversed,b.amount_minor::int reapplied,
      r.reason,r.replacement_allocation_id from finance_private.payment_allocations a join finance_private.allocation_reversals r on r.allocation_id=a.id
      join finance_private.payment_allocations b on b.id=r.replacement_allocation_id and b.transfer_id=a.transfer_id and b.payer_binding_id=a.payer_binding_id
      where a.id=$1 and a.transfer_id=$2`, [original, source.id])).rows).toEqual([{ old_charge: targets[0].charge_id, new_charge: targets[1].charge_id, original: 50000,
      reversed: 50000, reapplied: 50000, reason: args.p_reason, replacement_allocation_id: corrected.new_allocation_id }]);
  } finally { await guardian.auth.signOut({ scope: 'local' }); await f.close(); }
}, 60000);

test('GT-603 reversing an allocated transfer reopens exactly 50000 of debt and blocks fresh reimbursement', async () => {
  const f = await paymentFixture({ charge: 'enrollment', isolatedLearners: true });
  try {
    const { approval } = await claimedSettledReceipt(f), transfer = approval.p_transfer_id;
    const credit = await f.rpc('allocate_transfer', approval, f.reviewer), allocation = (credit.allocation_ids as string[])[0];
    const evidence = await f.evidence({ purpose: 'transfer_reversal', parentType: 'transfer', parentId: transfer });
    const reversal = { p_transfer_id: transfer, p_external_reversal_id: randomUUID(), p_amount_minor: 50000, p_effective_at: new Date(Date.now() - 1000).toISOString(), p_evidence_file_id: evidence,
      p_expected_version: (await f.database.query('select version from finance_private.incoming_transfers where id=$1', [transfer])).rows[0].version, p_idempotency_key: randomUUID() };
    const reversed = await f.rpc('record_transfer_reversal', reversal);
    expect(await f.rpc('record_transfer_reversal', reversal)).toEqual(reversed);
    const resolution = { p_reversal_id: reversed.reversal_id, p_allocations: [{ allocation_id: allocation, amount_minor: 50000 }], p_unapplied_minor: 0,
      p_reason: 'Attribute whole bank loss to original seat', p_expected_version: reversed.version, p_idempotency_key: randomUUID() };
    const resolved = await f.rpc('resolve_transfer_reversal', resolution);
    expect(await f.rpc('resolve_transfer_reversal', resolution)).toEqual(resolved);
    await expect(f.rpc('request_refund', { p_source_type: 'unapplied_credit', p_source_id: transfer, p_payer_account_id: null, p_amount_minor: 50000,
      p_reason: 'Disallow reimbursement after bank already returned the funds', p_idempotency_key: randomUUID() }, f.learner)).rejects.toThrow('INSUFFICIENT_FUNDS');
    expect((await f.database.query('select amount_minor::int,reversal_kind from finance_private.allocation_reversals where allocation_id=$1', [allocation])).rows).toEqual([{ amount_minor: 50000, reversal_kind: 'bank_reversal' }]);
    expect((await f.database.query('select finance_private.finance_charge_balance($1) b', [f.chargeId])).rows[0].b).toMatchObject({ allocated_cash_minor: 0, receivable_minor: 50000 });
    expect((await f.database.query('select finance_private.finance_transfer_balance($1) b', [transfer])).rows[0].b).toMatchObject({ reversed_minor: 50000, net_allocated_minor: 0, available_minor: 0, refund_settled_minor: 0 });
    expect((await f.database.query("select signed_minor::int from finance_private.ledger_lines where transfer_id=$1 and account_code='channel_cash' order by signed_minor", [transfer])).rows).toEqual([{ signed_minor: -50000 }, { signed_minor: 50000 }]);
  } finally { await f.close(); }
}, 60000);

test('GT-1505 returning the 5000 surplus after delivery preserves the earned 50000 tuition posting', async () => {
  const f = await paymentFixture({ charge: 'enrollment', isolatedLearners: true });
  try {
    const occurrence = (await f.database.query('select occurrence_id from app_private.enrollments where id=$1', [f.enrollmentId])).rows[0].occurrence_id;
    await f.rpc('approve_tutor_fee', { p_occurrence_id: occurrence, p_tutor_id: f.tutorId, p_fee_minor: 25000, p_currency: 'EGP', p_duration_minutes: 60,
      p_compensation_policy_version_id: catalogFixtureIds.private_pricing, p_target_tier: null, p_purpose: 'initial', p_reason: 'Exact synthetic private fee', p_expected_version: 1, p_idempotency_key: randomUUID() });
    const account = await f.receiving(), source = await f.transfer(account.id, 55000), receipt = await f.receipt(account.versionId, 55000);
    const claim = await f.rpc('claim_review_case', { p_case_id: receipt.case_id, p_expected_version: 1, p_idempotency_key: randomUUID() }, f.reviewer);
    await f.rpc('allocate_transfer', { p_case_id: receipt.case_id, p_transfer_id: source.id, p_evidence_version: 1, p_payment_plan_id: null, p_allocations: [{ charge_id: f.chargeId, amount_minor: 50000 }], p_expected_version: claim.version, p_idempotency_key: randomUUID() }, f.reviewer);
    // Move only this isolated confirmed fixture's schedule past the delivery time gate.
    const schedule = (await f.database.query(`update app_private.occurrences set start_at=date_trunc('second',now())-interval '2 hours',end_at=date_trunc('second',now())-interval '1 hour',
      confirmation_deadline_at=now()-interval '3 hours' where id=$1 and state='confirmed' returning start_at,end_at,version`, [occurrence])).rows[0];
    const times = { p_occurrence_id: occurrence, p_actual_start_at: schedule.start_at.toISOString() };
    const started = await f.rpc('start_occurrence', { ...times, p_expected_version: schedule.version, p_idempotency_key: randomUUID() }, f.tutor);
    const attendance = await f.rpc('record_attendance', { ...times, p_actual_end_at: schedule.end_at.toISOString(), p_entries: [{ enrollment_id: f.enrollmentId, attendance: 'present', attended_seconds: 3600, reason: null }], p_expected_version: started.version, p_idempotency_key: randomUUID() }, f.tutor);
    const submission = await f.rpc('submit_completion', { p_occurrence_id: occurrence, p_attendance_version: attendance.attendance_version, p_topic_summary: 'Synthetic full session', p_delivery_exception_ids: [], p_expected_version: attendance.version, p_idempotency_key: randomUUID() }, f.tutor);
    await f.rpc('approve_completion', { p_occurrence_id: occurrence, p_completion_version: 1, p_approved_remedy_ids: [], p_expected_version: submission.version, p_idempotency_key: randomUUID() });
    const tuition = async () => (await f.database.query(`select c.amount_minor::int,finance_private.finance_charge_balance(c.id) balance,
      (select jsonb_agg(jsonb_build_object('id',id,'amount',signed_minor) order by id) from finance_private.ledger_lines where enrollment_id=c.enrollment_id and account_code='tuition_revenue') revenue
      from finance_private.charges c where c.id=$1`, [f.chargeId])).rows[0];
    const before = await tuition();
    expect(before).toMatchObject({ amount_minor: 50000, balance: { allocated_cash_minor: 50000, receivable_minor: 0 }, revenue: [{ id: expect.any(String), amount: -50000 }] });
    const refund = await createVerifiedRefund(f, 5000, source.id);
    const approved = await f.rpc('approve_refund', { p_refund_id: refund.refundId, p_remedy_id: null, p_destination_version_id: refund.destinationVersionId, p_amount_minor: 5000, p_reason: 'Refund surplus only', p_expected_version: refund.version, p_idempotency_key: randomUUID() });
    const attempt = await f.rpc('record_refund_attempt', { p_refund_id: refund.refundId, p_external_reference: randomUUID(), p_expected_version: approved.version, p_idempotency_key: randomUUID() });
    const file = await f.evidence({ purpose: 'refund_outcome', parentType: 'refund_attempt', parentId: String(attempt.attempt_id) });
    const args = { p_refund_id: refund.refundId, p_attempt_id: attempt.attempt_id, p_outcome: 'settled', p_evidence_file_id: file, p_external_reference: randomUUID(), p_settled_at: new Date(Date.now() - 1000).toISOString(), p_expected_version: attempt.version, p_idempotency_key: randomUUID() };
    const settled = await f.rpc('reconcile_refund', args);
    expect(await f.rpc('reconcile_refund', args)).toEqual(settled);
    expect(await tuition()).toEqual(before);
    expect((await f.database.query(`select finance_private.finance_transfer_balance($1) b,
      (select sum(signed_minor)::int from finance_private.ledger_lines where transfer_id=$1 and account_code='channel_cash') cash,
      (select sum(finance_private.finance_credit_available(id))::int from finance_private.customer_credit_lots where transfer_id=$1) credit`, [source.id])).rows[0])
      .toMatchObject({ cash: 50000, credit: 0, b: { gross_settled_minor: 55000, net_allocated_minor: 50000, refund_settled_minor: 5000, available_minor: 0 } });
  } finally { await f.close(); }
}, 60000);
