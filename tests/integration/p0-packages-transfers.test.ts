import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { getMyPackage, getPackageReconciliation } from '../../src/modules/packages/queries';
import { raceBookingCalls } from '../helpers/booking';
import { packageFixture } from '../helpers/packages';
import { beginAuthenticatedReview } from '../helpers/payment-review';

type Fixture = Awaited<ReturnType<typeof packageFixture>>;

async function pair(f: Fixture) {
  const source = String((await f.purchase()).resource_id);
  const target = String((await f.purchase()).resource_id);
  const policy = await f.grantPolicy(150000);
  await f.grant(source, policy, 150000, 3000);
  await f.grant(target, policy, 100000, 2000);
  return { source, target };
}

function transfer(source: string, target: string, version = 2, targetVersion = 2) {
  return { p_package_id: source, p_target_package_id: target, p_credit_quanta: 1500,
    p_conversion_proposal_id: null, p_reason: 'Transfer available units under the same contract',
    p_expected_target_version: targetVersion, p_expected_version: version, p_idempotency_key: randomUUID() };
}

async function journal(f: Fixture, purchases: string[]) {
  return (await f.database.query(`select p.id, p.version, app_private.package_balance(p.id) as balances,
    (select array_agg(m.id order by m.id) from app_private.entitlement_movements m where m.purchase_id=p.id) movements,
    (select array_agg(l.id order by l.id) from finance_private.ledger_lines l where l.package_purchase_id=p.id) lines
    from app_private.package_purchases p where p.id=any($1::uuid[]) order by p.id`, [purchases])).rows;
}

async function transfers(f: Fixture, source: string, target: string) {
  return (await f.database.query(`select m.id,m.kind,m.transfer_id,m.original_movement_id,m.purchase_id,
    m.credit_quanta::int,m.value_minor::int from app_private.entitlement_movements m
    where m.purchase_id in ($1,$2) and m.kind in ('transfer_in','transfer_out') order by m.kind desc`, [source, target])).rows;
}

test('GT-1310 an interrupted transfer rolls back both sides before two independent retries commit one conserved pair', async () => {
  const f = await packageFixture();
  try {
    const { source, target } = await pair(f);
    const before = await journal(f, [source, target]);
    const args = transfer(source, target);
    const token = (await f.learner.auth.getSession()).data.session!.access_token;
    await beginAuthenticatedReview(f.database, token);
    try {
      // The fault is transaction-local, and only fires if the debit was already written.
      await f.database.query('reset role');
      await f.database.query(`create function pg_temp.interrupt_pair() returns trigger language plpgsql as $$
        begin if new.kind='transfer_in' and exists(select 1 from app_private.entitlement_movements
          where id=new.original_movement_id and transfer_id=new.transfer_id and kind='transfer_out') then
          raise exception 'INTERRUPTED_BETWEEN_PACKAGE_MOVEMENTS'; end if; return new; end $$`);
      await f.database.query(`create trigger interrupt_pair before insert on app_private.entitlement_movements
        for each row execute function pg_temp.interrupt_pair()`);
      await f.database.query('set local role authenticated');
      await expect(f.database.query('select api.transfer_package_credit($1,$2,$3,$4,$5,$6,$7,$8)', [
        source, target, 1500, null, args.p_reason, 2, 2, args.p_idempotency_key,
      ])).rejects.toThrow('INTERRUPTED_BETWEEN_PACKAGE_MOVEMENTS');
    } finally { await f.database.query('rollback'); }
    expect(await journal(f, [source, target])).toEqual(before);
    expect(await transfers(f, source, target)).toEqual([]);
    const call = { client: f.learner, name: 'transfer_package_credit', args };
    const results = await raceBookingCalls([call, call]);
    expect(results.map(r => r.error)).toEqual([null, null]);
    expect(results[0].data).toMatchObject({ transferred_credit_quanta: 1500, carrying_value_minor: 75000 });
    expect(results[1].data).toEqual(results[0].data);
    expect(await f.rpc(call.name, args, f.learner)).toEqual(results[0].data);
    const id = results[0].data.transfer_id;
    const rows = await transfers(f, source, target);
    expect(rows).toMatchObject([
      { kind: 'transfer_out', transfer_id: id, purchase_id: source, credit_quanta: 1500, value_minor: 75000 },
      { kind: 'transfer_in', transfer_id: id, purchase_id: target, credit_quanta: 1500, value_minor: 75000, original_movement_id: rows[0].id },
    ]);
    const left = (await getMyPackage(f.learner, source)).package.balances;
    const right = (await getMyPackage(f.learner, target)).package.balances;
    expect(left).toMatchObject({ available_credit_quanta: 1500, available_value_minor: 75000 });
    expect(right).toMatchObject({ available_credit_quanta: 3500, available_value_minor: 175000 });
    expect(left.available_credit_quanta + right.available_credit_quanta).toBe(5000);
    expect(left.available_value_minor + right.available_value_minor).toBe(250000);
    expect((await f.database.query(`select l.package_purchase_id,l.account_code,l.signed_minor::int
      from finance_private.ledger_lines l join finance_private.ledger_transactions t on t.id=l.transaction_id
      where t.source_id=$1 order by l.signed_minor`, [id])).rows).toEqual([
      { package_purchase_id: target, account_code: 'deferred_package_obligation', signed_minor: -75000 },
      { package_purchase_id: source, account_code: 'deferred_package_obligation', signed_minor: 75000 },
    ]);
    for (const purchase of [source, target]) expect((await getPackageReconciliation(f.admin, purchase)).consistent).toBe(true);
  } finally { await f.close(); }
}, 60000);

test('GT-1311 a 1500 transfer cannot spend 2000 already held quanta while another reservation takes the final 1000', async () => {
  const f = await packageFixture();
  try {
    const { source, target } = await pair(f);
    const reserve = async (version: number) => ({ p_package_id: source, p_enrollment_id: (await f.hold()).enrollmentId,
      p_credit_quanta: 1000, p_coverage_proposal_id: null, p_expected_version: version, p_idempotency_key: randomUUID() });
    for (const version of [2, 3]) await f.rpc('reserve_package_credit', await reserve(version), f.learner);
    expect((await getMyPackage(f.learner, source)).package.balances).toMatchObject({ available_credit_quanta: 1000, reserved_credit_quanta: 2000 });
    const before = await journal(f, [target]);
    const args = transfer(source, target, 4);
    const [moving, holding] = await raceBookingCalls([
      { client: f.learner, name: 'transfer_package_credit', args },
      { client: f.learner, name: 'reserve_package_credit', args: await reserve(4) },
    ]);
    expect(holding.error).toBeNull();
    expect(moving.data).toBeNull();
    expect(['INSUFFICIENT_ENTITLEMENT', 'VERSION_CONFLICT']).toContain(moving.error);
    await expect(f.rpc('transfer_package_credit', transfer(source, target, 5), f.learner)).rejects.toThrow('INSUFFICIENT_ENTITLEMENT');
    expect(await journal(f, [target])).toEqual(before);
    expect(await transfers(f, source, target)).toEqual([]);
    expect((await getMyPackage(f.learner, source)).package.balances).toMatchObject({ available_credit_quanta: 0, reserved_credit_quanta: 3000, reserved_value_minor: 150000 });
  } finally { await f.close(); }
}, 60000);

test('GT-1312 reverse, self and cross-learner transfers leave every ledger and version unchanged', async () => {
  const f = await packageFixture();
  try {
    const { source, target } = await pair(f);
    await f.rpc('transfer_package_credit', transfer(source, target), f.learner);
    expect(await transfers(f, source, target)).toHaveLength(2);
    const contract = await f.rpc('get_package_contract', { p_package_contract_version_id: f.policyId, p_learner_id: f.learners[1] }, f.students[1]);
    const other = await f.rpc('purchase_package', { p_learner_id: f.learners[1], p_package_contract_version_id: f.policyId,
      p_accepted_terms_hash: contract.terms_hash, p_idempotency_key: randomUUID() }, f.students[1]);
    const foreign = String(other.resource_id);
    const before = await journal(f, [source, target, foreign]);
    for (const [args, actor] of [[transfer(target, source, 3, 3), f.learner], [transfer(source, source, 3, 3), f.learner],
      [transfer(source, foreign, 3, 1), f.admin]] as const) {
      // Even an actor with current access to both accounts cannot change the beneficiary.
      await expect(f.rpc('transfer_package_credit', args, actor)).rejects.toThrow('STATE_CONFLICT');
      expect(await journal(f, [source, target, foreign])).toEqual(before);
    }
  } finally { await f.close(); }
}, 60000);
