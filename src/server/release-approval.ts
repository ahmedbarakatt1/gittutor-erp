import { createPublicKey, verify } from 'node:crypto';
import { z } from 'zod';
import type { ServerConfig } from './config';

// Deployment trusts the release authority, not a request, a local test run or a preflight flag.
// Only its public key belongs on the web and worker hosts.
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const approval = z.object({
  version: z.literal(1), environment: z.literal('production'), commit: z.string().regex(/^[a-f0-9]{40}$/),
  issued_at_ms: z.number().int().positive(), expires_at_ms: z.number().int().positive(),
  app: z.string().url(), database: z.string().url(),
  adapters: z.record(z.string(), z.string()),
  release: z.object({ status: z.literal('passed'), sha256: digest, required: z.literal(104),
    // SHA-256 of newline-joined sorted P0 IDs. The catalogue test detects scope changes.
    p0_sha256: z.literal('2bfd5f2ddcc4845013a7c3a82fb43124397b0a22fe562c340c8c7fb1c1710e8a'),
    passed: z.number().int().positive() }).strict(),
  pilots: z.object({ email: digest, file_scan: digest, whatsapp: digest.optional(), request_drive: digest.optional() }).strict(),
}).strict();

export function assertReleaseApproval(config: ServerConfig, env: Record<string, string | undefined> = process.env, now = Date.now()) {
  if (config.environment !== 'production') return;
  try {
    const key = createPublicKey({ key: Buffer.from(env.RELEASE_APPROVAL_PUBLIC_KEY ?? '', 'base64'), format: 'der', type: 'spki' });
    const bytes = Buffer.from(env.RELEASE_APPROVAL ?? '', 'base64');
    const signature = Buffer.from(env.RELEASE_APPROVAL_SIGNATURE ?? '', 'base64');
    if (key.asymmetricKeyType !== 'ed25519' || !verify(null, bytes, key, signature)) throw Error();
    const signed = approval.parse(JSON.parse(bytes.toString('utf8')));
    const modes = { ...config.providers, request_drive: config.request_drive ? 'google' : 'disabled' };
    if (signed.commit !== (env.VERCEL_GIT_COMMIT_SHA || env.RELEASE_COMMIT) || signed.app !== config.app_base_url ||
        signed.database !== config.supabase_url ||
        signed.issued_at_ms > now || signed.expires_at_ms <= now || signed.release.passed !== signed.release.required ||
        Object.keys(signed.adapters).length !== Object.keys(modes).length ||
        Object.entries(modes).some(([name, mode]) => mode === 'fake' || signed.adapters[name] !== mode) ||
        (modes.whatsapp === 'cloud' && !signed.pilots.whatsapp) || (config.request_drive && !signed.pilots.request_drive)) throw Error();
  } catch {
    // Do not return malformed approval data or provider configuration to callers.
    throw new Error('Production release approval required');
  }
}
