import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { adminDatabase } from '../../tests/helpers/supabase';
import { correlate, type Plan, type Row } from './p0-match';

// Run inside the disposable project, not against a hosted database. A group has one
// execution window; reusing or supplying an earlier runner report is not supported.
const group = process.argv[2];
if (!['recovery', 'domain', 'browser', 'p1'].includes(group)) throw Error('Expected recovery, domain, browser or p1');
const milestone = group === 'p1';
const mapPath = milestone ? 'tools/evidence/p1-map.json' : 'tools/evidence/p0-map.json';
const load = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
const hash = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const git_commit = git('rev-parse', 'HEAD');
const clean_worktree = !git('status', '--porcelain');
const run_id = randomUUID();
const dir = resolve('.local', milestone ? 'p1' : 'p0', run_id);
mkdirSync(dir, { recursive: true });
const map = load(mapPath) as Record<string, Plan>;
const cases: { id: string; priority: string; layer: string; supporting_layers: string[] }[] = load('fixtures/acceptance-cases.json').cases;
const selection = cases.filter(c => {
  const plan = map[c.id];
  if (!plan || c.priority !== (milestone ? 'P1' : 'P0')) return false;
  if (milestone) return true;
  const files = plan.checks.map(check => check.file);
  return group === (files.some(f => f.startsWith('tools/')) ? 'recovery' : files.some(f => f.startsWith('tests/e2e/')) ? 'browser' : 'domain');
});
if (!selection.length) throw Error('Empty acceptance group');
if (milestone && selection.length !== Object.keys(map).length) throw Error('Unknown or misclassified P1 case');
const files = [...new Set(selection.flatMap(c => map[c.id].checks.map(check => check.file)))];
if (files.some(file => !/^(?:tests\/(?:unit|integration|e2e)|tools\/evidence)\/[\w.-]+\.(test|spec)\.ts$/.test(file))) throw Error('Invalid test path');
const inputs = [...files, mapPath, 'tools/evidence/p0-match.ts', 'tools/evidence/record-p0.ts',
  'tools/evidence/count-assertions.ts', 'tools/evidence/financial.config.ts', 'tools/evidence/p0-reporter.ts',
  'tools/evidence/p0-recovery.config.ts', 'vitest.config.ts', 'playwright.config.ts', 'pnpm-lock.yaml', 'fixtures/acceptance-cases.json'];
const hashes = Object.fromEntries(inputs.map(file => [file, hash(file)]));
const migration = async () => {
  const db = await adminDatabase();
  try {
    const { rows: [row] } = await db.query('select max(version) as version from supabase_migrations.schema_migrations');
    if (!/^\d{14}$/.test(row.version)) throw Error('Missing applied migration');
    return String(row.version);
  } finally { await db.end(); }
};
const environment = 'isolated-local-supabase';
const provider_mode = 'fake';
const database_migration_version = await migration();
const target = { environment, provider_mode, database_migration_version };
const require = createRequire(import.meta.url);
const rows: Row[] = [];
const stages: { name: string; exit: number; tests: number; report_sha256?: string }[] = [];
const started_at = new Date().toISOString();
let exit_code = 0;
try {
  for (const [name, prefix] of [['restore', 'tools/'], ['vitest', 'tests/integration/'], ['playwright', 'tests/e2e/']]) {
    const subset = files.filter(f => f.startsWith(prefix) || (name === 'vitest' && f.startsWith('tests/unit/')));
    if (!subset.length) continue;
    const report = join(dir, name + '.json');
    const browser = name === 'playwright';
    const cli = browser ? join(dirname(require.resolve('@playwright/test/package.json')), 'cli.js') : join(dirname(require.resolve('vitest/package.json')), 'vitest.mjs');
    const args = browser ? ['test', ...subset, '--workers=1', '--trace=off', '--reporter=list,./tools/evidence/p0-reporter.ts'] :
      ['run', ...subset, '--config', name === 'restore' ? 'tools/evidence/p0-recovery.config.ts' : 'tools/evidence/financial.config.ts', '--reporter=default', '--reporter=json', `--outputFile.json=${report}`];
    const result = spawnSync(process.execPath, [cli, ...args], { stdio: 'inherit', env: { ...process.env, P0_BROWSER_REPORT: report } });
    const stage = { name, exit: result.status ?? 1, tests: 0, report_sha256: undefined as string | undefined };
    stages.push(stage);
    if (stage.exit !== 0) exit_code = stage.exit;
    const data = load(report);
    stage.report_sha256 = hash(report);
    const start = rows.length;
    if (browser) {
      if (data.status !== 'passed') exit_code = 1;
      rows.push(...data.rows);
    } else {
      if (!data.success) exit_code = 1;
      for (const suite of data.testResults) for (const test of suite.assertionResults) {
        rows.push({ file: relative(process.cwd(), suite.name).replaceAll('\\', '/'), title: test.title,
          status: test.status, assertions: test.meta?.acceptanceAssertions ?? 0 });
      }
    }
    stage.tests = rows.length - start;
    if (!stage.tests || rows.some(row => row.status !== 'passed' || row.retry)) exit_code = 1;
  }
  if (await migration() !== database_migration_version || git('rev-parse', 'HEAD') !== git_commit ||
    inputs.some(file => hash(file) !== hashes[file])) throw Error('Execution inputs changed');
} catch {
  console.error('Incomplete run or changed inputs; no passes eligible.');
  exit_code = 1;
}
const test_results = selection.map(c => {
  const plan = map[c.id];
  const required = [c.layer, ...c.supporting_layers];
  const result = correlate(plan, required, rows);
  const test_file = plan.checks[0].file;
  const checks = rows.filter(r => plan.checks.some(check => check.file === r.file && check.title === r.title));
  if (!new RegExp(`\\b${c.id}\\b`).test(readFileSync(test_file, 'utf8'))) result.reasons.push('missing source identity');
  const status = exit_code ? 'failed' : result.reasons.length ? 'blocked' : 'passed';
  if (status !== 'passed') console.log(c.id, status, result.reasons);
  return { case_id: c.id, test_file, status, assertion_count: result.assertion_count,
    layers: status === 'passed' ? required.map(layer => ({ layer, ...target })) : [], checks, reasons: result.reasons, gap: plan.gap || undefined };
});
const artifact = { schema_version: 1, run_id, git_commit, clean_worktree, ...target, started_at,
  finished_at: new Date().toISOString(), test_command: `pnpm exec tsx tools/evidence/record-p0.ts ${group}`,
  exit_code, stages, source_sha256: hashes, test_results };
const output = 'docs/evidence/acceptance';
mkdirSync(output, { recursive: true });
const filename = `${output}/${run_id}.json`;
writeFileSync(filename, JSON.stringify(artifact, null, 2) + '\n', { flag: 'wx' });
console.log(filename, hash(filename), 'eligible', test_results.filter(r => r.status === 'passed').length, 'of', selection.length);
// P0 acceptance is checked at assembly. The standalone milestone has no later gate.
process.exitCode = exit_code || Number(milestone && test_results.some(row => row.status !== 'passed'));
