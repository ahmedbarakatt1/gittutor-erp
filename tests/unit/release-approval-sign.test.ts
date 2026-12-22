import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { assertReleaseApproval } from '../../src/server/release-approval';
import { parseServerConfig } from '../../src/server/config';
import { assertReleasable, buildApproval, composeApproval, signApproval } from '../../tools/release-approval-sign';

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
  // The committed catalogue itself must also be refused while any P0 case is unresolved.
  expect(() => assertReleasable(catalogue, '.')).toThrow(/P0 not passed/);
});