import { execFileSync } from 'node:child_process';
import { expect, test } from 'vitest';
import { fixtureId } from '../db-seed';
import { adminDatabase } from '../../tests/helpers/supabase';
import fixtures from '../../fixtures/domain-scenarios.json';

// Only in the marked, freshly seeded local stack, before mutable journey tests.
test('GT-1604 repeats the real seeder and replays SCN-LEDGER from a clean transaction', async () => {
  const client = await adminDatabase();
  const ids = fixtures.actors.map(a => fixtureId(a.id)).sort();
  async function seed() {
    execFileSync(process.execPath, ['--import', 'tsx', 'tools/supabase-local.ts', 'seed'], { timeout: 120_000 });
    const actors = (await client.query('select id from app_private.accounts where id=any($1) order by id', [ids])).rows;
    expect(actors.map(a => a.id)).toEqual(ids);
    const links = (await client.query(`select g.id,l.account_id,g.scopes from app_private.guardian_links g
      join app_private.learners l on g.learner_id=l.id where guardian_account_id=$1 and revoked_at is null order by l.account_id`, [fixtureId('guardian_a')])).rows;
    expect(links.map(l => l.account_id)).toEqual(['learner_a', 'learner_b'].map(fixtureId).sort());
    for (const link of links) expect([...link.scopes].sort()).toEqual(['booking', 'materials', 'notifications', 'payments', 'profile']);
    const counts = (await client.query(`select (select count(*) from auth.users) identities,
      (select count(*) from finance_private.customer_credit_lots) credits,
      (select count(*) from app_private.receipts) receipts,
      (select count(*) from app_private.package_purchases) purchases,
      (select count(*) from finance_private.ledger_transactions) journals,
      (select count(*) from app_private.outbox_jobs) messages,
      (select count(*) from app_private.outbox_jobs where provider_reference is not null) delivered`)).rows[0];
    const balances = (await client.query('select account_code,sum(signed_minor) as balance,count(*) as postings from finance_private.ledger_lines group by 1 order by 1')).rows;
    return { actors, links, counts, balances };
  }
  try {
    const before = await seed();
    expect(await seed()).toEqual(before);
    const { input, expected } = fixtures.scenarios.find(s => s.id === 'SCN-LEDGER')!;
    if (!input || !expected) throw new Error('Missing ledger fixture');
    const target = expected;
    const receipt = input.package_purchase_and_receipt_minor!;
    const earned = receipt * input.package_consumed_credit_quanta! / input.package_grant_credit_quanta!;
    const charge = input.private_session_charge_minor!;
    const cash = input.private_session_settled_receipt_minor!;
    const fee = input.approved_tutor_earning_minor!;
    const payout = input.settled_tutor_payout_minor!;
    const expense = input.paid_marketing_expense_minor!;
    const postings = {
      package: { channel_cash: receipt, deferred_package_obligation: -receipt },
      consume: { deferred_package_obligation: earned, tuition_revenue: -earned },
      private: { channel_cash: cash, tuition_revenue: -charge, unapplied_customer_funds: charge - cash },
      earning: { tutor_expense: fee, tutor_payable: -fee },
      payout: { tutor_payable: payout, channel_cash: -payout },
      marketing: { operating_expense: expense, channel_cash: -expense },
    };
    async function journal() {
      const keys = [];
      for (const [name, amounts] of Object.entries(postings)) {
        const key = `SCN-LEDGER:${name}`;
        const lines = Object.entries(amounts).map(([account_code, signed_minor]) => ({ account_code, signed_minor }));
        await client.query(`select finance_private.finance_post_balanced($1,'synthetic_ledger',$2,'EGP',
          '2026-01-01T12:00:00Z',$3,$4)`, [key, fixtureId(key), JSON.stringify(lines), { command_id: fixtureId(`command:${key}`) }]);
        keys.push(key);
      }
      await client.query('set constraints all immediate');
      const rows = (await client.query(`select t.id,t.source_id,t.request_hash,l.account_code,l.signed_minor::int amount
        from finance_private.ledger_transactions t join finance_private.ledger_lines l on t.id=l.transaction_id
        where t.source_posting_key=any($1) order by t.source_id,l.account_code`, [keys])).rows;
      expect(new Set(rows.map(r => r.id)).size).toBe(keys.length);
      const sum = (code: string) => rows.filter(r => r.account_code === code).reduce((total, row) => total + row.amount, 0);
      expect(sum('channel_cash')).toBe(target.cash_balance_minor);
      expect(-sum('tutor_payable')).toBe(target.tutor_payable_minor);
      expect(-sum('unapplied_customer_funds')).toBe(target.customer_credit_liability_minor);
      expect(-sum('deferred_package_obligation')).toBe(target.package_contract_liability_minor);
      return rows;
    }
    await client.query('begin');
    const first = await journal();
    expect(await journal()).toEqual(first);
    await client.query('rollback');
    await client.query('begin');
    const canonical = (rows: typeof first) => rows.map(r => [r.source_id, r.request_hash, r.account_code, r.amount]);
    expect(canonical(await journal())).toEqual(canonical(first));
  } finally {
    await client.query('rollback');
    await client.end();
  }
}, 270_000);