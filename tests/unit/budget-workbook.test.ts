import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';
import { MarketingBudget } from '@/components/workflow-import/marketing-budget';
import { instructorBreakdown } from '@/modules/workflow-import/instructor-breakdown';
import { reportedMarketingSpend } from '@/modules/workflow-import/marketing-budget';
import type { WorkflowOperationsRecord as Row, WorkflowOperationsSection as Section } from '@/modules/workflow-import/operational-model';

const { rpc, operations } = vi.hoisted(() => ({ rpc: vi.fn(), operations: vi.fn() }));
vi.mock('@/server/supabase', () => ({ serverSupabase: async () => ({ rpc }) }));
vi.mock('@/server/site-language', () => ({ getSiteLanguage: async () => 'en' }));
vi.mock('@/app/admin/finance/budget-action', () => ({ saveMarketingLimit: vi.fn() }));
vi.mock('@/modules/workflow-import/operational-queries', () => ({ getWorkflowOperations: operations }));

const money = (key: string, value: number | null) => ({ key, label: key, type: 'money' as const, value });
function expense(n: number, value: number | null, title = 'Ads', status = 'Paid'): Row {
  return {
    id: `d3c78931-96e2-4d52-9860-${String(n).padStart(12, '0')}`, source_row: n, source_table: 'marketing',
    title, subtitle: '', reported_status: status, date: null, fields: [money('amount_minor', value)],
    issues: [], actions: [], review: { version: 1, state: 'linked', can_review: false },
    links: { learner_id: null, tutor_id: null, occurrence_id: null, package_id: null },
  };
}
const section = (key: Section['key'], records: Row[]): Section => ({ key, title: key, description: '', metrics: [], records });

async function render(limits: unknown, notice?: string) {
  rpc.mockResolvedValueOnce({ data: limits, error: null });
  operations.mockResolvedValueOnce({ enabled: true, role: 'owner', sections: [
    section('campaigns', [expense(2, 1000), expense(3, 2000, 'Ads', 'Pending')]),
    section('finance', [{ ...expense(4, 99999), source_table: 'balances' }]),
  ] });
  return renderToStaticMarkup(await MarketingBudget({ notice }));
}

test('owner sees a planning comparison only against paid and pending workbook expenses', async () => {
  const html = await render({ Ads: { version: 3, limit_minor: 12050 } }, 'conflict');
  expect(html).toContain('not a bank posting');
  expect(html).toContain('Review the latest limit');
  expect(html).toContain('90.50');
  expect(html).toContain('24.89%');
  expect(html).not.toContain('999.99');
  expect(html).toContain('name="version" value="3"');
});

test('zero can be over budget; clearing retains the revision, not the overrun or a percentage', async () => {
  const zero = await render({ Ads: { version: 4, limit_minor: 0 } });
  expect(zero).toContain('Over budget');
  expect(zero).not.toContain('%');
  const cleared = await render({ Ads: { version: 5, limit_minor: null } });
  expect(cleared).not.toContain('Over budget');
  expect(cleared).toContain('name="version" value="5"');
  expect(cleared).not.toContain('%');
});

test('does not claim a write failed definitively when the save is unconfirmed', async () => {
  const html = await render({}, 'failed');
  expect(html).toContain('Could not confirm the save');
});

test('no editable limits without an owner or a valid revision', async () => {
  expect(await render(null)).toBe('');
  expect(await render({ Ads: { version: 2147483648, limit_minor: 10 } })).toContain('Marketing budget unavailable');
});

test('preserves signed minor units beyond safe aggregate size and excludes unrelated or malformed rows', () => {
  const { totals, excluded } = reportedMarketingSpend([
    expense(2, Number.MAX_SAFE_INTEGER), expense(3, 2, ' ads '), expense(4, -1, 'ADS', ' Pending '),
    expense(5, 0, 'Collab'), expense(6, null), expense(7, 0.5), expense(8, 20, 'Other'),
    expense(9, 500, 'Ads', 'Unknown'), { ...expense(10, 333), source_table: 'distributions' },
  ]);
  expect(totals).toEqual([
    { category: 'Ads', paid: 9007199254740993n, pending: -1n },
    { category: 'Graphic Designer', paid: 0n, pending: 0n },
    { category: 'Collab', paid: 0n, pending: 0n },
    { category: 'UGC', paid: 0n, pending: 0n },
  ]);
  expect(excluded).toBe(4);
});

test('blank or ambiguous tutor labels cannot receive reported session fees, even with operational links', () => {
  const tutor = (n: number, name: string): Row => ({ ...expense(n, null, name), source_table: 'tutors', fields: [] });
  const session = (n: number, name: string | null): Row => ({
    ...expense(n, null), source_table: 'sessions', reported_status: 'Completed',
    fields: [{ key: 'tutor', label: 'Tutor', type: 'text', value: name }, money('tutor_fee_paid_minor', 100)],
  });
  const missing = session(5, null);
  missing.links.tutor_id = tutor(2, ' ').id;
  const result = instructorBreakdown([
    section('team', [tutor(2, ' '), tutor(3, 'Test Tutor'), tutor(4, 'test tutor ')]),
    section('sessions', [missing, session(6, 'Test Tutor')]),
  ]);
  expect(result.unmatched).toBe(2);
  expect(result.rows.map(row => row.paid)).toEqual(['0', '0', '0']);
});

test('only typed session money contributes to reported fees, without netting prepaid against owed', () => {
  const tutor: Row = {
    ...expense(2, null, 'Test Tutor'), source_table: 'tutors',
    fields: [{ ...money('tutor_rate_minor', 14000), type: 'number' }],
  };
  const session: Row = {
    ...expense(3, null), source_table: 'sessions', reported_status: 'Completed',
    fields: [
      { key: 'tutor', label: 'Tutor', type: 'text', value: 'test tutor ' },
      { key: 'billing', label: 'Billing', type: 'text', value: 'Package' },
      money('tutor_fee_due_minor', 1501), money('tutor_fee_paid_minor', 1000), money('tutor_fee_balance_minor', 501),
    ],
  };
  const advance: Row = { ...expense(4, null), source_table: 'sessions', fields: [
    session.fields[0], { ...money('tutor_fee_due_minor', 5000), type: 'number' },
    money('tutor_fee_paid_minor', 1), money('tutor_fee_balance_minor', -1),
  ] };
  const result = instructorBreakdown([
    section('team', [tutor]), section('sessions', [session, advance, { ...session, source_table: 'packages' }]),
    section('tutor_pay', [session]),
  ]);
  expect(result.rows).toEqual([
    { name: 'Test Tutor', rate: null, done: 1, earned: '1501', paid: '1001', owed: '501', prepaid: '1' },
  ]);
});
