import { writeFileSync } from 'node:fs';
import { relative } from 'node:path';
import type { Reporter, TestCase, TestResult, TestStep, FullResult } from '@playwright/test/reporter';

function count(steps: TestStep[]): number {
  return steps.reduce((n, s) => n + (s.category === 'expect' && !s.error && !s.annotations?.some(a => a.type === 'skip') ? 1 : 0) + count(s.steps), 0);
}

export default class AcceptanceReporter implements Reporter {
  private rows: object[] = [];
  onTestEnd(test: TestCase, result: TestResult) {
    this.rows.push({ file: relative(process.cwd(), test.location.file).replaceAll('\\', '/'),
      title: test.title, project: test.parent.project()?.name, status: result.status,
      assertions: count(result.steps), retry: result.retry });
  }
  onEnd(result: FullResult) {
    const target = process.env.P0_BROWSER_REPORT;
    if (!target) throw new Error('P0_BROWSER_REPORT required');
    writeFileSync(target, JSON.stringify({ status: result.status, rows: this.rows }), { flag: 'wx' });
  }
}
