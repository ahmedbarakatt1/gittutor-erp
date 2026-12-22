// Offline release-authority tool. Run it only on the owner's trusted machine, never on a deployed host.
// It refuses to sign unless the catalogue has every P0 case passing with valid evidence from the approved commit.
//   keygen:  tsx tools/release-approval-sign.ts keygen <private-key.pem>
//   sign:    tsx tools/release-approval-sign.ts sign --key <pem> --commit <40-hex> --app <url> --database <url>
//              --adapters <json> --report <exact-build-manifest.json> --email-evidence <file> --scan-evidence <file> [--hours 72]
//              [--whatsapp-evidence <file>]  required when adapters.whatsapp is "cloud", otherwise unused
//              [--drive-evidence <file>]     required when adapters.request_drive is "google", otherwise unused
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateEvidenceManifest } from './validate-evidence';

const P0_SHA256 = '2bfd5f2ddcc4845013a7c3a82fb43124397b0a22fe562c340c8c7fb1c1710e8a'; // must equal src/server/release-approval.ts
const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const EMPTY_SHA256 = sha256('');
type Case = { id: string; priority: string; execution_status: string; layer?: string; supporting_layers?: string[]; execution_evidence?: { git_commit?: string } };

export type ApprovalInput = {
  manifest: { cases: Case[] }; rootDir: string; commit: string; app: string; database: string;
  adapters: Record<string, string>; reportSha256: string; emailEvidenceSha256: string; scanEvidenceSha256: string;
  whatsappEvidenceSha256?: string; driveEvidenceSha256?: string;
  hours?: number; now?: number;
};

function requireDigest(name: string, value: string | undefined) {
  if (!value || !/^[a-f0-9]{64}$/.test(value) || value === EMPTY_SHA256) {
    throw new Error(`The ${name} evidence needs a lowercase SHA-256 digest of a non-empty file.`);
  }
  return value;
}

/** Throws unless the catalogue is complete, valid and has every P0 case passing. Evidence may be from older builds. */
export function assertReleasable(manifest: { cases: Case[] }, rootDir: string, release = false) {
  const validation = validateEvidenceManifest(manifest, { rootDir, release });
  const p0 = manifest.cases.filter(c => c.priority === 'P0');
  const notPassed = p0.filter(c => c.execution_status !== 'passed').map(c => `${c.id}:${c.execution_status}`);
  if (notPassed.length) throw new Error(`Refusing to sign: P0 not passed (${notPassed.join(', ')}).`);
  if (!validation.valid) throw new Error(`Evidence is invalid: ${validation.errors.length} error(s).`);
  if (p0.length !== 104) throw new Error(`Expected 104 P0 cases, found ${p0.length}.`);
  if (sha256(p0.map(c => c.id).sort().join('\n')) !== P0_SHA256) throw new Error('P0 scope changed; review the pinned hash first.');
  return p0.length;
}

export function composeApproval(input: Omit<ApprovalInput, 'manifest' | 'rootDir'> & { p0Passed: number }) {
  if (!/^[a-f0-9]{40}$/.test(input.commit)) throw new Error('A full 40-character commit is required.');
  const hours = input.hours ?? 72;
  if (!(hours >= 1 && hours <= 168)) throw new Error('Approval lifetime must be between 1 and 168 hours.');
  if (Object.values(input.adapters).includes('fake')) throw new Error('Fake providers cannot be approved for production.');
  // An unknown mode must fail here, not silently skip its pilot evidence.
  const { whatsapp, request_drive } = input.adapters;
  if (!['manual', 'cloud'].includes(whatsapp)) throw new Error('The whatsapp adapter must be manual or cloud.');
  if (!['disabled', 'google'].includes(request_drive)) throw new Error('The request_drive adapter must be disabled or google.');
  const now = input.now ?? Date.now();
  return {
    version: 1, environment: 'production', commit: input.commit,
    issued_at_ms: now - 60_000, expires_at_ms: now + hours * 3_600_000,
    app: input.app.replace(/\/$/, ''), database: input.database.replace(/\/$/, ''), adapters: input.adapters,
    release: { status: 'passed', sha256: requireDigest('report', input.reportSha256), required: 104, p0_sha256: P0_SHA256, passed: input.p0Passed },
    pilots: {
      email: requireDigest('email', input.emailEvidenceSha256), file_scan: requireDigest('file_scan', input.scanEvidenceSha256),
      ...(whatsapp === 'cloud' && { whatsapp: requireDigest('whatsapp', input.whatsappEvidenceSha256) }),
      ...(request_drive === 'google' && { request_drive: requireDigest('request_drive', input.driveEvidenceSha256) }),
    },
  };
}

export function buildApproval(input: ApprovalInput) {
  const p0Passed = assertReleasable(input.manifest, input.rootDir, true);
  const otherBuild = input.manifest.cases.filter(c => c.priority === 'P0' && c.execution_evidence?.git_commit !== input.commit);
  if (otherBuild.length) {
    throw new Error(`Refusing to sign: ${otherBuild.length} P0 result(s) are not from the exact approved commit (${otherBuild.map(c => c.id).join(', ')}).`);
  }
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
function fileHash(path: string) {
  const bytes = readFileSync(resolve(path));
  if (!bytes.toString('utf8').trim()) throw new Error(`Evidence file is empty: ${path}`);
  return sha256(bytes);
}

/** Builds the unsigned approval from `sign` arguments, running every release gate before a key is read. */
export function prepareApproval(args: string[], rootDir: string) {
  const adapters: Record<string, string> = JSON.parse(flag(args, 'adapters'));
  // Sign precisely the bytes validated here. A checked-in catalogue can contain historical passes;
  // it defines the scope, but it is not the evidence for the build that contains it.
  const report = readFileSync(resolve(flag(args, 'report')));
  const manifest: ApprovalInput['manifest'] = JSON.parse(report.toString('utf8'));
  const catalogue: ApprovalInput['manifest'] = JSON.parse(readFileSync(resolve(rootDir, 'fixtures/acceptance-cases.json'), 'utf8'));
  const required = new Map(catalogue.cases.filter(c => c.priority === 'P0').map(c => [c.id, c]));
  for (const row of manifest.cases.filter(c => c.priority === 'P0')) {
    const reference = required.get(row.id);
    if (!reference || reference.layer !== row.layer ||
        JSON.stringify(reference.supporting_layers) !== JSON.stringify(row.supporting_layers)) {
      throw new Error(`Required test layers differ for ${row.id}.`);
    }
  }
  return buildApproval({
    manifest, rootDir,
    commit: flag(args, 'commit'), app: flag(args, 'app'), database: flag(args, 'database'),
    adapters, reportSha256: sha256(report),
    emailEvidenceSha256: fileHash(flag(args, 'email-evidence')), scanEvidenceSha256: fileHash(flag(args, 'scan-evidence')),
    ...(adapters.whatsapp === 'cloud' && { whatsappEvidenceSha256: fileHash(flag(args, 'whatsapp-evidence')) }),
    ...(adapters.request_drive === 'google' && { driveEvidenceSha256: fileHash(flag(args, 'drive-evidence')) }),
    ...(args.includes('--hours') && { hours: Number(flag(args, 'hours')) }),
  });
}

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
  const approval = prepareApproval(args, resolve('.'));
  const out = signApproval(approval, readFileSync(resolve(flag(args, 'key')), 'utf8'));
  console.log(`RELEASE_COMMIT=${approval.commit}`);
  for (const [name, value] of Object.entries(out)) console.log(`${name}=${value}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); } catch (error) { console.error(error instanceof Error ? error.message : 'Signing failed'); process.exitCode = 1; }
}