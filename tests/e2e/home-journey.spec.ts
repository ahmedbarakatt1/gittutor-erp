import { expect, test } from '@playwright/test';
import { loadLocalSupabase } from '../helpers/supabase';
import { expectSignedInAccount } from '../helpers/browser-auth';

test.use({ trace: 'off' });

test('compact navigation keeps account access visible and returns keyboard focus', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 740 });
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: 'Main navigation' });
  const toggle = nav.getByRole('button', { name: 'Menu' });
  await expect(nav.getByRole('link', { name: 'My account' })).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.click();
  const subjects = nav.getByRole('link', { name: 'Subjects' });
  await subjects.focus();
  await page.keyboard.press('Escape');
  await expect(toggle).toBeFocused();
  await expect(subjects).toBeHidden();
  await page.getByRole('button', { name: 'العربية' }).click();
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await page.getByRole('button', { name: 'القائمة', exact: true }).click();
  await page.getByRole('link', { name: 'الأسعار', exact: true }).click();
  await expect(page).toHaveURL(/#formats$/);
  await expect(page.getByRole('button', { name: 'القائمة', exact: true })).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('link', { name: 'علوم الحاسب', exact: true })).toHaveAttribute('href', '/learn/requests?topic=Computer%20Science');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
});

test('a subject starts a private request and survives the sign-in handoff', async ({ page }) => {
  await page.goto('/');
  for (const topic of ['Computer Science', 'Engineering', 'Business', 'Business Intelligence']) {
    const link = page.locator('#subjects').getByRole('link', { name: topic, exact: true });
    await expect(link).toHaveAttribute('href', `/learn/requests?topic=${encodeURIComponent(topic)}`);
    await expect(link).toHaveAccessibleDescription(/\S+/);
  }
  await page.getByRole('link', { name: 'Computer Science', exact: true }).click();
  await expect(page).toHaveURL(url => url.pathname === '/login' && url.searchParams.get('return_to') === '/learn/requests?topic=Computer+Science');
  const learner = loadLocalSupabase().actors.learner_a;
  const submissions: string[] = [];
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/v1/requests') submissions.push(request.method());
  });
  await page.getByLabel('Email address', { exact: true }).fill(learner.email);
  await page.getByLabel('Password', { exact: true }).fill(learner.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expectSignedInAccount(page, learner.id);
  await expect(page.getByLabel('Subject or topic', { exact: true })).toHaveValue('Computer Science');
  expect(submissions).toEqual([]);
});
