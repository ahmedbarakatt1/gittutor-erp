import { expectSignedInAccount } from '../helpers/browser-auth';
import { expect, test, type Page } from '@playwright/test';

import { mkdir } from 'node:fs/promises';
import { loadLocalSupabase } from '../helpers/supabase';
import { formatCairoInstant } from '../../src/modules/booking/scheduling';
test.use({ trace: 'off', screenshot: 'off' });
async function login(page: Page, label: string) { const actor = loadLocalSupabase().actors[label]; await page.goto('/login'); await page.getByLabel('Email address', { exact: true }).fill(actor.email); await page.getByLabel('Password', { exact: true }).fill(actor.password); const response = page.waitForResponse(row => new URL(row.url()).pathname === '/api/auth/login' && row.request().method() === 'POST'); await page.getByRole('button', { name: 'Sign in', exact: true }).click(); expect((await response).status()).toBe(200); await expectSignedInAccount(page, actor.id); }
test('retired campaign links resolve to Finance; staff reports and learner boundaries remain intact', async ({ page, browser }, info) => {
  test.setTimeout(90000); const separate = await browser.newContext({ baseURL: 'http://127.0.0.1:3000' });
  try {
    await login(page, 'admin_a');
    await page.goto('/admin/campaigns');
    await expect(page).toHaveURL(/\/admin\/finance(?:#marketing-budget)?$/);
    await expect(page.getByRole('link',{name:'Campaigns',exact:true})).toHaveCount(0);
    await expect(page.getByRole('heading',{name:'Campaigns',exact:true})).toHaveCount(0);
    await page.goto('/admin/students');
    await expect(page.getByRole('heading',{name:'Student progression',exact:true}).first()).toBeVisible();
    await expect(page.getByRole('link',{name:'Campaigns',exact:true})).toHaveCount(0);
    const download = page.waitForEvent('download');
    await page.getByRole('button',{name:'Export this complete cohort'}).click();
    const stream = await (await download).createReadStream(); let csv = '';
    for await (const chunk of stream!) csv += chunk.toString();
    expect(csv).toContain('"learner_id","learner_name","first_inquiry_id"');
    expect(csv).not.toMatch(/tutor_fee|margin|payout_destination/);
    await page.goto('/admin/team'); await expect(page.getByText(/Staffed-hours coverage is unknown/)).toBeVisible();
    await expect(page.getByText('Teaching time', { exact: true })).toBeVisible();
    await page.locator('summary').filter({ hasText: 'Tutor capacity' }).click();
    await expect(page.getByText('Availability uses each tutor’s current saved schedule.')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); await mkdir('.local/screenshots', { recursive: true }); await page.screenshot({ path: `.local/screenshots/t12-team-${info.project.name}.png`, fullPage: true });
    await page.goto('/admin/finance'); const now = formatCairoInstant(new Date().toISOString()); await page.getByLabel('From business date (Cairo)', { exact: true }).fill(now.local_date); await page.getByLabel('Through business date (Cairo)', { exact: true }).fill(now.local_date); await page.getByLabel('Records known as of (Cairo time)', { exact: true }).fill(`${now.local_date}T${now.local_time}`); await page.getByRole('button', { name: 'Review this period', exact: true }).click(); await expect(page.getByText('Gross tutor pay outstanding', { exact: true })).toBeVisible(); await expect(page.getByRole('heading', { name: 'Cash close investigations', exact: true })).toBeVisible(); await expect(page.getByText('Tutor advances', { exact: true })).toBeVisible(); expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const learner = await separate.newPage(); await login(learner, 'learner_a'); const response = await learner.request.get(`/api/v1/analytics/cohorts?from=2026-01-01&to=2026-01-31&as_of=${encodeURIComponent(new Date().toISOString())}`); expect(response.status()).toBe(403); expect(await response.text()).not.toMatch(/tutor_fee|margin|payout_destination|learner_name/); await learner.goto('/admin/campaigns'); await expect(learner).toHaveURL(/\/learn$/);
    await expectSignedInAccount(learner, loadLocalSupabase().actors.learner_a.id);
    await expect(learner.getByRole('heading', { name: 'Campaigns', exact: true })).toHaveCount(0);
  } finally { await separate.close(); }
});
