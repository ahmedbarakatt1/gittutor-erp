import 'server-only';
import { z } from 'zod';
import { NextRequest, NextResponse } from 'next/server';
import { requestSupabase } from './supabase';
import { allowedOrigin, DomainError, readJson, safeError } from './http';
import { sessionView } from './session-view';
import { checkSimulatedRoom } from './simulated-room-check';
import { createHash, randomUUID } from 'node:crypto';
import { createOAuthHandshake, exchangeGoogleCode, googleAuthorizationUrl, readOAuthHandshake } from './google-oauth';
import { createProviderTokenCipher } from './provider-tokens';
import { createDatabasePool, databaseUrl } from './database';
import { verifyGoogleOrganizer } from './google-organizer-probe';

const callbackPath = '/api/calendar/google/callback';
export const tutorCalendarCookieName = (state: string) => 'gt_tutor_calendar_' + createHash('sha256').update(state).digest('hex');
const consent = z.object({ request_id:z.uuid(), connection_id:z.uuid(), expires_at:z.iso.datetime({offset:true}) });
let writer: ReturnType<typeof createDatabasePool> | undefined;
function tokenKeys(config: Transport['config']) {
  if (!config.secret_encryption_key) throw new DomainError('DEPENDENCY_UNAVAILABLE');
  return {currentKey:config.secret_encryption_key, currentKeyId:config.secret_encryption_key_id, previousKeys:config.secret_encryption_previous_keys};
}
function cookieOptions(base: string, maxAge: number) {
  return {httpOnly:true, sameSite:'lax' as const, secure:new URL(base).protocol==='https:', path:callbackPath, maxAge};
}

const recordSchema = z.object({
  connection_id: z.uuid().nullable(),
  version: z.number().int().nonnegative(),
  state: z.enum(['not_connected', 'connected', 'preview_connected', 'reauthorization_required', 'revoked']),
  organizer_email: z.string().nullable(),
  integration_state: z.enum(['simulated', 'verification_required', 'verified']),
  last_verified_at: z.string().nullable(),
}).strict();

const versionedInput = z.object({
  action: z.enum(['disconnect', 'recheck', 'reconnect']),
  connection_id: z.uuid(),
  expected_version: z.number().int().positive().max(2147483647),
}).strict();
const ownerSelectors = ['owner_id', 'owner_tutor_id', 'tutor_id', 'account_id', 'actor_id', 'connection_id'];

const rpcCodes = new Set([
  'AUTH_REQUIRED', 'SESSION_REVOKED', 'VERIFIED_ACCOUNT_REQUIRED', 'FORBIDDEN',
  'VALIDATION_ERROR', 'VERSION_CONFLICT', 'IDEMPOTENCY_CONFLICT', 'STATE_CONFLICT',
  'RETRYABLE_CONFLICT', 'CALENDAR_AUTH_REQUIRED',
]);

type Transport = ReturnType<typeof requestSupabase>;

function secure(response: NextResponse) {
  response.headers.set('Cache-Control', 'private, no-store');
  response.headers.set('Referrer-Policy', 'no-referrer');
  response.headers.set('X-Content-Type-Options', 'nosniff');
  return response;
}

function sessionChanged(request: NextRequest, sessionId: string | null) {
  const expected = request.headers.get('x-git-tutor-view');
  if (expected === null) return false;
  return expected !== sessionView(sessionId);
}

function changedResponse() {
  return secure(NextResponse.json(
    { code: 'SESSION_CHANGED', message: 'The signed-in account has changed.', request_id: crypto.randomUUID() },
    { status: 409, headers: { 'X-Git-Tutor-Session-Changed': '1' } },
  ));
}

async function actor(client: Transport['client']) {
  const result = await client.auth.getClaims();
  const claims = result.data?.claims;
  const sub = typeof claims?.sub === 'string' ? claims.sub : '';
  const sessionId = typeof claims?.session_id === 'string' ? claims.session_id : '';
  if (result.error || !z.uuid().safeParse(sub).success || !z.uuid().safeParse(sessionId).success) {
    throw new DomainError('AUTH_REQUIRED');
  }
  return { actor_id: sub, session_id: sessionId };
}

async function call(client: Transport['client'], name: string, args?: Record<string, unknown>) {
  const result = args === undefined ? await client.rpc(name) : await client.rpc(name, args);
  if (result.error) {
    const message = result.error.message;
    // A missing tutor-owned row must not reveal whether some other instructor has it.
    if (message === 'NOT_FOUND') throw new DomainError('FORBIDDEN');
    throw new DomainError(rpcCodes.has(message) ? message : 'DEPENDENCY_UNAVAILABLE');
  }
  return result.data;
}

function fail(error: unknown, transport?: Transport) {
  const safe = safeError(error);
  const response = secure(NextResponse.json({ error: safe }, { status: safe.status }));
  return transport ? transport.finish(response) : response;
}

export async function completeTutorCalendarConnection(request: NextRequest) {
  let transport: Transport | undefined;
  const state=request.nextUrl.searchParams.get('state') ?? '';
  const name=tutorCalendarCookieName(state);
  const finish=(response:NextResponse)=>{
    if (!transport) return secure(response);
    response.cookies.set(name,'',cookieOptions(transport.config.app_base_url,0));
    return transport.finish(secure(response));
  };
  try {
    transport=requestSupabase(request);
    const {client,config}=transport;
    if (!config.google || config.providers.calendar!=='google') throw new DomainError('CALENDAR_AUTH_REQUIRED');
    const current=await actor(client);
    if (sessionChanged(request,current.session_id)) return finish(changedResponse());
    const keys=tokenKeys(config);
    const pending=readOAuthHandshake(keys,request.cookies.get(name)?.value ?? '',state,current.actor_id,current.session_id,Date.now(),'tutor-calendar');
    const claimed=consent.parse(await call(client,'claim_tutor_calendar_consent',{p_request_id:pending.request_id,p_connection_id:pending.connection_id}));
    if (claimed.request_id!==pending.request_id || claimed.connection_id!==pending.connection_id || request.nextUrl.searchParams.has('error')) throw new DomainError('CALENDAR_AUTH_REQUIRED');
    const grant=await exchangeGoogleCode(config.google,request.nextUrl.searchParams.get('code') ?? '',pending.code_verifier,fetch,'tutor-calendar');
    const credential=randomUUID();
    const envelope=createProviderTokenCipher(keys).seal(grant.tokens,{provider:'google',connection_id:pending.connection_id,credential_version:credential});
    const verified=config.environment==='production' && await verifyGoogleOrganizer({probe_id:pending.request_id,calendar_id:'primary',access_token:grant.tokens.access_token})===true;
    writer ??= createDatabasePool(databaseUrl('worker'));
    const saved=await writer.query('select app_private.finish_tutor_calendar_consent($1,$2,$3,$4,$5::jsonb,$6,$7,$8) data',[pending.request_id,pending.connection_id,credential,grant.organizer_email,JSON.stringify(envelope),envelope.kid,grant.google_subject,verified]);
    if (saved.rowCount!==1 || saved.rows[0]?.data?.connection_id!==pending.connection_id || (verified && saved.rows[0].data.integration_state!=='verified')) throw new DomainError('STATE_CONFLICT');
    const outcome=verified?'verified':config.environment==='production'?'check_required':'connected';
    return finish(NextResponse.redirect(new URL(`/tutor/calendar?calendar=${outcome}`,config.app_base_url),303));
  } catch(error) {
    if (!transport) return fail(error);
    if (error instanceof Error && error.message==='SESSION_CHANGED') return finish(changedResponse());
    return finish(NextResponse.redirect(new URL('/tutor/calendar?calendar=reauthorize',transport.config.app_base_url),303));
  }
}

export async function readTutorCalendar(request: NextRequest) {
  let transport: Transport | undefined;
  try {
    transport = requestSupabase(request);
    const { client, config } = transport;
    const origin = request.headers.get('origin');
    if (origin && !allowedOrigin(origin, config.app_base_url, config.isolated)) throw new DomainError('FORBIDDEN');
    const current = await actor(client);
    if (sessionChanged(request, current.session_id)) return transport.finish(changedResponse());
    if (ownerSelectors.some(key => request.nextUrl.searchParams.has(key))) throw new DomainError('FORBIDDEN');
    const record = recordSchema.parse(await call(client, 'get_my_tutor_calendar'));
    return transport.finish(secure(NextResponse.json({ data: record })));
  } catch (error) {
    return fail(error, transport);
  }
}

export async function updateTutorCalendar(request: NextRequest) {
  let transport: Transport | undefined;
  try {
    transport = requestSupabase(request);
    const { client, config } = transport;
    if (!allowedOrigin(request.headers.get('origin'), config.app_base_url, config.isolated)) throw new DomainError('FORBIDDEN');
    const key = request.headers.get('Idempotency-Key');
    const input = z.union([versionedInput,z.object({action:z.literal('connect')}).strict()]).safeParse(await readJson(request));
    if (!key || key.length > 200 || !input.success) throw new DomainError('VALIDATION_ERROR');
    const current = await actor(client);
    if (sessionChanged(request, current.session_id)) return transport.finish(changedResponse());
    const target = input.data.action === 'connect' ? {p_connection_id:null,p_expected_version:null} : {p_connection_id:input.data.connection_id,p_expected_version:input.data.expected_version};
    if (input.data.action === 'connect' || input.data.action === 'reconnect') {
      if (config.providers.calendar === 'google' && config.google) {
        const keys = tokenKeys(config);
        const pending = consent.parse(await call(client,'begin_tutor_calendar_consent',{...target,p_idempotency_key:key}));
        const handshake = createOAuthHandshake(keys,{...pending,...current},'tutor-calendar');
        const response = secure(NextResponse.json({data:{authorization_url:googleAuthorizationUrl(config.google,handshake,'tutor-calendar')}}));
        response.cookies.set(tutorCalendarCookieName(handshake.state),handshake.cookie,cookieOptions(config.app_base_url,600));
        return transport.finish(response);
      }
      if (!config.isolated || config.providers.calendar !== 'fake') throw new DomainError('DEPENDENCY_UNAVAILABLE');
    }
    if (input.data.action === 'recheck') {
      if (!config.isolated || config.providers.calendar !== 'fake') throw new DomainError('FORBIDDEN');
      const own = recordSchema.parse(await call(client, 'get_my_tutor_calendar'));
      if (own.connection_id !== input.data.connection_id) throw new DomainError('FORBIDDEN');
      if (own.version !== input.data.expected_version) throw new DomainError('VERSION_CONFLICT');
      if (own.state !== 'connected' || own.integration_state !== 'simulated') throw new DomainError('STATE_CONFLICT');
      await checkSimulatedRoom(own.connection_id, own.version);
    }
    await call(client, 'mutate_tutor_calendar', {
      p_action: input.data.action,
      ...target,
      p_idempotency_key: key,
    });
    return transport.finish(secure(NextResponse.json({ data: { authorization_url: null } })));
  } catch (error) {
    return fail(error, transport);
  }
}
