import { randomUUID } from 'node:crypto';
import { expect, test, vi } from 'vitest';
vi.mock('server-only', () => ({}));
import { createOAuthHandshake, readOAuthHandshake, googleAuthorizationUrl, exchangeGoogleCode, refreshGoogleAccessToken, googleScopes, requestDriveOwner } from '../../src/server/google-oauth';

const keys = { currentKeyId: 'v1', currentKey: 'a'.repeat(64) };
const context = { request_id: randomUUID(), connection_id: randomUUID(), actor_id: randomUUID(), session_id: randomUUID(), expires_at: new Date(Date.now() + 600000).toISOString() };
const config = { client_id: 'synthetic-id', client_secret: 'synthetic-secret', redirect_uri: 'http://localhost:3000/api/drive/google/callback' };
const driveScope = googleScopes.join(' ');

test('OAuth state binds original actor/session, expiry and PKCE without disclosing the verifier in the URL', () => {
  const handshake = createOAuthHandshake(keys, context, 'request-drive');
  const current = readOAuthHandshake(keys, handshake.cookie, handshake.state, context.actor_id, context.session_id, Date.now(), 'request-drive');
  const url = new URL(googleAuthorizationUrl(config, handshake, 'request-drive'));
  expect(url.origin).toBe('https://accounts.google.com'); expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  expect(url.searchParams.get('prompt')?.split(' ')).toEqual(expect.arrayContaining(['select_account', 'consent']));
  expect(url.searchParams.get('scope')).toBe(driveScope);
  expect(url.searchParams.get('login_hint')).toBe(requestDriveOwner);
  expect(url.searchParams.get('redirect_uri')).toBe(config.redirect_uri);
  expect(url.searchParams.get('state')).toBe(handshake.state); expect(url.toString()).not.toContain(current.code_verifier);
  expect(url.toString()).not.toContain(config.client_secret);
  expect(() => readOAuthHandshake(keys, handshake.cookie, handshake.state, context.actor_id, context.session_id)).toThrow('DRIVE_AUTH_REQUIRED');
  for (const [state, actor, session, now] of [['wrong', context.actor_id, context.session_id, Date.now()], [handshake.state, randomUUID(), context.session_id, Date.now()], [handshake.state, context.actor_id, randomUUID(), Date.now()], [handshake.state, context.actor_id, context.session_id, Date.now() + 700000]] as const) expect(() => readOAuthHandshake(keys, handshake.cookie, state, actor, session, now, 'request-drive')).toThrow('DRIVE_AUTH_REQUIRED');
});

test('code exchange uses the bound verifier and requires the verified Drive owner and all granted scopes', async () => {
  const calls: string[] = [];
  const http: typeof fetch = async (url, options) => {
    calls.push(String(url));
    if (String(url).includes('/token')) { expect(new URLSearchParams(String(options?.body)).get('code_verifier')).toBe('bound-verifier'); return Response.json({ access_token: 'synthetic-access', refresh_token: 'synthetic-refresh', expires_in: 3600, scope: driveScope }); }
    return Response.json({ sub: 'synthetic-owner', email: requestDriveOwner, email_verified: true });
  };
  expect(await exchangeGoogleCode(config, 'synthetic-code', 'bound-verifier', http, 'request-drive')).toMatchObject({ google_subject: 'synthetic-owner', organizer_email: requestDriveOwner, tokens: { refresh_token: 'synthetic-refresh' } });
  expect(calls).toEqual(['https://oauth2.googleapis.com/token', 'https://openidconnect.googleapis.com/v1/userinfo']);
  await expect(exchangeGoogleCode(config, 'code', 'verifier', async () => Response.json({ access_token: 'synthetic-access', refresh_token: 'synthetic-refresh', expires_in: 3600, scope: 'openid email' }), 'request-drive')).rejects.toThrow('DRIVE_AUTH_REQUIRED');
});

test('Drive refuses extra scopes at exchange, cache reuse, and refresh', async () => {
  const scopes = [...googleScopes, 'https://www.googleapis.com/auth/calendar.events'];
  const http = vi.fn(async () => Response.json({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600, scope: scopes.join(' ') }));
  await expect(exchangeGoogleCode(config, 'code', 'verifier', http, 'request-drive')).rejects.toThrow('DRIVE_AUTH_REQUIRED');
  expect(http).toHaveBeenCalledTimes(1);
  http.mockClear();
  await expect(refreshGoogleAccessToken(config, { scopes, refresh_token: 'refresh', access_token: 'cached', expires_at: new Date(Date.now() + 3600000).toISOString() }, http, 'request-drive')).rejects.toThrow('DRIVE_AUTH_REQUIRED');
  expect(http).not.toHaveBeenCalled();
  await expect(refreshGoogleAccessToken(config, { scopes: [...googleScopes], refresh_token: 'refresh' }, http, 'request-drive')).rejects.toThrow('DRIVE_AUTH_REQUIRED');
});

test.each([
  { email: requestDriveOwner, email_verified: true },
  { sub: ' ', email: requestDriveOwner, email_verified: true },
  { sub: 'synthetic-owner', email: requestDriveOwner, email_verified: false },
  { sub: 'synthetic-owner', email: 'other@example.test', email_verified: true },
])('refuses incomplete, unverified, or non-owner Google account identity', async identity => {
  const mockFetch: typeof fetch = async url => Response.json(String(url).endsWith('/token') ? {
    access_token: 'synthetic-access', refresh_token: 'synthetic-refresh', expires_in: 3600,
    scope: driveScope,
  } : identity);
  await expect(exchangeGoogleCode(config, 'code', 'verifier', mockFetch, 'request-drive')).rejects.toThrow('DRIVE_AUTH_REQUIRED');
});
