import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { expectSignedInAccount } from '../helpers/browser-auth';
import { paymentFixture } from '../helpers/payments';
import { catalogFixtureIds } from '../../tools/catalog-seed';
import scenarios from '../../fixtures/domain-scenarios.json' with { type: 'json' };

const baseURL = 'http://127.0.0.1:3000';
const privacy = scenarios.scenarios.find(row => row.id === 'SCN-CUSTOMER-PRIVACY')!;
const markers = [
  privacy.private_record!.internal_note,
  privacy.private_record!.payout_destination,
  privacy.private_record!.provider_credential,
];
const forbiddenKeys = new RegExp(privacy.forbidden_key_patterns!.join('|'), 'i');
const bundleForbidden = /fee_min_minor|fee_max_minor|private_fee_rule|compensation_policy_version|tutor_fee|internal_compensation|margin_minor|payout_destination|internal_notes|provider_token|provider_credential|synthetic_internal_fee_note|synthetic_unpublished_payee|fixture_secret_never_dispatch/;
const recordFeeds = ['/learn', '/learn/bookings', '/learn/payments', '/learn/packages', '/learn/notifications', '/learn/exports'];
const recordApis = ['/api/v1/me', '/api/v1/me/enrollments', '/api/v1/notifications', '/api/v1/analytics/inquiries', '/api/v1/analytics/cohorts'];

function inspect(value: unknown, surface: string) {
  if (Array.isArray(value)) {
    for (const child of value) inspect(child, surface);
    return;
  }
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      expect(key, surface).not.toMatch(forbiddenKeys);
      inspect(child, `${surface}.${key}`);
    }
    return;
  }
  if (typeof value === 'string') {
    expect(value, surface).not.toMatch(forbiddenKeys);
    for (const marker of markers) expect(value, surface).not.toContain(marker);
  }
}

async function signIn(page: Page, actor: { id: string; email: string; password: string }) {
  await page.goto('/login');
  await page.getByLabel('Email address', { exact: true }).fill(actor.email);
  await page.getByLabel('Password', { exact: true }).fill(actor.password);
  const response = page.waitForResponse(result => result.url().endsWith('/api/auth/login') && result.request().method() === 'POST');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  expect((await response).status()).toBe(200);
  await expectSignedInAccount(page, actor.id);
}

async function watch(page: Page) {
  const scripts = new Set<string>();
  const bodies: { url: string; body: string }[] = [];
  const pending: Promise<void>[] = [];
  page.on('response', response => {
    const url = new URL(response.url());
    if (url.origin !== baseURL) return;
    if (response.status() === 200 && url.pathname.startsWith('/_next/static/') && url.pathname.endsWith('.js')) scripts.add(url.href);
    const type = response.headers()['content-type'] ?? '';
    if (!url.pathname.startsWith('/api/') || !type.includes('json')) return;
    pending.push(response.text().then(body => { bodies.push({ url: url.pathname, body }); }).catch(() => undefined));
  });
  return { scripts, bodies, settle: async () => { while (pending.length) await Promise.all(pending.splice(0)); } };
}

test('GT-1212 signed-out published prices stay readable while record feeds and browser responses exclude private markers', async ({ browser }) => {
  test.setTimeout(180000);
  const f = await paymentFixture({ isolatedLearners: true, groupTargetSize: 3 });
  try {
    const contact = (await f.database.query('select id from app_private.verified_contacts where account_id=$1 and revoked_at is null', [f.learnerActors[2].id])).rows[0].id;
    const invitation = await f.rpc('create_guardian_invitation', { p_contact_id: contact,
      p_scopes: ['profile', 'booking', 'materials', 'payments', 'notifications'],
      p_expires_at: new Date(Date.now() + 3600000).toISOString(), p_idempotency_key: randomUUID() }, f.students[0]);
    const event = await f.database.query("select payload from app_private.domain_events where aggregate_id=$1 and event_type='guardian_invitation_created'", [invitation.invitation_id]);
    await f.rpc('accept_guardian_invitation', { p_invitation_id: invitation.invitation_id, p_single_use_token: event.rows[0].payload.single_use_token, p_expected_version: 1, p_idempotency_key: randomUUID() }, f.students[2]);
    const hold = await f.hold();
    const version = (await f.database.query('select version from app_private.occurrences where id=$1', [hold.occurrenceId])).rows[0].version;
    await f.rpc('approve_tutor_fee', { p_occurrence_id: hold.occurrenceId, p_tutor_id: f.tutorId, p_fee_minor: 62500,
      p_currency: 'EGP', p_duration_minutes: 60, p_compensation_policy_version_id: catalogFixtureIds.group_pricing, p_target_tier: 3,
      p_purpose: 'initial', p_reason: privacy.private_record!.internal_note, p_expected_version: version, p_idempotency_key: randomUUID() });
    const marked = await f.database.query(`insert into app_private.audit_events(actor_account_id,command_id,action,aggregate_id,details)
      select $1, gen_random_uuid(), 'synthetic_privacy_canary', id, $2 from unnest($3::uuid[]) as rows(id) returning id`,
      [f.adminId, privacy.private_record, [f.tutorId, f.offerId, hold.quoteId, hold.enrollmentId]]);
    expect(marked.rows).toHaveLength(4);

    const visitor = await browser.newContext({ baseURL });
    try {
      const page = await visitor.newPage();
      const seen = await watch(page);
      await page.goto('/subjects');
      await expect(page.getByRole('heading', { name: 'Start with your subject.' })).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Computer Science', exact: true })).toBeVisible();
      await page.goto('/offers');
      await expect(page.getByRole('table', { name: 'Individual and group tuition' })).toContainText('650');
      for (const price of ['650', '575', '550', '500']) await expect(page.getByRole('table', { name: 'Individual and group tuition' })).toContainText(price);
      await expect(page.getByRole('main')).toContainText('90–105 minutes');
      for (const path of recordFeeds) {
        await page.goto(path);
        await expect(page).toHaveURL(url => url.origin === baseURL && url.pathname === '/login');
      }
      for (const path of recordApis) {
        const response = await page.request.get(path);
        expect(response.status(), path).toBe(401);
        const body = await response.json();
        expect(body, path).not.toHaveProperty('data');
        inspect(body, path);
      }
      await seen.settle();
      for (const captured of seen.bodies) {
        expect(captured.body, captured.url).not.toMatch(bundleForbidden);
        inspect(JSON.parse(captured.body), captured.url);
      }
      expect(seen.scripts.size).toBeGreaterThan(0);
      for (const url of seen.scripts) expect((await (await visitor.request.get(url)).text()).match(bundleForbidden)?.[0], url).toBeUndefined();
      expect(await page.content()).not.toMatch(bundleForbidden);
    } finally { await visitor.close(); }

    for (const actor of [f.learnerActors[0], f.learnerActors[2]]) {
      const context = await browser.newContext({ baseURL });
      try {
        const page = await context.newPage();
        const seen = await watch(page);
        await signIn(page, actor);
        const pages = ['/learn', `/learn/bookings/${hold.enrollmentId}`, '/learn/payments', '/learn/notifications', '/offers', `/tutors/${f.tutorId}`];
        if (actor.id === f.learnerActors[0].id) pages.push(`/learn/packages/${f.purchaseId}`);
        for (const path of pages) {
          const response = await page.goto(path);
          expect(response?.status(), path).toBeLessThan(400);
          expect(await page.content(), path).not.toMatch(bundleForbidden);
        }
        const reads: [string, number][] = [
          ['/api/v1/me', 200],
          ['/api/v1/me/enrollments', 200],
          ['/api/v1/notifications', 200],
          [`/api/v1/public/offers?offer_id=${f.offerId}`, 200],
          [`/api/v1/public/tutors/${f.tutorId}`, 200],
          [`/api/v1/analytics/inquiries?learner_id=${f.learnerId}`, 403],
          [`/api/v1/analytics/cohorts?from=2026-01-01&to=2026-01-31&as_of=${encodeURIComponent(new Date().toISOString())}`, 403],
        ];
        for (const [path, status] of reads) {
          const response = await page.request.get(path);
          expect(response.status(), path).toBe(status);
          const body = await response.json();
          if (status === 403) expect(body, path).not.toHaveProperty('data');
          else expect(body, path).toHaveProperty('data');
          inspect(body, path);
        }
        // APIRequestContext does not emit page response events. Exercise the browser session too.
        const me = await page.evaluate(async () => {
          const response = await fetch('/api/v1/me', { cache: 'no-store' });
          return { status: response.status, body: await response.json() };
        });
        expect(me.status).toBe(200);
        expect(me.body.data.account_id).toBe(actor.id);
        await seen.settle();
        expect(seen.bodies.some(item => item.url === '/api/v1/me')).toBe(true);
        for (const captured of seen.bodies) {
          expect(captured.body, captured.url).not.toMatch(bundleForbidden);
          if (captured.url.startsWith('/api/')) inspect(JSON.parse(captured.body), captured.url);
        }
        expect(seen.scripts.size).toBeGreaterThan(0);
        for (const url of seen.scripts) expect((await (await context.request.get(url)).text()).match(bundleForbidden)?.[0], url).toBeUndefined();
      } finally { await context.close(); }
    }
  } finally { await f.close(); }
});
