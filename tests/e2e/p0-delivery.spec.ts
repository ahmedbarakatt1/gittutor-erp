import { captureSessionAccess } from '../helpers/session-access';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import { Pool, type Client } from 'pg';
import { getGroupAmendment } from '../../src/modules/booking/queries';
import type { Notification } from '../../src/modules/notifications/events';
import { getTutorReassignment } from '../../src/modules/teaching/operations';
import { createLocalEmailAdapter, type EmailMessage } from '../../src/server/providers/email';
import { claimJobs } from '../../src/worker/claims';
import { executeLeasedJob } from '../../src/worker/execute';
import { notificationRouteHandler, notificationSendHandler } from '../../src/worker/notifications';
import { bookingFixture } from '../helpers/booking';
import { expectSignedInAccount } from '../helpers/browser-auth';
import { groupRemovalFixture } from '../helpers/group-removal';
import { paymentFixture } from '../helpers/payments';
import { loadLocalSupabase } from '../helpers/supabase';

test.use({ trace: 'off', screenshot: 'off' });
test.setTimeout(150_000);

type Actor = { id: string; email: string; password: string };
type Group = Awaited<ReturnType<typeof groupRemovalFixture>>;

async function login(page: Page, actor: Actor) {
  await page.goto('/login');
  await page.getByLabel('Email address', { exact: true }).fill(actor.email);
  await page.getByLabel('Password', { exact: true }).fill(actor.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expectSignedInAccount(page, actor.id);
}

async function interceptExample(page: Page) {
  await page.route(url => url.protocol === 'https:' && url.hostname.endsWith('example.test'), route => {
    void route.fulfill({ status: 200, contentType: 'text/plain', body: 'Synthetic destination' });
  });
}

async function joinSession(page: Page, occurrenceId: string, roomUrl: string) {
  const order: string[] = [];
  const onRequest = (request: { url(): string }) => {
    const url = new URL(request.url());
    if (url.pathname === `/api/v1/occurrences/${occurrenceId}/meeting/access`) order.push('access');
    else if (url.protocol === 'https:' && url.hostname.endsWith('example.test')) order.push('external');
  };
  page.on('request', onRequest);
  try {
    const access = await captureSessionAccess(page, occurrenceId);
    const pagesBefore = page.context().pages().length;
    await page.getByRole('region', { name: 'Session meeting', exact: true }).getByRole('button', { name: 'Join session', exact: true }).click();
    const response = await access();
    expect(response.status()).toBe(200);
    const body = await response.json() as { data: { join_url: string; integration_state: string; meeting_generation: number; occurrence_version: number } };
    expect(body.data).toMatchObject({ join_url: roomUrl, integration_state: 'manual' });
    expect(body.data.meeting_generation).toBe(body.data.occurrence_version);
    await expect(page).toHaveURL(roomUrl);
    expect(page.url()).toBe(roomUrl);
    expect(page.context().pages()).toHaveLength(pagesBefore);
    expect(order).toEqual(['access', 'external']);
    return response.url();
  } finally { page.off('request', onRequest); }
}

async function inbox(page: Page, actor: Actor, eventId: string, message: EmailMessage, action: string) {
  expect(message.to).toBe(actor.email);
  expect(message.text).toContain(action);
  expect(message.html).toContain(action);
  await login(page, actor);
  const response = page.waitForResponse(r => new URL(r.url()).pathname === '/api/v1/notifications' && r.request().method() === 'GET');
  await page.goto(action.startsWith('/tutor/') ? '/tutor/notifications' : '/learn/notifications');
  const { data } = await (await response).json() as { data: { items: Notification[] } };
  expect(data.items.filter(item => item.event_id === eventId)).toEqual([
    expect.objectContaining({ state: 'delivered', content: expect.objectContaining({ action_path: action }) }),
  ]);
  const card = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: message.subject, exact: true }) });
  await expect(card.getByRole('link')).toHaveAttribute('href', action);
}

// Lease only a fixture's own jobs. Read every captured envelope, not just a selected recipient.
async function route(database: Client, type: string, aggregate: string) {
  const source = await database.query(`select j.id,e.id event_id from app_private.outbox_jobs j
    join app_private.domain_events e on e.id=j.event_id where j.purpose='notifications.route'
    and e.event_type=$1 and e.aggregate_id=$2`, [type, aggregate]);
  expect(source.rows).toHaveLength(1);
  const eventId: string = source.rows[0].event_id;
  const worker = new Pool({ connectionString: loadLocalSupabase().worker_database_url });
  async function claim(pool: Pool, purpose: string, id: string) {
    await database.query('begin');
    try {
      await database.query('select id from app_private.outbox_jobs where purpose=$1 and id<>$2 for update', [purpose, id]);
      const jobs = await claimJobs(pool, purpose, 1, 60);
      expect(jobs.map(job => job.id)).toEqual([id]);
      return jobs[0];
    } finally { await database.query('rollback'); }
  }
  try {
    const job = await claim(worker, 'notifications.route', source.rows[0].id);
    expect(await executeLeasedJob(worker, job, notificationRouteHandler(worker))).toBe('completed');
  } finally { await worker.end(); }
  const queued = await database.query<{ recipient: string; audience: string; state: string; job_id: string; attempt_id: string }>(`
    select d.recipient_account_id recipient,d.audience,d.state,j.id job_id,a.id attempt_id
    from app_private.notification_deliveries d left join app_private.notification_attempts a on a.delivery_id=d.id
    left join app_private.domain_events e on e.aggregate_id=d.id and e.event_type='notification_dispatch'
    left join app_private.outbox_jobs j on j.event_id=e.id and j.purpose='notifications.send'
    where d.event_id=$1 and d.channel='email'`, [eventId]);
  expect(queued.rows.length).toBeGreaterThan(0);
  for (const row of queued.rows) expect(row).toMatchObject({ state: 'queued', job_id: expect.any(String), attempt_id: expect.any(String) });
  return {
    eventId, queued: queued.rows,
    async send() {
      const directory = await mkdtemp(join(tmpdir(), 'gt-roster-mail-'));
      const sender = new Pool({ connectionString: loadLocalSupabase().worker_database_url });
      const handler = notificationSendHandler(sender, scenario => createLocalEmailAdapter(directory, true, scenario), 'http://127.0.0.1:3000');
      try {
        for (const row of queued.rows) {
          const job = await claim(sender, 'notifications.send', row.job_id);
          expect(await executeLeasedJob(sender, job, handler)).toBe('completed');
        }
        expect((await readdir(directory)).sort()).toEqual(queued.rows.map(row => `${row.attempt_id}.json`).sort());
        return await Promise.all(queued.rows.map(async row => {
          const { message } = JSON.parse(await readFile(join(directory, `${row.attempt_id}.json`), 'utf8')) as { message: EmailMessage };
          expect(Object.keys(message).sort()).toEqual(['attempt_id', 'html', 'subject', 'text', 'to']);
          expect(message.attempt_id).toBe(row.attempt_id);
          return message;
        }));
      } finally { await sender.end(); await rm(directory, { recursive: true, force: true }); }
    },
  };
}

async function proposeWithdrawal(f: Group, version = f.sourceVersion) {
  const proposed = await f.rpc('propose_group_amendment', {
    p_occurrence_id: f.occurrenceId, p_expected_version: version, p_add_learner_ids: [],
    p_remove_enrollment_ids: [f.seats[3]], p_target_tier: 3, p_fee_agreement_id: f.feeId,
    p_replacement_policy_version_id: f.replacementPolicyId, p_expires_at: new Date(Date.now() + 600_000).toISOString(),
    p_reason: 'Remove the fourth learner under the guaranteed price policy', p_idempotency_key: randomUUID(),
  });
  return String(proposed.amendment_id);
}

test('GT-403 a removed learner cannot reuse a previously opened session link', async ({ page, browser }) => {
  const f = await groupRemovalFixture(4, true, { isolatedLearners: true });
  const roomUrl = 'https://rooms.example.test/AbC/Session?Pwd=Keep#Frag';
  const tutorPage = await browser.newPage({ baseURL: 'http://127.0.0.1:3000', viewport: page.viewportSize() });
  const survivorPage = await browser.newPage({ baseURL: 'http://127.0.0.1:3000', viewport: page.viewportSize() });
  try {
    await interceptExample(page);
    await interceptExample(tutorPage);
    await interceptExample(survivorPage);
    await login(tutorPage, f.actor);
    await tutorPage.goto(`/tutor/schedule?occurrence=${f.occurrenceId}`);
    const tutorRoom = tutorPage.getByRole('region', { name: 'Session meeting', exact: true });
    const before = await tutorPage.request.get(`/api/v1/occurrences/${f.occurrenceId}/meeting?view=tutor`);
    const beforeBody = await before.json() as { data: { can_join: boolean; reason: string | null; join_url?: string; integration_state: string } };
    expect(before.ok()).toBeTruthy();
    expect(beforeBody.data).toMatchObject({ can_join: false, reason: 'INSTRUCTOR_LINK_REQUIRED', integration_state: 'manual' });
    expect(beforeBody.data.join_url).toBeUndefined();
    expect(JSON.stringify(beforeBody)).not.toContain(roomUrl);
    await expect(tutorRoom.getByRole('button', { name: 'Join session', exact: true })).toHaveCount(0);
    await expect(tutorRoom.getByRole('button', { name: 'Preview simulated meeting' })).toHaveCount(0);
    await tutorRoom.getByLabel('Session link', { exact: true }).fill(roomUrl);
    const save = tutorPage.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === `/api/v1/occurrences/${f.occurrenceId}/meeting/link`);
    await tutorRoom.getByRole('button', { name: 'Save session link', exact: true }).click();
    const saveResponse = await save;
    expect(saveResponse.ok()).toBeTruthy();
    const saveBody = await saveResponse.json() as { data: { version: number; resource_id: string } };
    expect(saveBody.data.resource_id).toBe(f.occurrenceId);
    await expect(tutorRoom.getByRole('button', { name: 'Join session', exact: true })).toBeEnabled();

    await login(page, f.learnerActors[3]);
    const status = page.waitForResponse(response => response.request().method() === 'GET' && new URL(response.url()).pathname === `/api/v1/occurrences/${f.occurrenceId}/meeting`);
    await page.goto(`/learn/bookings/${f.seats[3]}`);
    const statusBody = await (await status).json() as { data: { can_join: boolean; reason: string | null; join_url?: string; integration_state: string } };
    expect(statusBody.data).toMatchObject({ can_join: true, reason: null, integration_state: 'manual' });
    expect(statusBody.data.join_url).toBeUndefined();
    expect(JSON.stringify(statusBody)).not.toContain(roomUrl);
    expect(JSON.stringify(statusBody)).not.toContain('Pwd=Keep');
    await expect(page.getByRole('region', { name: 'Simulated room preview' })).toHaveCount(0);
    const openedUrl = await joinSession(page, f.occurrenceId, roomUrl);

    const id = await proposeWithdrawal(f, saveBody.data.version);
    for (const client of [...f.students, f.tutor]) {
      const terms = await getGroupAmendment(client, id, { view: client === f.tutor ? 'tutor' : 'customer' });
      await f.rpc('accept_group_amendment', { p_amendment_id: id, p_terms_hash: terms.terms_hash, p_expected_version: terms.version, p_idempotency_key: randomUUID() }, client);
    }
    const accepted = await getGroupAmendment(f.tutor, id, { view: 'tutor' });
    await f.rpc('commit_group_amendment', { p_amendment_id: id, p_expected_version: accepted.version, p_idempotency_key: randomUUID() });
    const denied = await page.request.get(openedUrl);
    expect(denied.status()).toBe(409);
    const deniedText = await denied.text();
    expect(JSON.parse(deniedText)).toMatchObject({ code: 'STATE_CONFLICT' });
    expect(deniedText).not.toContain(roomUrl);
    expect(deniedText).not.toContain('Pwd=Keep');
    expect(deniedText).not.toContain('AbC/Session');
    expect(deniedText).not.toMatch(/join_url/);

    await login(survivorPage, f.learnerActors[0]);
    await survivorPage.goto(`/learn/bookings/${f.seats[0]}`);
    await joinSession(survivorPage, f.occurrenceId, roomUrl);
    const tutorAccess = await tutorPage.request.get(`/api/v1/occurrences/${f.occurrenceId}/meeting/access?view=tutor`);
    expect(tutorAccess.status()).toBe(200);
    expect((await tutorAccess.json()).data.join_url).toBe(roomUrl);

    await page.goto(`/learn/bookings/${f.seats[3]}`);
    await expect(page.locator('[data-confirmed="false"]')).toHaveText('Cancelled');
    const revoked = page.waitForResponse(response => response.request().method() === 'GET' && new URL(response.url()).pathname === `/api/v1/occurrences/${f.occurrenceId}/meeting`);
    await page.locator('summary').filter({ hasText: /^Meeting access$/ }).click();
    const revokedBody = await (await revoked).json() as { data: { can_join: boolean; reason: string; join_url?: string } };
    expect(revokedBody.data).toMatchObject({ can_join: false, reason: 'ACCESS_REVOKED' });
    expect(revokedBody.data.join_url).toBeUndefined();
    expect(JSON.stringify(revokedBody)).not.toContain(roomUrl);
    const room = page.getByRole('region', { name: 'Session meeting', exact: true });
    await expect(room.getByText('Access to this session has been revoked.', { exact: true })).toBeVisible();
    await expect(room.getByRole('button', { name: 'Join session', exact: true })).toHaveCount(0);
    await expect(room.getByRole('region', { name: 'Simulated room preview' })).toHaveCount(0);
    expect(await page.content()).not.toContain(roomUrl);
    expect(await page.content()).not.toContain('Pwd=Keep');
  } finally {
    await tutorPage.context().close();
    await survivorPage.context().close();
    await f.close();
  }
});

test('GT-901 a settled payment reaches the payer and the instructor assignment reaches only the new tutor', async ({ page, context }) => {
  const f = await paymentFixture({ charge: 'enrollment', isolatedLearners: true });
  const replacement = await bookingFixture({ isolatedLearners: true });
  try {
    const payer = f.learnerActors[1];
    const receiving = await f.receiving();
    const transfer = await f.transfer(receiving.id, 50000, true, false);
    const ownership = await f.evidence({ purpose: 'payer_ownership', parentType: 'transfer', parentId: transfer.id });
    await f.rpc('bind_transfer_payer', {
      p_transfer_id: transfer.id, p_payer_account_id: payer.id, p_evidence_file_id: ownership,
      p_reason: 'Distinct verified payer for this enrollment', p_expected_version: transfer.version, p_idempotency_key: randomUUID(),
    }, f.reviewer);
    const submitted = await f.receipt(receiving.versionId, 50000);
    const claim = await f.rpc('claim_review_case', { p_case_id: submitted.case_id, p_expected_version: 1, p_idempotency_key: randomUUID() }, f.reviewer);
    const targets = [{ charge_id: f.chargeId, amount_minor: 50000 }];
    const plan = await f.rpc('authorize_payment_plan', { p_receipt_id: submitted.receipt_id, p_targets: targets, p_expected_version: 1, p_idempotency_key: randomUUID() }, f.learner);
    const link = await f.rpc('link_transfer_payment_plan', {
      p_case_id: submitted.case_id, p_transfer_id: transfer.id, p_payment_plan_id: plan.payment_plan_id,
      p_expected_version: claim.version, p_idempotency_key: randomUUID(),
    }, f.reviewer);
    const acceptedPlan = await f.rpc('accept_transfer_payment_plan', {
      p_transfer_id: transfer.id, p_payment_plan_id: plan.payment_plan_id, p_plan_hash: link.plan_hash,
      p_expected_version: link.version, p_idempotency_key: randomUUID(),
    }, f.students[1]);
    expect(acceptedPlan.state).toBe('accepted');
    const reviewVersion = (await f.database.query('select version from app_private.review_cases where id=$1', [submitted.case_id])).rows[0].version;
    const allocation = await f.rpc('allocate_transfer', {
      p_case_id: submitted.case_id, p_transfer_id: transfer.id, p_evidence_version: 1, p_payment_plan_id: plan.payment_plan_id,
      p_allocations: targets, p_expected_version: reviewVersion, p_idempotency_key: randomUUID(),
    }, f.reviewer);
    const paid = await route(f.database, 'transfer_allocated', String(allocation.resource_id));
    const paymentRecipients = paid.queued.map(row => [row.recipient, row.audience]).sort((left, right) => String(left[0]).localeCompare(String(right[0])));
    expect(paymentRecipients).toEqual([[f.learnerAccountId, 'customer'], [payer.id, 'customer']].sort((left, right) => left[0].localeCompare(right[0])));
    const receipts = await paid.send();
    const payerReceipt = receipts.find(item => item.to === payer.email);
    const studentReceipt = receipts.find(item => item.to === f.learnerActors[0].email);
    expect(payerReceipt).toMatchObject({ subject: 'Your payment record has an update', to: payer.email });
    expect(studentReceipt).toMatchObject({ subject: 'Your payment record has an update', to: f.learnerActors[0].email });
    expect(receipts.map(item => item.to).sort()).toEqual([payer.email, f.learnerActors[0].email].sort());
    for (const message of receipts) expect(message.to).not.toBe(f.actor.email);
    await inbox(page, payer, paid.eventId, payerReceipt as EmailMessage, '/learn/payments');

    // Change the assignment before opening the second class to learners. There is no affected roster.
    await replacement.availability();
    const occurrence = await f.occurrence('private', f.interval(7));
    const proposal = await f.rpc('propose_tutor_reassignment', {
      p_occurrence_id: occurrence.occurrence_id, p_new_tutor_id: replacement.tutorId, p_new_fee_minor: 25000,
      p_old_tutor_compensation_minor: 0, p_expires_at: new Date(Date.now() + 600_000).toISOString(),
      p_reason: 'New instructor for an upcoming private assignment', p_expected_version: occurrence.version, p_idempotency_key: randomUUID(),
    });
    const id = String(proposal.proposal_id);
    for (const client of [f.tutor, replacement.tutor]) {
      const terms = await getTutorReassignment(client, id, { view: 'tutor' });
      await f.rpc('accept_tutor_reassignment', { p_proposal_id: id, p_terms_hash: terms.terms_hash, p_expected_version: terms.version, p_idempotency_key: randomUUID() }, client);
    }
    const review = await getTutorReassignment(f.admin, id, { view: 'admin' });
    const approved = await f.rpc('approve_tutor_reassignment', { p_proposal_id: id, p_terms_hash: review.terms_hash, p_expected_version: review.version, p_idempotency_key: randomUUID() });
    const committed = await f.rpc('commit_tutor_reassignment', { p_proposal_id: id, p_expected_version: approved.version, p_idempotency_key: randomUUID() });
    expect(committed.state).toBe('committed');
    const assigned = await route(f.database, 'tutor_assignment_changed', String(occurrence.occurrence_id));
    expect(assigned.queued.map(row => [row.recipient, row.audience])).toEqual([[replacement.actor.id, 'tutor']]);
    const [notice] = await assigned.send();
    expect(notice.subject).toBe('Your session has an update');
    expect(notice.to).toBe(replacement.actor.email);
    expect(JSON.stringify(notice)).not.toContain(f.actor.email);
    await expectSignedInAccount(page, payer.id);
    const payerInbox = await (await context.request.get('/api/v1/notifications')).json();
    expect(payerInbox.data.items.map((item: Notification) => item.event_id)).toEqual([paid.eventId]);
    expect(payerInbox.data.items.map((item: Notification) => item.event_id)).not.toContain(assigned.eventId);
    const tutorPage = await page.context().browser()!.newPage({ baseURL: new URL(page.url()).origin, viewport: page.viewportSize() });
    try { await inbox(tutorPage, replacement.actor, assigned.eventId, notice, '/tutor/schedule'); }
    finally { await tutorPage.close(); }
  } finally { await replacement.close(); await f.close(); }
});

test('GT-903 individual group-change messages disclose no peer address, payment, attendance or feedback', async ({ page, browser }) => {
  const f = await groupRemovalFixture(4, true, { isolatedLearners: true });
  try {
    const proposal = await proposeWithdrawal(f);
    const routed = await route(f.database, 'group_amendment_proposed', proposal);
    const messages = await routed.send();
    expect(messages.map(item => item.to).sort()).toEqual([...f.learnerActors, f.actor].map(actor => actor.email).sort());
    // Compare a continuing learner with the learner whose own seat has a different remedy.
    const other = await browser.newPage({ baseURL: 'http://127.0.0.1:3000', viewport: page.viewportSize() });
    try {
      for (const [index, current] of [[0, page], [3, other]] as const) {
        const actor = f.learnerActors[index];
        const message = messages.find(item => item.to === actor.email)!;
        expect(message.subject).toBe('Review a proposed session change');
        const serialized = JSON.stringify(message);
        expect(serialized).not.toMatch(/attendance|attended|absent|present\b|feedback|payment|transfer|balance|amount_minor|EGP|internal_notes|tutor_fee|margin_minor/i);
        for (const [peer, account] of f.learnerActors.entries()) {
          if (peer === index) continue;
          for (const privateValue of [account.email, account.id, f.learners[peer], f.seats[peer], f.paid[peer].transferId, f.paid[peer].chargeId]) {
            expect(serialized).not.toContain(privateValue);
          }
        }
        await inbox(current, actor, routed.eventId, message, '/learn/bookings');
        const terms = await current.request.get(`/api/v1/amendments/${proposal}?view=customer&learner_id=${f.learners[index]}`);
        expect(terms.status()).toBe(200);
        expect((await terms.json()).data.terms).toMatchObject({ customer_price_minor: index === 0 ? 50000 : 0, remedy_amount_minor: index === 0 ? null : 50000 });
      }
    } finally { await other.close(); }
  } finally { await f.close(); }
});

test('GT-905 a queued receipt is dispatched once to the replacement verified contact, never the former address', async ({ page }) => {
  const f = await paymentFixture({ charge: 'enrollment', isolatedLearners: true });
  const local = loadLocalSupabase();
  const actor = f.learnerActors[0];
  const active = async () => (await f.database.query(`select destination from app_private.verified_contacts
    where account_id=$1 and channel='email' and verified_at is not null and revoked_at is null`, [actor.id])).rows;
  try {
    const receipt = await f.receipt((await f.receiving()).versionId, 50000);
    const routed = await route(f.database, 'payment_submit_receipt', String(receipt.receipt_id));
    expect(routed.queued.map(row => row.recipient)).toEqual([actor.id]);
    expect(await active()).toEqual([{ destination: actor.email }]);
    // Change only this disposable Auth identity. Auth's confirmed change drives the real contact trigger.
    const provider = createClient(local.url, local.secret_key, { auth: { persistSession: false, autoRefreshToken: false } });
    // An admin edit can retain an existing confirmation. Exercise the learner's
    // pending change instead: only the original address is verified at this point.
    const email = `verified-${randomUUID()}@example.test`;
    const unconfirmed = await f.learner.auth.updateUser({ email });
    expect(unconfirmed.error).toBeNull();
    expect(unconfirmed.data.user?.new_email).toBe(email);
    expect(await active()).toEqual([{ destination: actor.email }]);
    const result = await provider.auth.admin.updateUserById(actor.id, { email, email_confirm: true });
    expect(result.error).toBeNull();
    expect(result.data.user?.email).toBe(email);
    expect(result.data.user?.email_confirmed_at).toBeTruthy();
    expect(await active()).toEqual([{ destination: email }]);
    const [message] = await routed.send();
    expect(message.subject).toBe('Your payment evidence has an update');
    expect(JSON.stringify(message)).not.toContain(actor.email);
    expect(message.to).toBe(email);
    expect((await f.database.query(`select a.destination,d.state from app_private.notification_attempts a
      join app_private.notification_deliveries d on d.id=a.delivery_id where d.event_id=$1`, [routed.eventId])).rows)
      .toEqual([{ destination: email, state: 'sent' }]);
    await inbox(page, { ...actor, email }, routed.eventId, message, '/learn/payments');
  } finally { await f.close(); }
});
