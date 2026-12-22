import { captureSessionAccess } from '../helpers/session-access';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { tutorCalendarFixture } from '../helpers/tutor-calendar';

import { expectSignedInAccount } from '../helpers/browser-auth';

const baseURL = 'http://127.0.0.1:3000';


// The site language cookie name is read from the application source so the
// browser check stays aligned with the real cookie instead of hardcoding it.
const languageSource = readFileSync(resolve('src/locales/language.ts'), 'utf8');
const languageCookieName = /languageCookie\s*=\s*['"]([^'"]+)['"]/.exec(languageSource)?.[1] ?? 'git_tutor_language';

async function signIn(page: Page, actor: { id: string; email: string; password: string }) {
  await page.goto('/login');
  await page.getByLabel('Email address', { exact: true }).fill(actor.email);
  await page.getByLabel('Password', { exact: true }).fill(actor.password);
  const response = page.waitForResponse(result => result.url().endsWith('/api/auth/login') && result.request().method() === 'POST');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  expect((await response).status()).toBe(200);
  await expectSignedInAccount(page, actor.id);
}

async function setSiteLanguage(page: Page, language: 'en' | 'ar') {
  await page.context().addCookies([{ name: languageCookieName, value: language, url: baseURL }]);
}

async function joinSavedLink(page: Page, occurrenceId: string, roomUrl: string) {
  await page.route(/https:\/\/[^/]*example\.test\//, route => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>Session meeting</title><p>Synthetic destination</p>' }));
  await page.route(/meet\.google\.com|googleapis\.com|calendar\.google\.com/, route => route.abort('blockedbyclient'));
  let opened = false;
  page.on('popup', () => { opened = true; });
  const access = await captureSessionAccess(page, occurrenceId);
  await page.getByRole('region', { name: 'Session meeting', exact: true }).getByRole('button', { name: 'Join session', exact: true }).click();
  const accessResponse = await access();
  expect(accessResponse.status()).toBe(200);
  const body = await accessResponse.json();
  expect(body.data).toMatchObject({ join_url: roomUrl, integration_state: 'manual', meeting_generation: body.data.occurrence_version });
  expect(JSON.stringify(body)).not.toMatch(/provider_token|refresh_token|authorization_url|fee_minor/);
  await expect(page).toHaveURL(roomUrl);
  expect(opened).toBe(false);
}

test.use({trace:'off'});
test('a tutor opens a lesson from the Cairo calendar and both participants join the pasted link without connecting Google', async ({ browser }, info) => {
  test.setTimeout(180000);
  const f = await tutorCalendarFixture();
  const tutor = await browser.newContext({ baseURL, viewport: info.project.use.viewport });
  const learner = await browser.newContext({ baseURL, viewport: info.project.use.viewport });
  try {
    const [seat, other] = f.tutors;
    const t = await tutor.newPage(), l = await learner.newPage();
    await signIn(t, seat.actor);
    await expect(t.locator('a[href="/tutor/calendar"]:visible')).toHaveCount(0);
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date(seat.startAt));
    await t.goto(`/tutor/schedule?week=${day}`);
    const calendar = t.getByRole('region', { name: 'Teaching calendar' });
    await expect(calendar.getByRole('time')).not.toHaveCount(0);
    await expect(calendar.locator(`a[href*="${other.occurrenceId}"]`)).toHaveCount(0);
    const lesson = calendar.locator(`a[href*="${seat.occurrenceId}"]`);
    await expect(lesson).toBeVisible();
    await calendar.getByRole('link', { name: 'Next week' }).click();
    await expect(lesson).toHaveCount(0);
    await calendar.getByRole('link', { name: 'Previous week' }).click();
    await expect(lesson).toBeVisible();
    await setSiteLanguage(t, 'ar');
    await t.reload();
    const arabicCalendar = t.getByRole('region', { name: 'تقويم الحصص' });
    await expect(arabicCalendar.locator('time')).toHaveCount(7);
    await expect(arabicCalendar.getByRole('link', { name: 'الأسبوع الجاي' })).toBeVisible();
    expect(await arabicCalendar.evaluate(el => getComputedStyle(el).direction === 'rtl' && el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await setSiteLanguage(t, 'en');
    await t.reload();
    await lesson.click();
    const roomUrl = 'https://session.example.test/Room/AbC?Code=KeepCase#Section';
    const room = t.getByRole('region', { name: 'Session meeting', exact: true });
    await expect(room.getByRole('heading', { name: 'Session meeting', exact: true })).toBeVisible();
    await room.getByLabel('Session link', { exact: true }).fill(roomUrl);
    await room.getByRole('button', { name: 'Save session link', exact: true }).click();
    await expect(room.getByText('Session link saved.', { exact: true })).toBeVisible();
    await signIn(l, seat.learner);
    await l.goto(`/learn/bookings/${seat.enrollmentId}`);
    for (const p of [t, l]) await joinSavedLink(p, seat.occurrenceId, roomUrl);
  } finally { await tutor.close(); await learner.close(); await f.close(); }
});

test('meeting polling keeps a pasted draft through transient failures and clears it when access is denied', async ({ browser }, info) => {
  test.setTimeout(180000);
  const f = await tutorCalendarFixture();
  const context = await browser.newContext({ baseURL, viewport: info.project.use.viewport });
  try {
    const [seat] = f.tutors, p = await context.newPage();
    await signIn(p, seat.actor);
    let mode: 'live' | 'unavailable' | 'offline' | 'denied' = 'live', denials = 0;
    await p.route(url => url.pathname === `/api/v1/occurrences/${seat.occurrenceId}/meeting`, route => {
      if (mode === 'live') return route.continue();
      if (mode === 'offline') return route.abort('connectionfailed');
      if (mode === 'denied') denials += 1;
      return route.fulfill({ status: mode === 'denied' ? 403 : 503, json: { error: { code: 'SYNTHETIC_FAILURE' } } });
    });
    await p.clock.install();
    await p.goto(`/tutor/schedule?occurrence=${seat.occurrenceId}`);
    const room = p.getByRole('region', { name: 'Session meeting', exact: true });
    const link = room.getByLabel('Session link', { exact: true });
    const save = room.getByRole('button', { name: 'Save session link', exact: true });
    const remove = room.getByRole('button', { name: 'Remove link', exact: true });
    const alert = room.getByRole('alert').filter({ hasText: 'Session meeting details are unavailable.' });
    const draft = 'https://session.example.test/Draft/AbC?Code=KeepCase#Section';
    await link.fill(draft);
    for (const failure of ['unavailable', 'offline'] as const) {
      mode = failure;
      await p.clock.runFor(15000);
      await expect(alert).toBeVisible();
      await expect(link).toHaveValue(draft);
      await expect(save).toBeDisabled();
      await expect(remove).toBeDisabled();
      mode = 'live';
      await p.clock.runFor(15000);
      await expect(alert).toHaveCount(0);
      await expect(link).toHaveValue(draft);
      await expect(save).toBeEnabled();
      await expect(remove).toBeEnabled();
    }
    mode = 'denied';
    await p.clock.runFor(15000);
    await expect(alert).toBeVisible();
    await expect(link).toHaveCount(0);
    await expect(save).toHaveCount(0);
    const settled = denials;
    expect(settled).toBeGreaterThan(0);
    await p.clock.runFor(30000);
    expect(denials).toBe(settled);
  } finally { await context.close(); await f.close(); }
});

test('independent tutor timetables and learner joins across reassignment', async ({ browser }, info) => {
  test.setTimeout(180000);
  const f = await tutorCalendarFixture(), contexts: BrowserContext[] = [], tutors: Page[] = [], learners: Page[] = [];
  const urls = [
    'https://session.example.test/tutor-a/Room/AbC?Code=KeepCase#Seat',
    'https://session.example.test/tutor-b/Room/ZyX?Code=KeepCase#Seat',
  ];
  const replacementUrl = 'https://session.example.test/cover/ZyX?Code=KeepCase#Moved';
  const access = (p: Page, id: string) => p.request.get(`/api/v1/occurrences/${id}/meeting/access`);
  try {
    for (const s of f.tutors) {
      for (const [actor, pages] of [[s.actor, tutors], [s.learner, learners]] as const) {
        const c = await browser.newContext({ baseURL }); contexts.push(c); const p = await c.newPage(); await signIn(p, actor); pages.push(p);
      }
    }
    for (const [i, s] of f.tutors.entries()) {
      const p = tutors[i];
      const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date(s.startAt));
      await p.goto(`/tutor/schedule?week=${day}`);
      const calendar = p.getByRole('region', { name: 'Teaching calendar' });
      await expect(calendar.locator(`a[href*="${s.occurrenceId}"]`)).toBeVisible();
      await expect(calendar.locator(`a[href*="${f.tutors[1 - i].occurrenceId}"]`)).toHaveCount(0);
      await expect(p.getByRole('button', { name: /connect google account|connect calendar|reconnect google/i })).toHaveCount(0);
      // Manual links retired the route entirely; it is no longer an admin-only endpoint.
      expect((await p.request.get('/api/v1/calendar/connections')).status()).toBe(404);
      await p.goto(`/tutor/schedule?occurrence=${s.occurrenceId}`);
      const room = p.getByRole('region', { name: 'Session meeting', exact: true });
      const pending = await p.request.get(`/api/v1/occurrences/${s.occurrenceId}/meeting?view=tutor`);
      expect(pending.status()).toBe(200);
      const pendingMeeting = (await pending.json()).data;
      expect(pendingMeeting).toMatchObject({ reason: 'INSTRUCTOR_LINK_REQUIRED', integration_state: 'manual', can_join: false, meeting_generation: pendingMeeting.occurrence_version });
      await room.getByLabel('Session link', { exact: true }).fill(urls[i]);
      await room.getByRole('button', { name: 'Save session link', exact: true }).click();
      await expect(room.getByText('Session link saved.', { exact: true })).toBeVisible();
    }
    for (const [i, s] of f.tutors.entries()) {
      const own = await access(learners[i], s.occurrenceId);
      expect(own.status()).toBe(200);
      expect((await own.json()).data).toMatchObject({ join_url: urls[i], integration_state: 'manual' });
      const other = await access(learners[1 - i], s.occurrenceId);
      expect([403, 404]).toContain(other.status());
      expect(await other.text()).not.toContain('session.example.test');
    }
    await learners[0].goto(`/learn/bookings/${f.tutors[0].enrollmentId}`);
    await joinSavedLink(learners[0], f.tutors[0].occurrenceId, urls[0]);
    const p = tutors[0], [a, b] = f.tutors;
    for (const width of [1280, 360, 390]) for (const lang of ['en', 'ar'] as const) {
      await p.setViewportSize({ width, height: 800 });
      await setSiteLanguage(p, lang);
      const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date(a.startAt));
      await p.goto(`/tutor/schedule?week=${day}`);
      await expect(p.getByRole('region', { name: lang === 'ar' ? 'تقويم الحصص' : 'Teaching calendar' })).toBeVisible();
      expect(await p.locator('html').getAttribute('dir')).toBe(lang === 'ar' ? 'rtl' : 'ltr');
      expect(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await p.screenshot({ path: info.outputPath(`calendar-${width}-${lang}.png`) });
    }
    await f.rescheduleFirstAwayFromOverlap();
    await f.reassignFirstToSecond();
    const revoked = await access(learners[0], a.occurrenceId);
    expect(revoked.ok()).toBe(false);
    expect(await revoked.text()).not.toContain(urls[0]);
    await tutors[1].goto(`/tutor/schedule?occurrence=${a.occurrenceId}`);
    const cover = tutors[1].getByRole('region', { name: 'Session meeting', exact: true });
    await cover.getByLabel('Session link', { exact: true }).fill(replacementUrl);
    await cover.getByRole('button', { name: 'Save session link', exact: true }).click();
    await expect(cover.getByText('Session link saved.', { exact: true })).toBeVisible();
    const replaced = await access(learners[0], a.occurrenceId);
    expect((await replaced.json()).data).toMatchObject({ join_url: replacementUrl, integration_state: 'manual' });
    const untouched = await access(learners[1], b.occurrenceId);
    expect((await untouched.json()).data.join_url).toBe(urls[1]);
    expect((await f.database.query("select count(*)::int n from app_private.domain_events e join app_private.outbox_jobs j on j.event_id=e.id where e.aggregate_id = any($1::uuid[]) and j.purpose='calendar.sync'", [f.tutors.map(seat => seat.occurrenceId)])).rows[0].n).toBe(0);
  } finally { await Promise.all(contexts.map(c => c.close())); await f.close(); }
});
