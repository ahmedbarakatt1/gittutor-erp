import { expect, test } from 'vitest';
import { correlate } from '../../tools/evidence/p0-match';

const file = 'tests/e2e/sample.spec.ts';
const title = 'sample workflow';
const plan = { gap: '', checks: [{ file, title, layers: ['e2e'] }] };
const rows = ['desktop', 'mobile'].map(project => ({ project, file, title, assertions: 2, status: 'passed', retry: 0 }));

test('acceptance evidence requires all configured projects and exactly one clean result per check', () => {
  expect(correlate(plan, ['e2e'], rows).assertion_count).toBe(4);
  for (const bad of [rows.slice(1), [...rows, rows[0]], ...[
    { assertions: 0 }, { assertions: -1 }, { status: 'skipped' }, { status: 'failed' }, { retry: 1 },
    { title: 'unrelated workflow' }, { title: title + ' unrelated' }, { file: '../' + file },
  ].map(patch => [rows[0], { ...rows[1], ...patch }])]) {
    expect(correlate(plan, ['e2e'], bad).status).toBe('blocked');
  }
  expect(correlate(plan, ['e2e', 'sql_integration'], rows).status).toBe('blocked');
  for (const projects of [[], ['desktop'], ['mobile', 'mobile'], ['desktop', 'mobile', 'mobile']]) {
    expect(correlate({ checks: [{ ...plan.checks[0], projects }] }, ['e2e'], rows).status).toBe('blocked');
  }
  expect(correlate(plan, [], rows).status).toBe('blocked');
  expect(correlate(plan, ['e2e'], [...rows, { ...rows[0], project: 'other', status: 'failed' }]).status).toBe('blocked');
  expect(correlate({ ...plan, gap: 'missing precondition' }, ['e2e'], rows).status).toBe('blocked');
  expect(correlate({ ...plan, checks: [...plan.checks, ...plan.checks] }, ['e2e'], rows).status).toBe('blocked');
  expect(correlate({ ...plan, checks: [{ file, title, layers: ['sql_integration'] }] }, ['sql_integration'], rows).status).toBe('blocked');
});
