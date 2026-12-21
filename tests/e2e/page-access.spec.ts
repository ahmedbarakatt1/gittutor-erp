import { readdirSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { expectSignedInAccount } from '../helpers/browser-auth';
import { loadLocalSupabase } from '../helpers/supabase';

test.use({ trace: 'off', screenshot: 'off' });

// An added page must have a known audience. Never infer public access from HTTP 200 alone.
// /auth/activate-tutor is intentionally signed-out: an invited tutor has no account until the single-use code is claimed.
const publicPages = new Set(['/', '/apply-to-teach', '/auth/activate-tutor', '/auth/recover', '/auth/session-ended',
  '/auth/verify', '/login', '/offers', '/signup', '/subjects', '/support']);
const sample = 'ab915e6c-c35f-4b42-9242-14d71f386cfb';
const pages = readdirSync('src/app', { recursive: true, encoding: 'utf8' })
  .map(file => file.replaceAll('\\', '/'))
  .filter(file => file === 'page.tsx' || file.endsWith('/page.tsx'))
  .map(file => '/' + file.replace(/\/?page\.tsx$/, '')).sort();

const workspaces = { admin: 'admin_a', learn: 'learner_a', tutor: 'tutor_a', service: 'cs_a' };
for (const [workspace, actorName] of Object.entries(workspaces)) {
  test(`signed-in ${workspace} can navigate every fixed workspace route`, async ({ page, baseURL }) => {
    test.setTimeout(150_000);
    const actor = loadLocalSupabase().actors[actorName];
    await page.goto('/login');
    await page.getByLabel('Email address', { exact: true }).fill(actor.email);
    await page.getByLabel('Password', { exact: true }).fill(actor.password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expectSignedInAccount(page, actor.id);
    if (workspace === 'admin') {
      const toggle = page.getByRole('navigation').getByRole('button', { name: /^Menu/ });
      if (await toggle.isVisible()) await toggle.click();
      const search = page.getByRole('searchbox', { name: 'Find a page' });
      await search.fill('العُملاء');
      await search.press('ArrowDown');
      const customers = page.locator('nav a[href="/admin/customers"]');
      await expect(customers).toBeFocused();
      await customers.press('Escape');
      await expect(search).toBeFocused();
      await expect(search).toHaveValue('');
      await search.fill('Customers');
      await search.press('Enter');
      await expect(page).toHaveURL(`${baseURL}/admin/customers`);
    }
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.name));
    const routes = pages.filter(path => path.split('/')[1] === workspace && !path.includes('['));
    expect(routes).toContain(`/${workspace}`);
    for (const path of routes) {
      await test.step(path, async () => {
        const response = await page.goto(path);
        const expected = path === '/admin/campaigns' ? '/admin/finance#marketing-budget' : path;
        await expect.soft(page, path).toHaveURL(`${baseURL}${expected}`);
        expect.soft(response?.status(), path).toBe(200);
        await expect.soft(page.locator('main h1').first(), path).toBeVisible();
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        expect.soft(overflow, path).toBeLessThanOrEqual(1);
        expect.soft(errors.splice(0), path).toEqual([]);
      });
    }
  });
}

test('every page has an explicit signed-out destination', async ({ page, baseURL }) => {
  test.setTimeout(360_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.name));
  for (const path of pages) {
    await test.step(path, async () => {
      const target = path.replace('[id]', sample);
      const response = await page.goto(target, { waitUntil: 'domcontentloaded' });
      const url = new URL(page.url());
      expect.soft(url.origin, path).toBe(baseURL);
      expect.soft(response?.status(), path).toBe(200);
      if (publicPages.has(path)) {
        expect.soft(url.pathname, path).toBe(path);
        await expect.soft(page.locator('h1').first(), path).toBeVisible();
      } else {
        await expect.soft(page, path).toHaveURL(url => url.origin === baseURL && url.pathname === '/login' && !url.searchParams.has('reason'));
        if (['/learn/bookings/[id]', '/learn/exports', '/learn/files', '/learn/notifications', '/learn/support'].includes(path)) {
          expect.soft(new URL(page.url()).searchParams.get('return_to'), path).toBe(target);
        }
      }
      expect.soft(errors.splice(0), path).toEqual([]);
    });
  }
});
