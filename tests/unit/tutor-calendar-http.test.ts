import { randomUUID } from 'node:crypto';
import { NextRequest, type NextResponse } from 'next/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { GET, POST } from '../../src/app/api/tutor/calendar/route';
import { GET as callback } from '../../src/app/api/calendar/google/callback/route';
import { readOAuthHandshake } from '../../src/server/google-oauth';
import { sessionView } from '../../src/server/session-view';

const port = vi.hoisted(() => ({
  rpc: vi.fn(),
  query: vi.fn(),
  room: vi.fn(),
  probe: vi.fn(),
  mode: 'fake' as 'fake' | 'google',
  environment: 'test',
  claims: null as null | { sub: string; session_id: string },
}));
vi.mock('server-only', () => ({}));
vi.mock('@/server/google-organizer-probe', () => ({ verifyGoogleOrganizer: port.probe }));
vi.mock('@/server/simulated-room-check', () => ({ checkSimulatedRoom: port.room }));
vi.mock('@/server/database', () => ({ createDatabasePool: () => ({ query: port.query }), databaseUrl: vi.fn() }));
vi.mock('@/server/supabase', () => ({ requestSupabase: () => ({
  client: {
    rpc: port.rpc,
    auth: { getClaims: async () => (port.claims ? { data: { claims: port.claims } } : { data: null, error: { message: 'missing' } }) },
  },
  config: {
    providers: { calendar: port.mode },
    app_base_url: origin,
    environment: port.environment,
    isolated: port.environment === 'test' || port.environment === 'development',
    secret_encryption_key: 'a'.repeat(64),
    secret_encryption_key_id: 'v1',
    google: {
      client_id: 'synthetic-id',
      client_secret: 'synthetic-secret',
      redirect_uri: origin + '/api/calendar/google/callback',
      calendar_id: 'legacy@example.test',
    },
  },
  finish: (response: NextResponse) => response,
}) }));

const origin = 'https://site.example.test';
const actor = randomUUID();
const session = randomUUID();
const connectionId = randomUUID();
const foreignId = randomUUID();
const ownRecord = {
  connection_id: connectionId,
  version: 3,
  state: 'connected',
  organizer_email: 'tutor@example.test',
  integration_state: 'simulated',
  last_verified_at: null,
};

function viewHeader() {
  return sessionView(session);
}

function get(query = '') {
  return GET(new NextRequest(origin + '/api/tutor/calendar' + query, {
    headers: { Origin: origin, 'x-git-tutor-view': viewHeader() },
  }));
}

function post(body: unknown, key = randomUUID()) {
  return POST(new NextRequest(origin + '/api/tutor/calendar', {
    method: 'POST',
    headers: {
      Origin: origin,
      'Content-Type': 'application/json',
      'Idempotency-Key': key,
      'x-git-tutor-view': viewHeader(),
    },
    body: JSON.stringify(body),
  }));
}

beforeEach(() => {
  vi.resetAllMocks();
  port.mode = 'fake';
  port.environment = 'test';
  port.claims = { sub: actor, session_id: session };
  port.room.mockResolvedValue(undefined);
  port.rpc.mockImplementation(async (name: string) => {
    if (name === 'get_my_tutor_calendar') return { data: ownRecord };
    if (name === 'mutate_tutor_calendar') return { data: { connection_id: connectionId, version: 4 } };
    throw new Error('UNEXPECTED_RPC:' + name);
  });
});
afterEach(() => vi.unstubAllGlobals());

test('GET rejects explicit owner selectors without looking them up', async () => {
  for (const query of [
    `?owner_id=${foreignId}`,
    `?owner_tutor_id=${foreignId}`,
    `?tutor_id=${foreignId}`,
    `?account_id=${actor}`,
    `?connection_id=${foreignId}`,
    `?actor_id=${foreignId}`,
  ]) {
    port.rpc.mockClear();
    const response = await get(query);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
    expect(port.rpc).not.toHaveBeenCalled();
  }
});

test('a replaced session is rejected with 409 before a tutor calendar read or mutation', async () => {
  const headers = { Origin: origin, 'x-git-tutor-view': sessionView(randomUUID()) };
  const read = await GET(new NextRequest(origin + '/api/tutor/calendar', { headers }));
  expect(read.status).toBe(409);
  expect(read.headers.get('x-git-tutor-session-changed')).toBe('1');
  const write = await POST(new NextRequest(origin + '/api/tutor/calendar', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
    body: JSON.stringify({ action: 'disconnect', connection_id: connectionId, expected_version: 3 }),
  }));
  expect(write.status).toBe(409);
  expect(write.headers.get('x-git-tutor-session-changed')).toBe('1');
  expect(port.rpc).not.toHaveBeenCalled();
});

test('local recheck confirms the caller owns the row, then exercises the simulated room before mutating', async () => {
  const key = randomUUID();
  const response = await post({ action: 'recheck', connection_id: connectionId, expected_version: 3 }, key);
  expect(response.status).toBe(200);
  const getOrder = port.rpc.mock.invocationCallOrder[0];
  expect(port.rpc).toHaveBeenNthCalledWith(1, 'get_my_tutor_calendar');
  expect(port.room).toHaveBeenCalledWith(connectionId, 3);
  expect(port.room.mock.invocationCallOrder[0]).toBeGreaterThan(getOrder);
  expect(port.rpc).toHaveBeenCalledWith('mutate_tutor_calendar', {
    p_action: 'recheck', p_connection_id: connectionId, p_expected_version: 3, p_idempotency_key: key,
  });
  expect(port.rpc.mock.invocationCallOrder.at(-1)).toBeGreaterThan(port.room.mock.invocationCallOrder[0]);

  port.rpc.mockClear();
  port.room.mockClear();
  const foreign = await post({ action: 'recheck', connection_id: foreignId, expected_version: 3 });
  expect(foreign.status).toBe(403);
  expect(await foreign.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
  expect(port.room).not.toHaveBeenCalled();
  expect(port.rpc).not.toHaveBeenCalledWith('mutate_tutor_calendar', expect.anything());
});

test('Google consent uses a tutor-signed cookie on the shared callback and claims before exchange', async () => {
  port.mode = 'google';
  const key = randomUUID();
  const requestId = randomUUID();
  const consentConnection = randomUUID();
  const expiresAt = new Date(Date.now() + 300000).toISOString();
  const subject = 'synthetic-google-subject';
  port.rpc.mockImplementation(async (name: string) => {
    if (name === 'get_my_tutor_calendar') return { data: { ...ownRecord, connection_id: null, version: 0, state: 'not_connected' } };
    if (name === 'begin_tutor_calendar_consent') return { data: { request_id: requestId, connection_id: consentConnection, expires_at: expiresAt, command_id: randomUUID(), resource_id: requestId, version: 1 } };
    if (name === 'claim_tutor_calendar_consent') return { data: { request_id: requestId, connection_id: consentConnection, expires_at: expiresAt } };
    throw new Error('UNEXPECTED_RPC:' + name);
  });
  const order: string[] = [];
  port.rpc.mockImplementation(async (name: string, args?: Record<string, unknown>) => {
    order.push(name);
    if (name === 'begin_tutor_calendar_consent') {
      expect(args).toEqual({ p_connection_id: null, p_expected_version: null, p_idempotency_key: key });
      return { data: { request_id: requestId, connection_id: consentConnection, expires_at: expiresAt, command_id: randomUUID(), resource_id: requestId, version: 1 } };
    }
    if (name === 'claim_tutor_calendar_consent') return { data: { request_id: requestId, connection_id: consentConnection, expires_at: expiresAt } };
    throw new Error('UNEXPECTED_RPC:' + name);
  });
  const started = await post({ action: 'connect' }, key);
  expect(started.status).toBe(200);
  const body = await started.json();
  const authorization = new URL(body.data.authorization_url);
  expect(authorization.origin).toBe('https://accounts.google.com');
  expect(authorization.searchParams.get('scope')).toContain('https://www.googleapis.com/auth/calendar.events');
  expect(authorization.searchParams.get('scope')).not.toContain('drive');
  expect(authorization.searchParams.get('login_hint')).toBeNull();
  const cookie = started.cookies.getAll()[0];
  expect(cookie.name).not.toContain('git_tutor_google_oauth');
  const state = authorization.searchParams.get('state') ?? '';
  const keys = { currentKeyId: 'v1', currentKey: 'a'.repeat(64) };
  expect(readOAuthHandshake(keys, cookie.value, state, actor, session, Date.now(), 'tutor-calendar' as 'calendar').connection_id).toBe(consentConnection);
  expect(() => readOAuthHandshake(keys, cookie.value, state, actor, session)).toThrow('CALENDAR_AUTH_REQUIRED');
  expect(() => readOAuthHandshake(keys, cookie.value, state, actor, session, Date.now(), 'request-drive')).toThrow('CALENDAR_AUTH_REQUIRED');

  vi.stubGlobal('fetch', async (url: string) => {
    order.push('fetch');
    return Response.json(String(url).endsWith('/token') ? {
      refresh_token: 'private-refresh', access_token: 'private-access', expires_in: 3600,
      scope: 'openid email https://www.googleapis.com/auth/calendar.events',
    } : { sub: subject, email: 'tutor@example.test', email_verified: true });
  });
  port.query.mockImplementation(async (sql: string) => {
    order.push(sql);
    return { rowCount: 1, rows: [{ data: { connection_id: consentConnection, version: 1, integration_state: 'verification_required' } }] };
  });
  const finish = await callback(new NextRequest(origin + '/api/calendar/google/callback?code=synthetic&state=' + state + '&purpose=admin', {
    headers: { cookie: cookie.name + '=' + cookie.value, 'x-git-tutor-view': viewHeader() },
  }));
  expect(finish.headers.get('location')).toBe(origin + '/tutor/calendar?calendar=connected');
  expect(order.indexOf('claim_tutor_calendar_consent')).toBeGreaterThan(-1);
  expect(order.indexOf('claim_tutor_calendar_consent')).toBeLessThan(order.indexOf('fetch'));
  expect(order.find(entry => entry.includes('finish_tutor_calendar_consent'))).toBeTruthy();
  expect(order.some(entry => entry.includes('record_calendar_organizer'))).toBe(false);
  const finishCall = port.query.mock.calls.find(call => String(call[0]).includes('finish_tutor_calendar_consent'));
  expect(finishCall?.[1]).toEqual([requestId, consentConnection, expect.any(String), 'tutor@example.test', expect.any(String), 'v1', subject, false]);
  expect(finishCall?.[1][4]).not.toMatch(/private-access|private-refresh/);
  expect(JSON.stringify([...finish.headers])).not.toMatch(/private-access|private-refresh|synthetic-google-subject/);
  expect(port.probe).not.toHaveBeenCalled();
});

test('a replaced session on the shared callback is 409 and does not exchange or finish', async () => {
  port.mode = 'google';
  const requestId = randomUUID();
  const consentConnection = randomUUID();
  const expiresAt = new Date(Date.now() + 300000).toISOString();
  port.rpc.mockImplementation(async (name: string) => {
    if (name === 'begin_tutor_calendar_consent') {
      return { data: { request_id: requestId, connection_id: consentConnection, expires_at: expiresAt, command_id: randomUUID(), resource_id: requestId, version: 1 } };
    }
    throw new Error('UNEXPECTED_RPC:' + name);
  });
  const started = await post({ action: 'connect' });
  expect(started.status).toBe(200);
  const state = new URL((await started.json()).data.authorization_url).searchParams.get('state') ?? '';
  const cookie = started.cookies.getAll()[0];
  port.claims = {sub:actor, session_id:randomUUID()};
  const changed = await callback(new NextRequest(origin + '/api/calendar/google/callback?code=synthetic&state=' + state, {
    headers: { cookie: `${cookie.name}=${cookie.value}` },
  }));
  expect(changed.status).toBe(409);
  expect(changed.headers.get('x-git-tutor-session-changed')).toBe('1');
  expect(port.rpc).not.toHaveBeenCalledWith('claim_tutor_calendar_consent', expect.anything());
  expect(port.query).not.toHaveBeenCalled();
  expect(port.probe).not.toHaveBeenCalled();
});

test('production room verification runs only after the consent claim and passes the subject to finish', async () => {
  port.mode = 'google';
  port.environment = 'production';
  const requestId = randomUUID();
  const consentConnection = randomUUID();
  const expiresAt = new Date(Date.now() + 300000).toISOString();
  const order: string[] = [];
  port.rpc.mockImplementation(async (name: string) => {
    order.push(name);
    if (name === 'begin_tutor_calendar_consent') {
      return { data: { request_id: requestId, connection_id: consentConnection, expires_at: expiresAt, command_id: randomUUID(), resource_id: requestId, version: 1 } };
    }
    if (name === 'claim_tutor_calendar_consent') return { data: { request_id: requestId, connection_id: consentConnection, expires_at: expiresAt } };
    throw new Error('UNEXPECTED_RPC:' + name);
  });
  const started = await post({ action: 'reconnect', connection_id: connectionId, expected_version: 3 });
  expect(started.status).toBe(200);
  expect(port.rpc).toHaveBeenCalledWith('begin_tutor_calendar_consent', {
    p_connection_id: connectionId, p_expected_version: 3, p_idempotency_key: expect.any(String),
  });
  const state = new URL((await started.json()).data.authorization_url).searchParams.get('state') ?? '';
  const cookie = started.cookies.getAll()[0];
  port.probe.mockImplementation(async () => { order.push('probe'); return true; });
  vi.stubGlobal('fetch', async (url: string) => {
    order.push('fetch');
    return Response.json(String(url).endsWith('/token') ? {
      refresh_token: 'private-refresh', access_token: 'private-access', expires_in: 3600,
      scope: 'openid email https://www.googleapis.com/auth/calendar.events',
    } : { sub: 'synthetic-google-subject', email: 'tutor@example.test', email_verified: true });
  });
  port.query.mockImplementation(async (sql: string, args: unknown[]) => {
    order.push(sql);
    expect(args[6]).toBe('synthetic-google-subject');
    expect(args[7]).toBe(true);
    return { rowCount: 1, rows: [{ data: { connection_id: consentConnection, version: 4, integration_state: 'verified' } }] };
  });
  const finish = await callback(new NextRequest(origin + '/api/calendar/google/callback?code=synthetic&state=' + state + '&purpose=tutor', {
    headers: { cookie: `${cookie.name}=${cookie.value}`, 'x-git-tutor-view': viewHeader() },
  }));
  expect(finish.headers.get('location')).toBe(origin + '/tutor/calendar?calendar=verified');
  expect(order.indexOf('claim_tutor_calendar_consent')).toBeLessThan(order.indexOf('fetch'));
  expect(order.indexOf('fetch')).toBeLessThan(order.indexOf('probe'));
  expect(order.indexOf('probe')).toBeLessThan(order.findIndex(entry => entry.includes('finish_tutor_calendar_consent')));
  expect(port.probe).toHaveBeenCalledWith({ probe_id: requestId, calendar_id: 'primary', access_token: 'private-access' });
  expect(JSON.stringify([...finish.headers])).not.toContain('private-access');
});

test('the signed-in tutor reads and disconnects only their own calendar', async () => {
  const loaded = await get();
  expect(loaded.status).toBe(200);
  expect(loaded.headers.get('cache-control')).toContain('no-store');
  expect(await loaded.json()).toEqual({ data: ownRecord });
  expect(port.rpc).toHaveBeenCalledWith('get_my_tutor_calendar');
  expect(JSON.stringify(await (await get()).json())).not.toMatch(/google_subject|refresh_token|credential/);

  const key = randomUUID();
  const disconnected = await post({ action: 'disconnect', connection_id: connectionId, expected_version: 3 }, key);
  expect(disconnected.status).toBe(200);
  expect(port.rpc).toHaveBeenCalledWith('mutate_tutor_calendar', {
    p_action: 'disconnect',
    p_connection_id: connectionId,
    p_expected_version: 3,
    p_idempotency_key: key,
  });

  port.rpc.mockImplementation(async (name: string) => {
    if (name === 'get_my_tutor_calendar') return { data: ownRecord };
    if (name === 'mutate_tutor_calendar') return { data: null, error: { message: 'NOT_FOUND' } };
    throw new Error('UNEXPECTED_RPC:' + name);
  });
  const foreign = await post({ action: 'disconnect', connection_id: foreignId, expected_version: 1 });
  expect(foreign.status).toBe(403);
  const body = await foreign.json();
  expect(body.error.code).toBe('FORBIDDEN');
  expect(JSON.stringify(body)).not.toMatch(/NOT_FOUND|exist/);
  expect(JSON.stringify(body)).not.toContain(foreignId);
});
