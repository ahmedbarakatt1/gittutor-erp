import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { expectSignedInAccount } from '../helpers/browser-auth';
import { adminDatabase, authClient, loadLocalSupabase } from '../helpers/supabase';

test.use({ trace: 'off', screenshot: 'off' });

const unanswerable = 'Is there a projector in the study room?';

async function signInAsAgent(page: Page) {
  const actor = loadLocalSupabase().actors.cs_a;
  await page.goto('/login');
  await page.getByLabel('Email address', { exact: true }).fill(actor.email);
  await page.getByLabel('Password', { exact: true }).fill(actor.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expectSignedInAccount(page, actor.id);
  await page.goto('/service/support');
}
async function startConversation(page: Page, topic: string) {
  await page.goto('/support');
  await page.getByRole('button', { name: 'Start a conversation', exact: true }).click();
  await page.getByLabel('What can we help with?', { exact: true }).fill(topic);
  await page.getByRole('button', { name: 'Start a conversation', exact: true }).click();
  await expect(page.getByRole('heading', { name: topic, exact: true })).toBeVisible();
}
async function ask(page: Page, text: string) {
  await page.getByLabel('Your message', { exact: true }).fill(text);
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.getByLabel('Conversation transcript')).toContainText(text);
}

test('GT-1101 an unanswered question opens one handoff that reaches staff with the attempted answer', async ({ browser }, info) => {
  test.setTimeout(90000);
  const database = await adminDatabase();
  const contexts = await Promise.all([0, 1].map(() => browser.newContext({ viewport: info.project.use.viewport })));
  try {
    const [customer, staff] = await Promise.all(contexts.map(context => context.newPage()));
    const topic = `Synthetic handoff ${randomUUID().slice(0, 8)}`;
    const backlog = async () => (await database.query("select count(*)::int as n from app_private.conversations where state='waiting' and owner_account_id is null")).rows[0].n as number;
    const before = await backlog();

    await startConversation(customer, topic);
    await ask(customer, 'How do I book a session?');
    await expect(customer.getByLabel('Conversation transcript')).toContainText('saved quote');
    expect(await backlog()).toBe(before);
    await ask(customer, unanswerable);
    await expect(customer.getByLabel('Conversation transcript')).toContainText('Your request is waiting for a person.');
    await expect(customer.getByText('A person is handling this request. FAQ replies are paused.', { exact: true })).toBeVisible();
    await ask(customer, 'I still need to know about the projector.');
    expect(await backlog()).toBe(before + 1);

    await signInAsAgent(staff);
    const queued = staff.getByRole('button', { name: new RegExp(topic) });
    await expect(queued).toHaveCount(1);
    await queued.click();
    for (const line of ['How do I book a session?', 'saved quote', unanswerable]) await expect(staff.getByLabel('Conversation transcript')).toContainText(line);
    await staff.getByRole('button', { name: 'Take ownership', exact: true }).click();
    await expect(staff.getByRole('button', { name: 'Take ownership', exact: true })).toHaveCount(0);
    await expect.poll(backlog).toBe(before);
    expect(await customer.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  } finally {
    await Promise.all(contexts.map(context => context.close()));
    await database.end();
  }
});

test('GT-1107 a request that arrives outside staffed hours stays queued with its arrival time until accepted', async ({ browser }, info) => {
  test.setTimeout(90000);
  const database = await adminDatabase(), administrator = await authClient('admin_a');
  const hours = async () => (await database.query('select version, weekly_intervals, response_target_minutes from app_private.support_hours where singleton')).rows[0];
  async function configure(intervals: unknown, target: number | null) {
    const { version } = await hours();
    const saved = await administrator.rpc('set_support_hours', { p_weekly_intervals: intervals, p_response_target_minutes: target, p_expected_version: version, p_idempotency_key: randomUUID() });
    expect(saved.error).toBeNull();
  }
  const original = await hours();
  const today = (await database.query("select extract(isodow from now() at time zone 'Africa/Cairo')::int as day")).rows[0].day as number;
  const contexts = await Promise.all([0, 1].map(() => browser.newContext({ viewport: info.project.use.viewport })));
  try {
    const [customer, staff] = await Promise.all(contexts.map(context => context.newPage()));
    const topic = `Synthetic overnight ${randomUUID().slice(0, 8)}`;
    // Staffed only on another weekday, so the request arrives off shift.
    await configure([{ weekday: ((today + 1) % 7) + 1, start_local: '09:00', end_local: '17:00' }], 120);
    await startConversation(customer, topic);
    await ask(customer, unanswerable);

    const staffing = customer.getByRole('region', { name: 'Support staffed hours', exact: true });
    await expect(staffing).toContainText('currently outside staffed hours');
    await expect(staffing).toContainText('09:00–17:00');
    await expect(customer.getByLabel('Conversation transcript')).toContainText('Your place in the queue is preserved.');
    const arrival = (await staffing.getByText('Waiting since').textContent())!.split('(Cairo)')[0].trim();
    const request = async () => (await database.query('select state, owner_account_id, waiting_since from app_private.conversations where topic=$1', [topic])).rows[0];
    const queued = await request();
    expect(queued).toMatchObject({ state: 'waiting', owner_account_id: null });
    expect(queued.waiting_since).not.toBeNull();

    // The shift starts: the same request is still open and keeps its original arrival time.
    await configure([{ weekday: today, start_local: '00:00', end_local: '23:59' }], 120);
    await customer.getByRole('button', { name: 'Check for replies', exact: true }).last().click();
    await expect(staffing).toContainText('currently staffed');
    await expect(staffing).toContainText(arrival);
    expect(await request()).toEqual(queued);

    await signInAsAgent(staff);
    await staff.getByRole('button', { name: new RegExp(topic) }).click();
    await expect(staff.getByRole('region', { name: 'Support staffed hours', exact: true })).toContainText(arrival);
    await staff.getByRole('button', { name: 'Take ownership', exact: true }).click();
    await expect.poll(async () => (await request()).state).toBe('assigned');
    expect((await request()).waiting_since).toEqual(queued.waiting_since);
  } finally {
    await configure(original.weekly_intervals, original.response_target_minutes);
    await Promise.all(contexts.map(context => context.close()));
    await administrator.auth.signOut({ scope: 'local' });
    await database.end();
  }
});
