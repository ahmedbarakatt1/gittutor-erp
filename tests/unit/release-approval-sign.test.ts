import { createHash, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, expect, test } from 'vitest';
import { assertReleaseApproval } from '../../src/server/release-approval';
import { parseServerConfig } from '../../src/server/config';
import { assembleRelease, assembleReleaseCli } from '../../tools/evidence/assemble-release';
import { assertReleasable, buildApproval, composeApproval, prepareApproval, signApproval } from '../../tools/release-approval-sign';

const commit = 'c'.repeat(40);
const app = 'https://app.example.invalid';
const database = 'https://project.example.invalid';
const adapters = { email: 'mailjet', whatsapp: 'manual', file_scan: 'clamav', payments: 'manual', request_drive: 'disabled' };
const digest = (c: string) => c.repeat(64);
const base = {
  APP_ENV: 'production', FILE_SCAN_ADAPTER: 'clamav', FILE_SCAN_URL: 'tcp://127.0.0.1:3310', APP_BASE_URL: app,
  NEXT_PUBLIC_SUPABASE_URL: database, NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test', SUPABASE_SECRET_KEY: 'synthetic-test-only',
  WORKER_DATABASE_URL: 'postgresql://x:***@db.example.invalid/postgres', SECRET_ENCRYPTION_KEY: 'a'.repeat(64),
  EMAIL_ADAPTER: 'mailjet', EMAIL_FROM: 'qa@example.invalid', MAILJET_API_KEY: 'synthetic-key-only', MAILJET_SECRET_KEY: 'synthetic-secret-only',
  WHATSAPP_ADAPTER: 'manual', PAYMENT_RECONCILIATION_ADAPTER: 'manual',
};
const catalogue = JSON.parse(readFileSync('fixtures/acceptance-cases.json', 'utf8')) as { cases: { id: string; priority: string; execution_status: string }[] };
const inputs = { commit, app, database, adapters, reportSha256: digest('a'), emailEvidenceSha256: digest('b'), scanEvidenceSha256: digest('d') };

test('the offline signer produces an approval the production verifier accepts and rejects once altered', () => {
  const approval = composeApproval({ ...inputs, p0Passed: 104 });
  const { privateKey } = generateKeyPairSync('ed25519');
  const out = signApproval(approval, privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
  const env = { ...base, ...out, RELEASE_COMMIT: commit };
  expect(() => assertReleaseApproval(parseServerConfig(env), env)).not.toThrow();
  for (const patch of [{ RELEASE_COMMIT: 'd'.repeat(40) }, { RELEASE_APPROVAL_SIGNATURE: Buffer.alloc(64).toString('base64') }, { RELEASE_APPROVAL: '' }]) {
    const tampered = { ...env, ...patch };
    expect(() => assertReleaseApproval(parseServerConfig(tampered), tampered)).toThrow('Production release approval required');
  }
});

test('the signer refuses while any P0 case is not passed and for fake providers or oversized lifetimes', () => {
  const blocked = { cases: catalogue.cases.map(c => c.id === 'GT-1317' ? { ...c, execution_status: 'blocked' } : c) };
  expect(() => buildApproval({ ...inputs, rootDir: '.', manifest: blocked })).toThrow(/P0 not passed|GT-1317/);
  expect(() => composeApproval({ ...inputs, p0Passed: 104, adapters: { ...adapters, email: 'fake' } })).toThrow('Fake providers');
  expect(() => composeApproval({ ...inputs, p0Passed: 104, hours: 500 })).toThrow('between 1 and 168');
  // The committed catalogue is releasable only while all 104 P0 cases hold valid evidence.
  expect(assertReleasable(catalogue, '.')).toBe(104);
});

// Fabricated run records in a throwaway workspace. They exercise the gate only and say nothing about
// whether the committed catalogue's evidence is fresh.
const workspaces: string[] = [];
afterAll(() => { for (const dir of workspaces) rmSync(dir, { recursive: true, force: true }); });
function syntheticRelease(commitFor: (index: number) => string = () => commit, clean = true, blocked = false) {
  const rootDir = mkdtempSync(join(tmpdir(), 'gt-approval-'));
  workspaces.push(rootDir);
  const p0 = catalogue.cases.filter(c => c.priority === 'P0').map((c, i) => ({ id: c.id, priority: 'P0', git_commit: commitFor(i) }));
  // An unrelated older run is out of scope. A blocked sibling in the P0 run disqualifies that run.
  const rows = [...p0, { id: 'GT-9999', priority: 'P1', git_commit: blocked ? commit : 'e'.repeat(40) }];
  writeFileSync(join(rootDir, 'synthetic.test.ts'), rows.map(row => row.id).join('\n'));
  const evidence = new Map([...new Set(rows.map(row => row.git_commit))].map(git_commit => {
    const run = {
      run_id: 'synthetic', test_command: 'synthetic', git_commit, environment: 'test',
      started_at: '2026-01-01T00:00:00Z', finished_at: '2026-01-01T00:00:01Z', exit_code: 0,
      provider_mode: 'none', database_migration_version: null,
    };
    const artifact = JSON.stringify({ schema_version: 1, ...run, clean_worktree: clean, test_results: rows.filter(row => row.git_commit === git_commit).map(row => ({
      case_id: row.id, test_file: 'synthetic.test.ts', status: blocked && row.priority === 'P1' ? 'blocked' : 'passed', assertion_count: 1,
      layers: [{ layer: 'unit', environment: 'test', provider_mode: 'none', database_migration_version: null }],
    })) });
    writeFileSync(join(rootDir, `${git_commit}.json`), artifact);
    return [git_commit, { ...run, artifact_path: `${git_commit}.json`, artifact_sha256: createHash('sha256').update(artifact).digest('hex') }] as const;
  }));
  const manifest = { cases: rows.map(({ id, priority, git_commit }) => ({
    id, priority, execution_status: blocked && priority === 'P1' ? 'blocked' : 'passed', implementation_status: 'implemented', test_file: 'synthetic.test.ts',
    layer: 'unit', supporting_layers: [], execution_evidence: evidence.get(git_commit),
  })) };
  mkdirSync(join(rootDir, 'fixtures'));
  writeFileSync(join(rootDir, 'fixtures', 'acceptance-cases.json'), JSON.stringify(manifest));
  return { rootDir, manifest };
}

test('approvals for WhatsApp Cloud and request Drive bind their pilots and satisfy the production verifier', () => {
  const selected = { ...adapters, whatsapp: 'cloud', request_drive: 'google' };
  const approval = composeApproval({ ...inputs, adapters: selected, p0Passed: 104, whatsappEvidenceSha256: digest('e'), driveEvidenceSha256: digest('f') });
  expect(approval.pilots).toEqual({ email: digest('b'), file_scan: digest('d'), whatsapp: digest('e'), request_drive: digest('f') });
  const { privateKey } = generateKeyPairSync('ed25519');
  const env = {
    ...base, ...signApproval(approval, privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()), RELEASE_COMMIT: commit,
    WHATSAPP_ADAPTER: 'cloud', WHATSAPP_BUSINESS_ACCOUNT_ID: '1', WHATSAPP_PHONE_NUMBER_ID: '2', WHATSAPP_ACCESS_TOKEN: 'synthetic',
    WHATSAPP_APP_SECRET: 'synthetic', WHATSAPP_VERIFY_TOKEN: 'synthetic',
    REQUEST_DRIVE_ADAPTER: 'google', GOOGLE_OAUTH_CLIENT_ID: 'synthetic', GOOGLE_OAUTH_CLIENT_SECRET: 'synthetic',
  };
  expect(() => assertReleaseApproval(parseServerConfig(env), env)).not.toThrow();
});

test('pilot evidence is required exactly for the selected optional providers', () => {
  const compose = (patch: object) => () => composeApproval({ ...inputs, p0Passed: 104, ...patch });
  expect(compose({ adapters: { ...adapters, whatsapp: 'cloud' } })).toThrow('whatsapp evidence');
  expect(compose({ adapters: { ...adapters, request_drive: 'google' } })).toThrow('request_drive evidence');
  expect(compose({})().pilots).toEqual({ email: digest('b'), file_scan: digest('d') });
  // A misspelled mode must not skip the evidence requirement.
  expect(compose({ adapters: { ...adapters, whatsapp: 'Cloud' } })).toThrow('whatsapp adapter');
  expect(compose({ adapters: { ...adapters, request_drive: 'enabled' } })).toThrow('request_drive adapter');
});

test('malformed or empty-content digests and lifetimes outside 1 to 168 hours are refused', () => {
  const selected = { ...inputs, p0Passed: 104, adapters: { ...adapters, whatsapp: 'cloud', request_drive: 'google' },
    whatsappEvidenceSha256: digest('e'), driveEvidenceSha256: digest('f') };
  const emptyDigest = createHash('sha256').update('').digest('hex');
  for (const field of ['reportSha256', 'emailEvidenceSha256', 'scanEvidenceSha256', 'whatsappEvidenceSha256', 'driveEvidenceSha256']) {
    for (const value of ['', 'a'.repeat(63), 'A'.repeat(64), 'g'.repeat(64), emptyDigest]) {
      expect(() => composeApproval({ ...selected, [field]: value }), `${field}=${value}`).toThrow('SHA-256');
    }
  }
  for (const hours of [-1, 0, 0.5, 168.5, 169, Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(() => composeApproval({ ...selected, hours }), `hours=${hours}`).toThrow('between 1 and 168');
  }
  for (const hours of [1, 168]) {
    const approval = composeApproval({ ...selected, hours });
    expect(approval.expires_at_ms - approval.issued_at_ms).toBe(hours * 3_600_000);
  }
});

test('the offline issuer rejects incomplete or unknown production adapter combinations', () => {
  for (const modes of [{ ...adapters, email: 'mailjett' }, { ...adapters, payments: 'automatic' },
    { ...adapters, file_scan: 'disabled' }, { ...adapters, calendar: 'google' }, { whatsapp: 'manual', request_drive: 'disabled' }] as Record<string, string>[]) {
    expect(() => composeApproval({ ...inputs, p0Passed: 104, adapters: modes })).toThrow(/adapter/);
  }
});

test('the signing path requires every P0 result to come from the approved commit', () => {
  const current = syntheticRelease();
  expect(buildApproval({ ...inputs, ...current }).release.passed).toBe(104);
  const mixed = syntheticRelease(i => i === 103 ? 'd'.repeat(40) : commit);
  const stale = syntheticRelease(() => 'd'.repeat(40));
  for (const release of [mixed, stale]) {
    // The standalone catalogue check still accepts valid historical evidence.
    expect(assertReleasable(release.manifest, release.rootDir)).toBe(104);
    expect(() => buildApproval({ ...inputs, ...release })).toThrow('exact approved commit');
  }
});

test('approval refuses dirty runs and reports that include a blocked result, even with passing P0 rows', () => {
  for (const release of [syntheticRelease(undefined, false), syntheticRelease(undefined, true, true)]) {
    expect(assertReleasable(release.manifest, release.rootDir)).toBe(104);
    expect(() => buildApproval({ ...inputs, ...release })).toThrow('Evidence is invalid');
  }
});

test('sign arguments demand non-empty evidence files only for selected providers', () => {
  const { rootDir } = syntheticRuns();
  const report = join(rootDir, 'unsigned.json');
  assembleReleaseCli([commit, report, ...runIds], rootDir);
  const file = (name: string, content: string) => { const path = join(rootDir, name); writeFileSync(path, content); return path; };
  const evidence = file('evidence.txt', 'synthetic pilot record');
  const args = (modes: object, extra: string[] = [], email = evidence) => ['sign', '--commit', commit, '--app', app, '--database', database,
    '--adapters', JSON.stringify({ ...adapters, ...modes }), '--report', report, '--email-evidence', email, '--scan-evidence', evidence, ...extra];
  expect(prepareApproval(args({}), rootDir).pilots).not.toHaveProperty('whatsapp');
  expect(() => prepareApproval(args({ whatsapp: 'cloud' }), rootDir)).toThrow('Missing --whatsapp-evidence');
  expect(() => prepareApproval(args({ request_drive: 'google' }), rootDir)).toThrow('Missing --drive-evidence');
  const hash = createHash('sha256').update('synthetic pilot record').digest('hex');
  expect(prepareApproval(args({ whatsapp: 'cloud', request_drive: 'google' }, ['--whatsapp-evidence', evidence, '--drive-evidence', evidence]), rootDir).pilots)
    .toEqual({ email: hash, file_scan: hash, whatsapp: hash, request_drive: hash });
  for (const blank of [file('empty.txt', ''), file('blank.txt', ' \n')]) {
    expect(() => prepareApproval(args({}, [], blank), rootDir)).toThrow('Evidence file is empty');
    expect(() => prepareApproval(args({ whatsapp: 'cloud' }, ['--whatsapp-evidence', blank]), rootDir)).toThrow('Evidence file is empty');
    expect(() => prepareApproval(args({ request_drive: 'google' }, ['--drive-evidence', blank]), rootDir)).toThrow('Evidence file is empty');
  }
});

test('the signed digest must belong to the validated release manifest, not an unrelated report', () => {
  const { rootDir } = syntheticRuns();
  const manifest = assembleRelease(rootDir, commit, runIds);
  const report = join(rootDir, 'release.json');
  const pilot = join(rootDir, 'pilot.txt');
  writeFileSync(pilot, 'synthetic pilot record');
  const args = ['sign', '--commit', commit, '--app', app, '--database', database, '--adapters', JSON.stringify(adapters),
    '--report', report, '--email-evidence', pilot, '--scan-evidence', pilot];
  writeFileSync(report, JSON.stringify({ cases: [] }));
  expect(() => prepareApproval(args, rootDir)).toThrow();
  writeFileSync(report, JSON.stringify(manifest, null, 2) + '\n');
  expect(prepareApproval(args, rootDir).release.sha256).toEqual(createHash('sha256').update(readFileSync(report)).digest('hex'));
  const cataloguePath = join(rootDir, 'fixtures', 'acceptance-cases.json');
  Object.assign(manifest.cases[0], { supporting_layers: ['sql_integration'] });
  writeFileSync(cataloguePath, JSON.stringify(manifest));
  expect(() => prepareApproval(args, rootDir)).toThrow(/layer/);
});

// Fabricated four-run release in a throwaway workspace, with its own map so no real evidence is involved.
const runIds = ['1', '2', '3', '4'].map(n => `${n.repeat(8)}-1111-4111-8111-${n.repeat(12)}`);
function syntheticRuns() {
  const { rootDir, manifest } = syntheticRelease();
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(rootDir, path)), { recursive: true });
    writeFileSync(join(rootDir, path), content);
  };
  const financial = ['GT-1317', 'GT-1403', 'GT-1405', 'GT-1510'];
  const others = manifest.cases.filter(c => c.priority === 'P0' && !financial.includes(c.id)).map(c => c.id);
  const mapped = [...others.slice(0, 2), 'GT-1317', ...others.slice(2)];
  const groups = [
    { ids: mapped.slice(0, 2), file: 'tools/evidence/p0-recovery.test.ts' },
    { ids: mapped.slice(2, 94), file: 'tests/unit/synthetic.test.ts' },
    { ids: mapped.slice(94), file: 'tests/e2e/synthetic.spec.ts' },
    { ids: financial, file: 'tests/unit/synthetic.test.ts' },
  ];
  const layers = ['recovery', 'unit', 'e2e', 'unit'];
  for (const c of manifest.cases) {
    const i = groups.findIndex(g => g.ids.includes(c.id));
    if (i >= 0) { c.layer = layers[i]; c.test_file = groups[i].file; }
  }
  write('fixtures/acceptance-cases.json', JSON.stringify(manifest));
  const mapPath = 'tools/evidence/p0-map.json';
  const cataloguePath = 'fixtures/acceptance-cases.json';
  write(mapPath, JSON.stringify(Object.fromEntries(groups.slice(0, 3).flatMap(({ ids, file }, i) =>
    ids.map(id => [id, { checks: [{ file, title: `${id} synthetic`, layers: [layers[i]] }] }])))));
  const source_sha256 = Object.fromEntries([mapPath, cataloguePath].map(path =>
    [path, createHash('sha256').update(readFileSync(join(rootDir, path))).digest('hex')]));
  const runs = groups.map(({ ids, file }, index) => {
    if (index < 3) write(file, (index === 1 ? [...ids, ...financial.slice(1)] : ids).join('\n'));
    const target = { environment: 'test', provider_mode: 'fake', database_migration_version: '20260101000000' };
    return {
      schema_version: 1, run_id: runIds[index], test_command: 'synthetic', git_commit: commit, clean_worktree: true, ...target,
      started_at: '2026-01-01T00:00:00Z', finished_at: '2026-01-01T00:00:01Z', exit_code: 0, source_sha256,
      test_results: ids.map(id => ({
        case_id: id, test_file: file, status: 'passed', assertion_count: index === 2 ? 2 : 1, layers: [{ layer: layers[index], ...target }],
        ...(index < 3
          ? { reasons: [] as string[], checks: (index === 2 ? ['desktop', 'mobile'] : ['default']).map(project => ({ file, title: `${id} synthetic`, project, status: 'passed', assertions: 1 })) }
          : { vitest_results: [{ title: `${id} synthetic`, status: 'passed', assertion_count: 1 }] }),
      })),
    };
  });
  const save = () => runs.forEach(run => write(`docs/evidence/acceptance/${run.run_id}.json`, JSON.stringify(run)));
  save();
  return { rootDir, runs, save };
}
type Runs = ReturnType<typeof syntheticRuns>['runs'];
const sharedRow = (runs: Runs, index: number) => runs[index].test_results.find(row => row.case_id === 'GT-1317')!;

test('the offline signing command requires the exact unsigned four-run output, not just passing rows', () => {
  const { rootDir } = syntheticRuns();
  const report = join(rootDir, 'release.json');
  const pilot = join(rootDir, 'pilot.txt');
  writeFileSync(pilot, 'synthetic pilot record');
  const args = ['sign', '--commit', commit, '--app', app, '--database', database, '--adapters', JSON.stringify(adapters),
    '--report', report, '--email-evidence', pilot, '--scan-evidence', pilot];
  const manifest = assembleRelease(rootDir, commit, runIds);
  for (const changed of [{ cases: manifest.cases }, { ...manifest, git_commit: 'd'.repeat(40) },
    { ...manifest, database_migration_version: '20260101000001' }, { ...manifest, artifacts: manifest.artifacts.slice(1) },
    { ...manifest, artifacts: manifest.artifacts.map(a => ({ ...a, sha256: digest('e') })) }]) {
    writeFileSync(report, JSON.stringify(changed, null, 2) + '\n');
    expect(() => prepareApproval(args, rootDir)).toThrow();
  }
  writeFileSync(report, JSON.stringify(manifest, null, 2) + '\n ');
  expect(() => prepareApproval(args, rootDir)).toThrow();
});

test('the assembler builds a signable 104-case manifest from four clean runs without changing its inputs', () => {
  const { rootDir } = syntheticRuns();
  const inputPaths = ['fixtures/acceptance-cases.json', ...runIds.map(id => `docs/evidence/acceptance/${id}.json`)].map(path => join(rootDir, path));
  const before = inputPaths.map(path => readFileSync(path, 'utf8'));
  const output = join(rootDir, 'release.json');
  assembleReleaseCli([commit, output, ...runIds], rootDir);
  const manifest = JSON.parse(readFileSync(output, 'utf8')) as ReturnType<typeof assembleRelease>;
  expect(manifest.cases).toHaveLength(104);
  expect(manifest.artifacts.map(a => [a.group, a.run_id, a.cases])).toEqual([
    ['recovery', runIds[0], 2], ['domain', runIds[1], 92], ['browser', runIds[2], 7], ['financial', runIds[3], 4]]);
  const pilot = join(rootDir, 'pilot.txt');
  writeFileSync(pilot, 'synthetic test only');
  expect(prepareApproval(['sign', '--commit', commit, '--app', app, '--database', database, '--report', output,
    '--adapters', JSON.stringify(adapters), '--email-evidence', pilot, '--scan-evidence', pilot], rootDir).release.passed).toBe(104);
  expect(inputPaths.map(path => readFileSync(path, 'utf8'))).toEqual(before);
  // An existing output is never replaced.
  expect(() => assembleReleaseCli([commit, output, ...runIds], rootDir)).toThrow('EEXIST');
});

test('the assembler validates both GT-1317 observations', () => {
  for (const [index, message] of [[3, 'financial GT-1317'], [1, 'domain GT-1317']] as const) {
    const { rootDir, runs, save } = syntheticRuns();
    sharedRow(runs, index).assertion_count = 0;
    save();
    expect(() => assembleRelease(rootDir, commit, runIds)).toThrow(message);
  }
});

test('the assembler refuses blocked, incomplete or inconsistent runs and writes nothing', () => {
  const refusals: [string, (runs: Runs) => void, string][] = [
    ['blocked', runs => { sharedRow(runs, 1).status = 'blocked'; }, 'domain GT-1317'],
    ['failed', runs => { runs[2].test_results[0].status = 'failed'; }, 'browser GT-'],
    ['missing mobile', runs => {
      const row = runs[2].test_results[0];
      if (!('checks' in row)) throw new Error('Expected browser fixture');
      row.checks.pop();
    }, 'browser GT-'],
    ['missing', runs => { runs[1].test_results.pop(); }, 'domain cases'],
    ['duplicate', runs => { runs[0].test_results[1] = runs[0].test_results[0]; }, 'recovery cases'],
    ['extra', runs => { runs[3].test_results.push(runs[1].test_results[1]); }, 'financial cases'],
    ['other commit', runs => { runs[2].git_commit = 'd'.repeat(40); }, 'browser run'],
    ['dirty', runs => { runs[0].clean_worktree = false; }, 'recovery run'],
    ['other migration', runs => { runs[3].database_migration_version = '20260101000001'; }, 'migration'],
    ['other map', runs => { runs[1].source_sha256 = {}; }, 'domain run used a different'],
  ];
  for (const [name, edit, message] of refusals) {
    const { rootDir, runs, save } = syntheticRuns();
    edit(runs);
    save();
    const output = join(rootDir, 'release.json');
    expect(() => assembleReleaseCli([commit, output, ...runIds], rootDir), name).toThrow(message);
    expect(existsSync(output), name).toBe(false);
  }
});

test('the assembler refuses runs in the wrong group order and unsafe or repeated run IDs', () => {
  const { rootDir } = syntheticRuns();
  const [recovery, domain, browser, financial] = runIds;
  expect(() => assembleRelease(rootDir, commit, [domain, recovery, browser, financial])).toThrow('recovery cases');
  for (const ids of [[recovery, domain, browser], [recovery, recovery, browser, financial], [`../${recovery}`, domain, browser, financial]]) {
    expect(() => assembleRelease(rootDir, commit, ids)).toThrow('four distinct');
  }
});