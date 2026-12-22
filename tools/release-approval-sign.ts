// Offline release-authority tool. Run it only on the owner's trusted machine, never on a deployed host.
// It refuses to sign unless the catalogue has every P0 case passing with valid evidence.
//   keygen:  tsx tools/release-approval-sign.ts keygen <private-key.pem>
//   sign:    tsx tools/release-approval-sign.ts sign --key <pem> --commit <40-hex> --app <url> --database <url>
//              --adapters <json> --report <file> --email-evidence <file> --scan-evidence <file> [--hours 72]
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateEvidenceManifest } from './validate-evidence';

const P0_SHA256 = '2bfd5f2ddcc4845013a7c3a82fb43124397b0a22fe562c340c8c7fb1c1710e8a'; // must equal src/server/release-approval.ts
const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
type Case = { id: string; priority: string; execution_status: string };

export type ApprovalInput = {
  manifest: { cases: Case[] }; rootDir: string; commit: string; app: string; database: string;
  adapters: Record<string, string>; reportSha256: string; emailEvidenceSha256: string; scanEvidenceSha256: string;
  hours?: number; now?: number;
};

/** Throws unless the catalogue is complete, valid and has every P0 case passing. */
export function assertReleasable(manifest: { cases: Case[] }, rootDir: string) {
  const validation = validateEvidenceManifest(manifest, { rootDir });
  if (!validation.valid) throw new Error(`Evidence is invalid: ${validation.errors.length} error(s).`);
  const p0 = manifest.cases.filter(c => c.priority === 'P0');
  const notPassed = p0.filter(c => c.execution_status !== 'passed').map(c => `${c.id}:${c.execution_status}`);
  if (notPassed.length) throw new Error(`Refusing to sign: P0 not passed (${notPassed.join(', ')}).`);
  if (p0.length !== 104) throw new Error(`Expected 104 P0 cases, found ${p0.length}.`);
  if (sha256(p0.map(c => c.id).sort().join('\n')) !== P0_SHA256) throw new Error('P0 scope changed; review the pinned hash first.');
  return p0.length;
}

export function composeApproval(input: Omit<ApprovalInput, 'manifest' | 'rootDir'> & { p0Passed: number }) {
  if (!/^[a-f0-9]{40}$/.test(input.commit)) throw new Error('A full 40-character commit is required.');
  const hours = input.hours ?? 72;
  if (!(hours > 0 && hours <= 168)) throw new Error('Approval lifetime must be between 1 and 168 hours.');
  if (Object.values(input.adapters).includes('fake')) throw new Error('Fake providers cannot be approved for production.');
  const now = input.now ?? Date.now();
  return {
    version: 1, environment: 'production', commit: input.commit,
    issued_at_ms: now - 60_000, expires_at_ms: now + hours * 3_600_000,
    app: input.app.replace(/\/$/, ''), database: input.database.replace(/\/$/, ''), adapters: input.adapters,
    release: { status: 'passed', sha256: input.reportSha256, required: 104, p0_sha256: P0_SHA256, passed: input.p0Passed },
    pilots: { email: input.emailEvidenceSha256, file_scan: input.scanEvidenceSha256 },
  };
}

export function buildApproval(input: ApprovalInput) {
  const p0Passed = assertReleasable(input.manifest, input.rootDir);
  return composeApproval({ ...input, p0Passed });
}

export function signApproval(approval: object, privatePem: string) {
  const key = createPrivateKey(privatePem);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('An Ed25519 key is required.');
  const bytes = Buffer.from(JSON.stringify(approval), 'utf8'); // exact bytes, no trailing newline
  return {
    RELEASE_APPROVAL_PUBLIC_KEY: createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64'),
    RELEASE_APPROVAL: bytes.toString('base64'),
    RELEASE_APPROVAL_SIGNATURE: sign(null, bytes, key).toString('base64'),
  };
}

function flag(args: string[], name: string) {
  const i = args.indexOf(`--${name}`);
  if (i < 0 || !args[i + 1]) throw new Error(`Missing --${name}`);
  return args[i + 1];
}
const fileHash = (path: string) => sha256(readFileSync(resolve(path)));

function main(args: string[]) {
  if (args[0] === 'keygen') {
    const target = resolve(args[1] ?? '');
    if (!args[1] || existsSync(target)) throw new Error('Give a new private-key path outside the repository.');
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    writeFileSync(target, privateKey.export({ type: 'pkcs8', format: 'pem' }), { flag: 'wx', mode: 0o600 });
    console.log(`Private key written to ${target}. Back it up offline; never upload it.`);
    console.log(`RELEASE_APPROVAL_PUBLIC_KEY=${publicKey.export({ type: 'spki', format: 'der' }).toString('base64')}`);
    return;
  }
  if (args[0] !== 'sign') throw new Error('Usage: keygen <pem> | sign --key ... (see file header)');
  const hoursFlag = args.includes('--hours') ? Number(flag(args, 'hours')) : undefined;
  const approval = buildApproval({
    manifest: JSON.parse(readFileSync(resolve('fixtures/acceptance-cases.json'), 'utf8')), rootDir: resolve('.'),
    commit: flag(args, 'commit'), app: flag(args, 'app'), database: flag(args, 'database'),
    adapters: JSON.parse(flag(args, 'adapters')), reportSha256: fileHash(flag(args, 'report')),
    emailEvidenceSha256: fileHash(flag(args, 'email-evidence')), scanEvidenceSha256: fileHash(flag(args, 'scan-evidence')), hours: hoursFlag,
  });
  const out = signApproval(approval, readFileSync(resolve(flag(args, 'key')), 'utf8'));
  console.log(`RELEASE_COMMIT=${approval.commit}`);
  for (const [name, value] of Object.entries(out)) console.log(`${name}=${value}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); } catch (error) { console.error(error instanceof Error ? error.message : 'Signing failed'); process.exitCode = 1; }
}