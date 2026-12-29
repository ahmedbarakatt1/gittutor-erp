// CI rehearsal only. Signs a synthetic release approval with a throwaway key so the real
// production startup gate is exercised instead of bypassed. Never use outside a disposable runner.
import { createHash, generateKeyPairSync, sign } from 'node:crypto';

const [commit, app, database] = process.argv.slice(2);
if (!/^[a-f0-9]{40}$/.test(commit ?? '') || !app || !database) throw new Error('usage: synthetic-approval.mjs <40-hex-commit> <app-url> <database-url>');

const digest = label => createHash('sha256').update(label).digest('hex');
const now = Date.now();
const approval = {
  version: 1, environment: 'production', commit,
  issued_at_ms: now - 60_000, expires_at_ms: now + 3_600_000,
  app, database,
  adapters: { email: 'mailjet', whatsapp: 'manual', file_scan: 'clamav', payments: 'manual', request_drive: 'disabled' },
  release: { status: 'passed', sha256: digest('synthetic-release'), required: 104, passed: 104,
    p0_sha256: '2bfd5f2ddcc4845013a7c3a82fb43124397b0a22fe562c340c8c7fb1c1710e8a' },
  pilots: { email: digest('synthetic-email'), file_scan: digest('synthetic-file-scan') },
};
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const bytes = Buffer.from(JSON.stringify(approval));
console.log(`RELEASE_COMMIT=${commit}`);
console.log(`RELEASE_APPROVAL_PUBLIC_KEY=${publicKey.export({ type: 'spki', format: 'der' }).toString('base64')}`);
console.log(`RELEASE_APPROVAL=${bytes.toString('base64')}`);
console.log(`RELEASE_APPROVAL_SIGNATURE=${sign(null, bytes, privateKey).toString('base64')}`);
