// Offline, unsigned assembler for the exact-build manifest that release-approval-sign.ts takes as --report.
// Run from the reviewed workspace root. It reads recorded runs only; it never executes tests or changes evidence.
//   tsx tools/evidence/assemble-release.ts <40-hex commit> <new output.json> <recovery> <domain> <browser> <financial>
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateEvidenceManifest } from '../validate-evidence';
import { correlate, type Plan, type Row } from './p0-match';

type Case = { id: string; priority: string; execution_status: string; layer: string; supporting_layers: string[]; test_file: string };
type Result = {
  case_id: string; test_file: string; status: string; assertion_count: number; layers: { layer: string }[];
  reasons?: string[]; gap?: unknown; checks?: Row[];
  vitest_results?: { title: string; status: string; assertion_count: number }[];
};
type Run = {
  schema_version: number; run_id: string; test_command: string; git_commit: string; clean_worktree: boolean; environment: string;
  started_at: string; finished_at: string; exit_code: number; provider_mode: string; database_migration_version: string;
  source_sha256?: Record<string, string>; test_results: Result[];
};

const GROUPS = ['recovery', 'domain', 'browser', 'financial'] as const;
const COUNTS = { recovery: 2, domain: 92, browser: 7, financial: 4 };
const SHARED = 'GT-1317';
const FINANCIAL = [SHARED, 'GT-1403', 'GT-1405', 'GT-1510'];
const MAP = 'tools/evidence/p0-map.json';
const CATALOGUE = 'fixtures/acceptance-cases.json';
const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
export const P0_SHA256 = '2bfd5f2ddcc4845013a7c3a82fb43124397b0a22fe562c340c8c7fb1c1710e8a'; // must equal src/server/release-approval.ts

/** Historical catalogues can pass this check. Only the four-run assembly is a release report. */
export function assertReleasable(manifest: { cases: Pick<Case, 'id' | 'priority' | 'execution_status'>[] }, rootDir: string, release = false) {
  const validation = validateEvidenceManifest(manifest, { rootDir, release });
  const p0 = manifest.cases.filter(c => c.priority === 'P0');
  const notPassed = p0.filter(c => c.execution_status !== 'passed').map(c => `${c.id}:${c.execution_status}`);
  if (notPassed.length) throw new Error(`Refusing to sign: P0 not passed (${notPassed.join(', ')}).`);
  if (!validation.valid) throw new Error(`Evidence is invalid: ${validation.errors.length} error(s).`);
  if (p0.length !== 104) throw new Error(`Expected 104 P0 cases, found ${p0.length}.`);
  if (sha256(p0.map(c => c.id).sort().join('\n')) !== P0_SHA256) throw new Error('P0 scope changed; review the pinned hash first.');
  return p0.length;
}

function read(root: string, path: string) {
  const file = join(root, path);
  const stat = statSync(file);
  if (realpathSync(file) !== file || !stat.isFile() || stat.size > 20 * 1024 * 1024) throw new Error(`Unsafe input file: ${path}`);
  return readFileSync(file);
}

/** Same selection rule as record-p0.ts. */
function groupOf(plan: Plan) {
  const files = plan.checks.map(check => check.file);
  return files.some(f => f.startsWith('tools/')) ? 'recovery' : files.some(f => f.startsWith('tests/e2e/')) ? 'browser' : 'domain';
}

function assertResult(name: string, c: Case, plan: Plan | null, row: Result) {
  const required = [c.layer, ...c.supporting_layers];
  let valid = row.status === 'passed' && row.test_file === (plan ? plan.checks[0].file : c.test_file) &&
    JSON.stringify(row.layers.map(l => l.layer)) === JSON.stringify(required);
  if (plan) {
    const checks = row.checks ?? [];
    const observed = correlate(plan, required, checks);
    valid &&= row.reasons?.length === 0 && !row.gap && observed.status === 'passed' &&
      observed.assertion_count === row.assertion_count && row.test_file === c.test_file;
  } else {
    const tests = row.vitest_results ?? [];
    valid &&= c.supporting_layers.length === 0 && tests.length === 1 && tests[0].title.startsWith(`${c.id} `) &&
      tests[0].status === 'passed' && tests[0].assertion_count > 0 && tests[0].assertion_count === row.assertion_count;
  }
  if (!valid) throw new Error(`${name} ${c.id} is not a complete passing result.`);
}

export function assembleRelease(rootDir: string, commit: string, runIds: string[]) {
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error('A full lowercase 40-character commit is required.');
  if (runIds.length !== 4 || new Set(runIds).size !== 4 ||
      runIds.some(id => !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id))) {
    throw new Error('Give four distinct lowercase run UUIDs: recovery, domain, browser, financial.');
  }
  const root = realpathSync(resolve(rootDir));
  const inputs = { [MAP]: read(root, MAP).toString('utf8'), [CATALOGUE]: read(root, CATALOGUE).toString('utf8') };
  const map = JSON.parse(inputs[MAP]) as Record<string, Plan>;
  const p0 = (JSON.parse(inputs[CATALOGUE]) as { cases: Case[] }).cases.filter(c => c.priority === 'P0');
  if (FINANCIAL.filter(id => Object.hasOwn(map, id)).join() !== SHARED) throw new Error(`Only ${SHARED} may be both mapped and financial.`);

  const release = (c: Case, row: Result, run: Run, artifact_path: string, artifact_sha256: string) => ({
    ...c, test_file: row.test_file, execution_status: 'passed',
    execution_evidence: {
      run_id: run.run_id, test_command: run.test_command, git_commit: run.git_commit, environment: run.environment,
      started_at: run.started_at, finished_at: run.finished_at, exit_code: run.exit_code, provider_mode: run.provider_mode,
      database_migration_version: run.database_migration_version, artifact_path, artifact_sha256,
    },
  });
  type ReleaseCase = ReturnType<typeof release>;
  const mapped = new Map<string, ReleaseCase>();
  const financial = new Map<string, ReleaseCase>();
  let migration: string | undefined;

  const artifacts = GROUPS.map((group, index) => {
    const path = `docs/evidence/acceptance/${runIds[index]}.json`;
    const bytes = read(root, path);
    const digest = sha256(bytes);
    const run = JSON.parse(bytes.toString('utf8')) as Run;
    if (run.schema_version !== 1 || run.run_id !== runIds[index] || run.git_commit !== commit || run.clean_worktree !== true ||
        run.exit_code !== 0 || !Array.isArray(run.test_results)) {
      throw new Error(`The ${group} run is not a clean, successful run of the requested commit.`);
    }
    migration ??= run.database_migration_version;
    if (!/^\d{14}$/.test(migration) || run.database_migration_version !== migration) {
      throw new Error(`The ${group} run does not share one applied migration.`);
    }
    if (group !== 'financial') for (const [file, text] of Object.entries(inputs)) {
      // The recorder hashed its own checkout, which may differ from this one only in line endings.
      const lf = text.replace(/\r\n/g, '\n');
      if (![lf, lf.replace(/\n/g, '\r\n')].map(sha256).includes(run.source_sha256?.[file] ?? '')) {
        throw new Error(`The ${group} run used a different ${file}.`);
      }
    }
    const selected = p0.filter(c => group === 'financial' ? FINANCIAL.includes(c.id) : Object.hasOwn(map, c.id) && groupOf(map[c.id]) === group);
    const ids = (values: string[]) => values.sort().join();
    if (selected.length !== COUNTS[group] || ids(selected.map(c => c.id)) !== ids(run.test_results.map(row => row.case_id))) {
      throw new Error(`The ${group} cases do not match its ${COUNTS[group]} required cases exactly.`);
    }
    for (const c of selected) {
      const row = run.test_results.find(r => r.case_id === c.id)!;
      assertResult(group, c, group === 'financial' ? null : map[c.id], row);
      (group === 'financial' ? financial : mapped).set(c.id, release(c, row, run, path, digest));
    }
    return { group, run_id: run.run_id, path, sha256: digest, cases: selected.length };
  });

  // The financial run supplies the published row. Validate the other observation independently too.
  const cases = p0.map(c => {
    const found = financial.get(c.id) ?? mapped.get(c.id);
    if (!found) throw new Error(`No run covers ${c.id}.`);
    return found;
  });
  const overlap = mapped.get(SHARED);
  if (!overlap || !financial.has(SHARED) ||
      !validateEvidenceManifest({ cases: [overlap] }, { rootDir: root, release: true }).valid) {
    throw new Error(`Invalid second observation of ${SHARED}.`);
  }
  assertReleasable({ cases }, root, true);
  return { cases, schema_version: 1, git_commit: commit, database_migration_version: migration, artifacts };
}

export function releaseBytes(rootDir: string, commit: string, runIds: string[]) {
  return Buffer.from(JSON.stringify(assembleRelease(rootDir, commit, runIds), null, 2) + '\n', 'utf8');
}

export function assembleReleaseCli(args: string[], rootDir: string) {
  if (args.length !== 6) throw new Error('Usage: assemble-release.ts <commit> <new output.json> <recovery> <domain> <browser> <financial>');
  const [commit, output, ...runIds] = args;
  const bytes = releaseBytes(rootDir, commit, runIds);
  writeFileSync(resolve(output), bytes, { flag: 'wx' });
  console.log(resolve(output), sha256(bytes));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { assembleReleaseCli(process.argv.slice(2), resolve('.')); }
  catch (error) { console.error(error instanceof Error ? error.message : 'Assembly failed'); process.exitCode = 1; }
}