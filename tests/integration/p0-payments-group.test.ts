import { randomUUID } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { getGroupAmendment } from '../../src/modules/booking/queries';
import { catalogFixtureIds } from '../../tools/catalog-seed';
import { fixtureId } from '../../tools/db-seed';
import { raceBookingCalls } from '../helpers/booking';
import { settleEnrollment } from '../helpers/financial-booking';
import { groupRemovalFixture } from '../helpers/group-removal';
import { paymentFixture } from '../helpers/payments';
import { createVerifiedRefund } from '../helpers/refunds';

vi.mock('server-only', () => ({}));

type Fixture = Awaited<ReturnType<typeof paymentFixture>>;

async function publish(f: Fixture, target: 2 | 3, changes: Record<string, unknown>) {
  const prior = catalogFixtureIds[`group${target}_policy`];
  const content = (await f.database.query('select app_private.policy_content($1) original', [prior])).rows[0].original;
  const draft = await f.rpc('create_policy_draft', { p_kind: 'booking', p_scope: 'group', p_content: { ...content, ...changes }, p_idempotency_key: randomUUID() });
  const policy = String(draft.resource_id);
  const offer = await f.rpc('create_offer', { p_subject_id: fixtureId('subject_calculus'), p_format: 'group', p_duration_minutes: 60, p_capacity: 4, p_target_tier: target,
    p_pricing_version_id: catalogFixtureIds.group_pricing, p_policy_version_id: policy, p_idempotency_key: randomUUID() });
  await f.rpc('approve_policy_version', { p_policy_version_id: policy, p_effective_at: new Date().toISOString(), p_approval_note: 'Explicit synthetic replacement policy', p_expected_version: 1, p_idempotency_key: randomUUID() });
  await f.rpc('publish_offer', { p_offer_id: offer.resource_id, p_effective_at: new Date().toISOString(), p_expected_version: 1, p_idempotency_key: randomUUID() });
  return { policy, offer: String(offer.resource_id) };
}

test('GT-1210 accepted quotes store the published version and cash eligibility follows its selected threshold', async () => {
  const f = await paymentFixture({ isolatedLearners: true });
  try {
    const account = await f.receiving();
    const full = await publish(f, 2, { deposit_basis_points: 10000 });
    expect(full.policy).not.toBe(catalogFixtureIds.group2_policy);
    for (const { policy, offer, required } of [{ policy: catalogFixtureIds.group2_policy, offer: catalogFixtureIds.group2_offer, required: 28750 }, { ...full, required: 57500 }]) {
      const slot = f.interval();
      const occurrence = await f.rpc('create_occurrence', { p_offer_id: offer, p_tutor_id: f.tutorId, p_start_at: slot.start_at, p_end_at: slot.end_at, p_time_zone: 'Africa/Cairo', p_target_tier: 2, p_idempotency_key: randomUUID() });
      const id = String(occurrence.occurrence_id);
      await f.rpc('approve_tutor_fee', { p_occurrence_id: id, p_tutor_id: f.tutorId, p_fee_minor: 45000, p_currency: 'EGP', p_duration_minutes: 60,
        p_compensation_policy_version_id: catalogFixtureIds.group_pricing, p_target_tier: 2, p_purpose: 'initial', p_reason: 'Approved group deposit fixture', p_expected_version: 1, p_idempotency_key: randomUUID() });
      const seats: string[] = [];
      for (const index of [0, 1]) {
        const held = await f.reserve(id, index), quote = await f.rpc('get_quote', { p_quote_id: held.quote_id }, f.students[index]);
        await f.rpc('accept_quote', { p_quote_id: held.quote_id, p_quote_hash: quote.quote_hash, p_expected_version: quote.version, p_idempotency_key: randomUUID() }, f.students[index]);
        seats.push(String(held.enrollment_id));
      }
      await settleEnrollment(f, seats[1], 1, 57500, account);
      const snapshot = async () => (await f.database.query(`select e.state,o.state occurrence,q.policy_version_id,p.status,
        app_private.booking_funding_status(e.id,q.id,q.policy_version_id) funding from app_private.enrollments e join app_private.quotes q on q.id=e.current_quote_id
        join app_private.policy_versions p on p.id=q.policy_version_id join app_private.occurrences o on o.id=e.occurrence_id where e.id=$1`, [seats[0]])).rows[0];
      await settleEnrollment(f, seats[0], 0, 28749, account);
      expect(await snapshot()).toMatchObject({ state: 'held', occurrence: 'forming', policy_version_id: policy, status: 'published',
        funding: { required_for_confirmation_minor: required, allocated_minor: 28749, financially_eligible: false, additional_required_minor: required - 28749 } });
      await settleEnrollment(f, seats[0], 0, 1, account);
      const eligible = required === 28750;
      expect(await snapshot()).toMatchObject({ state: eligible ? 'confirmed' : 'held', occurrence: eligible ? 'confirmed' : 'forming', policy_version_id: policy,
        funding: { required_for_confirmation_minor: required, allocated_minor: 28750, balance_minor: 28750, financially_eligible: eligible, additional_required_minor: required - 28750 } });
    }
  } finally { await f.close(); }
}, 90000);

test('GT-602 GT-1209 one group refund wins before a separately accepted voluntary price and fee replacement', async () => {
  const f = await groupRemovalFixture(4, true, { isolatedLearners: true });
  try {
    const otherBalances = async () => (await f.database.query(`select id,amount_minor::int,finance_private.finance_charge_balance(id) b from finance_private.charges
      where enrollment_id=any($1::uuid[]) order by id`, [f.seats.slice(0, 3)])).rows;
    const original = await otherBalances();
    expect(original).toHaveLength(3);
    for (const row of original) expect(row.b).toMatchObject({ commercial_net_minor: 50000, allocated_cash_minor: 50000, receivable_minor: 0 });
    const propose = (version: number, policy: string, fee: string, remove: boolean) => f.rpc('propose_group_amendment', {
      p_occurrence_id: f.occurrenceId, p_add_learner_ids: [], p_remove_enrollment_ids: remove ? [f.seats[3]] : [], p_target_tier: 3,
      p_fee_agreement_id: fee, p_replacement_policy_version_id: policy, p_expires_at: new Date(Date.now() + 600000).toISOString(),
      p_reason: remove ? 'Retain the guaranteed terms for the three remaining seats' : 'Voluntary replacement terms for all three remaining learners',
      p_expected_version: version, p_idempotency_key: randomUUID(), ...(remove ? { p_removed_remedy: 'cash_refund' } : {}),
    });
    const accept = async (id: string, actor: Fixture['learner'], terms: { terms_hash: string; version: number }) => f.rpc('accept_group_amendment', {
      p_amendment_id: id, p_terms_hash: terms.terms_hash, p_expected_version: terms.version, p_idempotency_key: randomUUID(),
    }, actor);
    const removal = String((await propose(f.current.version, f.replacementPolicyId, f.feeId, true)).amendment_id);
    for (const student of f.students) await accept(removal, student, await getGroupAmendment(student, removal));
    const retained = await getGroupAmendment(f.tutor, removal, { view: 'tutor' });
    expect(retained.terms).toMatchObject({ fee_minor: 72500, fee_agreement_id: f.feeId });
    await accept(removal, f.tutor, retained);
    await f.rpc('commit_group_amendment', { p_amendment_id: removal, p_expected_version: retained.version, p_idempotency_key: randomUUID() });
    const remedy = (await f.database.query("select id from finance_private.financial_remedy_plans where proposal_id=$1 and mode='cash' and value_minor=50000", [removal])).rows[0].id;
    const payer = { ...f, learner: f.students[3], learnerId: f.learners[3], learnerAccountId: (await f.students[3].auth.getUser()).data.user!.id };
    const source = f.paid[3].transferId;
    const refunds = [await createVerifiedRefund(payer, 50000, source), await createVerifiedRefund(payer, 50000, source)];
    const calls = refunds.map(r => ({ client: f.admin, name: 'approve_refund', args: { p_refund_id: r.refundId, p_remedy_id: remedy, p_destination_version_id: r.destinationVersionId,
      p_amount_minor: 50000, p_reason: 'Only the departing member receives the refund', p_expected_version: r.version, p_idempotency_key: randomUUID() } }));
    const results = await raceBookingCalls(calls);
    expect(results.filter(r => !r.error)).toHaveLength(1);
    const winner = results.findIndex(r => !r.error), loser = 1 - winner;
    const denied = results[loser].error === 'RETRYABLE_CONFLICT' ? (await f.admin.rpc('approve_refund', calls[loser].args)).error?.message : results[loser].error;
    // The winner already holds the only released 50000, so the repeat reuses that reservation and fails the cash cap.
    expect(denied).toBe('INSUFFICIENT_FUNDS');
    expect((await f.database.query(`select count(distinct refund_id)::int owners, coalesce(sum(amount_minor),0)::int money
      from finance_private.refund_source_reservations where remedy_reservation_id in(select id from app_private.remedy_reservations where remedy_id=$1)`, [remedy])).rows[0]).toEqual({ owners: 1, money: 50000 });
    const refund = refunds[winner];
    const attempt = await f.rpc('record_refund_attempt', { p_refund_id: refund.refundId, p_external_reference: randomUUID(), p_expected_version: results[winner].data.version, p_idempotency_key: randomUUID() });
    const evidence = await f.evidence({ purpose: 'refund_outcome', parentType: 'refund_attempt', parentId: String(attempt.attempt_id) });
    const outcome = { p_refund_id: refund.refundId, p_attempt_id: attempt.attempt_id, p_outcome: 'settled', p_evidence_file_id: evidence,
      p_external_reference: randomUUID(), p_settled_at: new Date(Date.now() - 1000).toISOString(), p_expected_version: attempt.version, p_idempotency_key: randomUUID() };
    const settled = await f.rpc('reconcile_refund', outcome);
    expect(await f.rpc('reconcile_refund', outcome)).toEqual(settled);
    expect((await f.database.query('select state from finance_private.refunds where id=$1', [refunds[loser].refundId])).rows).toEqual([{ state: 'requested' }]);
    expect((await f.database.query('select finance_private.finance_transfer_balance($1) b', [source])).rows[0].b).toMatchObject({ gross_settled_minor: 50000, refund_settled_minor: 50000, refund_reserved_minor: 0, available_minor: 0 });
    // Retained seats keep every money field. Commit bumps each charge-account version once while posting no price change.
    const seated = await otherBalances();
    expect(seated.map(row => row.b.version)).toEqual(original.map(row => row.b.version + 1));
    expect(seated.map(row => ({ ...row, b: { ...row.b, version: 0 } }))).toEqual(original.map(row => ({ ...row, b: { ...row.b, version: 0 } })));
    const bank = async () => (await f.database.query("select sum(signed_minor)::int total from finance_private.ledger_lines where account_code='channel_cash' and transfer_id=any($1::uuid[])", [f.paid.map(x => x.transferId)])).rows[0].total;
    expect(await bank()).toBe(150000);

    // The guarantee survives the dropout. A new three-person proposal, not the dropout itself, changes the price.
    const current = async () => (await f.database.query(`select o.version,o.policy_version_id,o.current_fee_agreement_id,fee.fee_minor::int,
      app_private.policy_content(o.policy_version_id)->'post_confirmation_dropout_price_guarantee' as guaranteed,
      (select count(*)::int from app_private.booking_commitments where occurrence_id=o.id) commitments
      from app_private.occurrences o join finance_private.tutor_fee_agreements fee on fee.id=o.current_fee_agreement_id where o.id=$1`, [f.occurrenceId])).rows[0];
    const guaranteed = await current();
    expect(guaranteed).toMatchObject({ policy_version_id: f.replacementPolicyId, current_fee_agreement_id: f.feeId, fee_minor: 72500, guaranteed: true, commitments: 2 });
    const { policy } = await publish(f, 3, { post_confirmation_dropout_price_guarantee: false });
    const fee = await f.rpc('approve_tutor_fee', { p_occurrence_id: f.occurrenceId, p_tutor_id: f.tutorId, p_fee_minor: 62500, p_currency: 'EGP', p_duration_minutes: 60,
      p_compensation_policy_version_id: catalogFixtureIds.group_pricing, p_target_tier: 3, p_purpose: 'amendment', p_reason: 'Agreed voluntary replacement fee', p_expected_version: guaranteed.version, p_idempotency_key: randomUUID() });
    const id = String((await propose(guaranteed.version, policy, String(fee.fee_agreement_id), false)).amendment_id);
    for (const student of f.students.slice(0, 3)) {
      const customer = await getGroupAmendment(student, id);
      expect(customer.terms).toMatchObject({ old_customer_price_minor: 50000, customer_price_minor: 55000, customer_adjustment_minor: 5000, policy_version_id: policy });
      await accept(id, student, customer);
    }
    const tutor = await getGroupAmendment(f.tutor, id, { view: 'tutor' });
    expect(tutor.terms).toMatchObject({ fee_agreement_id: fee.fee_agreement_id, fee_minor: 62500 });
    const commit = { p_amendment_id: id, p_expected_version: tutor.version, p_idempotency_key: randomUUID() };
    const debits = async () => (await f.database.query(`select charge_id,signed_minor::int,command_id from finance_private.charge_adjustments
      where domain_source_type='group_amendment' and domain_source_id=$1 order by charge_id`, [id])).rows;
    const assertUnchanged = async () => {
      expect(await current()).toEqual(guaranteed);
      expect(await otherBalances()).toEqual(seated);
      expect(await debits()).toEqual([]);
      expect(await bank()).toBe(150000);
    };
    expect((await f.admin.rpc('commit_group_amendment', commit)).error?.message).toBe('CONSENT_REQUIRED');
    await assertUnchanged();
    await accept(id, f.tutor, tutor);
    const history = async () => (await f.database.query(`select
      (select jsonb_agg(to_jsonb(a) order by a.id) from app_private.operation_proposal_acceptances a where proposal_id=any($1::uuid[])) acceptances,
      (select jsonb_agg(to_jsonb(c) order by c.id) from finance_private.charges c where enrollment_id=any($2::uuid[])) charges,
      (select jsonb_agg(to_jsonb(t) order by t.id) from finance_private.tutor_fee_agreements t where occurrence_id=$3) agreements,
      (select jsonb_agg(app_private.policy_content(p.id) order by p.id) from app_private.policy_versions p where id=any($4::uuid[])) policies,
      (select jsonb_agg(to_jsonb(a) order by a.id) from app_private.quote_acceptances a join app_private.quotes q on q.id=a.quote_id
        where q.occurrence_id=$3 and q.policy_version_id<>$5) prior_quotes`, [[removal, id], f.seats, f.occurrenceId, [catalogFixtureIds.group4_policy, f.replacementPolicyId, policy], policy])).rows[0];
    const saved = await history();
    expect(saved.acceptances).toHaveLength(9);
    expect(saved.policies).toHaveLength(3);
    const token = (await f.admin.auth.getSession()).data.session!.access_token;
    await f.database.query('begin');
    try {
      await f.database.query(`create function pg_temp.reject_replacement() returns trigger language plpgsql as $$ begin
        if new.occurrence_id::text=tg_argv[0] and new.kind='amendment' then
          if (select count(*) from finance_private.charge_adjustments where command_id=new.command_id and signed_minor=5000)<>3 then raise exception 'INCOMPLETE_DEBITS'; end if;
          raise exception 'SYNTHETIC_REPLACEMENT_ROLLBACK'; end if; return new; end $$`);
      await f.database.query(`create trigger fail_replacement before insert on app_private.booking_commitments for each row execute function pg_temp.reject_replacement('${f.occurrenceId}')`);
      await f.database.query("select set_config('request.jwt.claims',$1,true)", [Buffer.from(token.split('.')[1], 'base64url').toString()]);
      await f.database.query('set local role authenticated');
      await expect(f.database.query('select api.commit_group_amendment($1,$2,$3)', [id, tutor.version, commit.p_idempotency_key])).rejects.toThrow('SYNTHETIC_REPLACEMENT_ROLLBACK');
    } finally { await f.database.query('rollback'); }
    await assertUnchanged();
    const result = await f.rpc('commit_group_amendment', commit);
    expect(await f.rpc('commit_group_amendment', commit)).toEqual(result);
    expect(await history()).toEqual(saved);
    expect(await current()).toMatchObject({ policy_version_id: policy, current_fee_agreement_id: fee.fee_agreement_id, fee_minor: 62500, guaranteed: false, commitments: 3 });
    expect(await debits()).toEqual(original.map(row => ({ charge_id: row.id, signed_minor: 5000, command_id: result.command_id })));
    const after = await otherBalances();
    expect(after).toHaveLength(3);
    for (const row of after) expect(row).toMatchObject({ amount_minor: 50000, b: { commercial_net_minor: 55000, allocated_cash_minor: 50000, receivable_minor: 5000 } });
    expect(after.reduce((sum, row) => sum + row.b.commercial_net_minor, 0)).toBe(165000);
    expect(after.reduce((sum, row) => sum + row.b.receivable_minor, 0)).toBe(15000);
    expect(await bank()).toBe(150000);
    // The applied fee history is the committed agreement sequence, not a pre-delivery earning.
    expect((await f.database.query(`with applied as (select b.command_id,fee.fee_minor::int current_minor,
      lag(fee.fee_minor::int) over(order by b.occurrence_version) prior_minor from app_private.booking_commitments b
      join finance_private.tutor_fee_agreements fee on fee.id=b.fee_agreement_id where b.occurrence_id=$1)
      select prior_minor,current_minor,current_minor-prior_minor delta from applied where command_id=$2`, [f.occurrenceId, result.command_id])).rows)
      .toEqual([{ prior_minor: 72500, current_minor: 62500, delta: -10000 }]);
  } finally { await f.close(); }
}, 120000);
