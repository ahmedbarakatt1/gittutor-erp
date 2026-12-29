import 'server-only';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';
import { activateTutor, tutorUsername } from '@/modules/identity/tutor-username';
import { createDatabasePool, databaseUrl } from './database';
import { DomainError } from './http';
import { reservePasswordLogin } from './password-login-limit';
import type { requestSupabase } from './supabase';

const manageInput = z.discriminatedUnion('action', [
  z.object({ action: z.literal('check'), username: tutorUsername }).strict(),
  z.object({ action: z.literal('issue'), username: tutorUsername }).strict(),
  z.object({ action: z.literal('cancel'), id: z.uuid() }).strict(),
]);
const status = z.union([
  z.object({ state: z.literal('available') }),
  z.object({ state: z.enum(['issued', 'pending', 'assigned', 'expired']), id: z.uuid() }),
]);
let pool: Pool | undefined;
function database() { return pool ??= createDatabasePool(databaseUrl('worker')); }
function digest(secret: string | null, username: string, code: string) {
  if (!secret) throw new DomainError('DEPENDENCY_UNAVAILABLE');
  return createHmac('sha256', secret).update(JSON.stringify(['tutor-activation-v1', username, code])).digest('hex');
}

export async function manageTutorUsername(context: ReturnType<typeof requestSupabase>, body: unknown) {
  const input = manageInput.safeParse(body);
  if (!input.success) throw new DomainError('VALIDATION_ERROR');
  const { client, config } = context;
  const args = input.data;
  // The database derives the actor and locks the current admin grant on every RPC.
  if (args.action === 'check') {
    const result = await client.rpc('tutor_username_status', { p_username: args.username });
    if (result.error) throw result.error;
    return status.parse(result.data);
  }
  if (args.action === 'cancel') {
    const result = await client.rpc('cancel_tutor_username', { p_id: args.id });
    if (result.error) throw result.error;
    return z.object({ cancelled: z.literal(true) }).parse(result.data);
  }
  const code = randomBytes(18).toString('base64url');
  const result = await client.rpc('issue_tutor_username', {
    p_username: args.username, p_digest: digest(config.supabase_secret_key, args.username, code), p_key: randomUUID(),
  });
  if (result.error) throw result.error;
  return { ...z.object({ id: z.uuid(), expires_at: z.iso.datetime({ offset: true }) }).parse(result.data), code };
}

async function throttle(scope: string, secret: string | null, source: string) {
  const slot = await reservePasswordLogin(scope, secret, source);
  if (slot.retrySeconds) throw new DomainError('RATE_LIMITED');
  return slot;
}

export async function requestTutorInvitation(body: unknown, secret: string | null, source: string) {
  const parsed = activateTutor.safeParse(body);
  if (!parsed.success) throw new DomainError('VALIDATION_ERROR');
  const { username, code, email } = parsed.data;
  await throttle('activate-tutor', secret, source);
  await throttle(`activate:${username}`, secret, 'global');
  // Never disclose whether a code, username or private email was already used.
  await database().query('select app_private.claim_tutor_username($1,$2,$3)', [username, digest(secret, username, code), email]);
}

export async function lookupTutor(username: string, secret: string | null, source: string) {
  const sourceSlot = await throttle('tutor-login', secret, source);
  const nameSlot = await throttle(`login:${username}`, secret, 'global');
  const { rows } = await database().query('select * from app_private.resolve_tutor_username($1)', [username]);
  if (!rows.length) throw new DomainError('AUTH_FAILED');
  const match = z.object({ account_id: z.uuid(), email: z.email().max(254) }).parse(rows[0]);
  return { ...match, release: () => Promise.all([sourceSlot.releaseSuccessfulAttempt(), nameSlot.releaseSuccessfulAttempt()]) };
}
