import { mkdir } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { expectSignedInAccount } from '../helpers/browser-auth';
import { privateGroupFixture } from '../helpers/private-groups';
import { loadLocalSupabase } from '../helpers/supabase';

test('replying to a request with a private group keeps its session', async ({ page }, info) => {
  test.setTimeout(180_000);
  const f = await privateGroupFixture();
  try {
    const requestId = await f.request();
    const { occurrence_id: occurrenceId } = await f.create(requestId);
    const staff = loadLocalSupabase().actors.cs_a;
    await page.goto('/login');
    await page.getByLabel('Email address', { exact: true }).fill(staff.email);
    await page.getByLabel('Password', { exact: true }).fill(staff.password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expectSignedInAccount(page, staff.id);
    await page.goto(`/service/requests?request=${requestId}`);

    // The form starts on what the request already has, so a plain reply changes nothing else.
    await expect(page.getByLabel('Next step', { exact: true })).toHaveValue('matched');
    const session = page.getByLabel('Proposed session', { exact: true });
    await expect(session).toHaveValue(occurrenceId);
    await expect(session.locator('option:checked')).toContainText('Current session');
    await expect(page.getByText('Keep this next step', { exact: false })).toBeVisible();
    await expect(page.getByText('If its private group was created', { exact: false })).toBeVisible();
    await expect(page.getByText('Create a private group for friends', { exact: true })).toHaveCount(0);
    await mkdir('.local/screenshots', { recursive: true });
    await page.screenshot({ path: `.local/screenshots/private-group-reply-${info.project.name}.png`, fullPage: true });

    await page.getByLabel('Reply to the student or parent', { exact: true }).fill('Your group session is ready.');
    const saved = page.waitForResponse(result => new URL(result.url()).pathname === `/api/v1/requests/${requestId}/review` && result.request().method() === 'POST');
    await page.getByRole('button', { name: 'Save review and reply', exact: true }).click();
    expect((await saved).status()).toBe(200);
    await expect(page.locator('p').filter({ hasText: /^Your group session is ready\.$/ })).toBeVisible();
    const row = (await f.database.query('select state, matched_occurrence_id from app_private.tutoring_requests where id=$1', [requestId])).rows[0];
    expect(row).toEqual({ state: 'matched', matched_occurrence_id: occurrenceId });

    await page.getByRole('button', { name: 'العربية', exact: true }).click();
    await expect(page.getByLabel('الخطوة الجاية', { exact: true })).toHaveValue('matched');
    await expect(page.getByLabel('الحصة المقترحة', { exact: true }).locator('option:checked')).toContainText('الحصة الحالية');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  } finally { await f.close(); }
});
