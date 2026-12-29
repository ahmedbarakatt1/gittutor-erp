import { createHmac, randomInt, randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { Pool } from 'pg';
import { expect, test, vi } from 'vitest';
import { GET, POST } from '../../src/app/api/v1/support/[[...path]]/route';
import { getConversation, invokeSupportCommand } from '../../src/modules/support/commands';
import { getCustomer } from '../../src/modules/crm/queries';
import { createCloudWhatsAppAdapter, parseWhatsAppConfig } from '../../src/server/providers/whatsapp';
import { parseWhatsAppWebhook, verifyWhatsAppSignature } from '../../src/server/whatsapp-webhook';
import { claimJobs } from '../../src/worker/claims';
import { executeLeasedJob } from '../../src/worker/execute';
import { whatsappSendHandler } from '../../src/worker/whatsapp';
import { adminDatabase, authClient, loadLocalSupabase } from '../helpers/supabase';
import { completionFixture } from '../helpers/completion';
import { approvePayrollEarning } from '../helpers/payroll';

async function supportHttp(client: { auth: { getSession(): Promise<{ data: { session: { access_token: string } | null } }> } }, method: 'GET' | 'POST', path: string, fields?: Record<string, unknown>) {
  const config = loadLocalSupabase(), origin = 'http://localhost:3000';
  vi.stubEnv('APP_ENV', 'test');
  vi.stubEnv('APP_BASE_URL', origin);
  vi.stubEnv('WHATSAPP_ADAPTER', 'fake');
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', config.url);
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY', config.publishable_key);
  const session = (await client.auth.getSession()).data.session!;
  const request = new NextRequest(`${origin}/api/v1/support/${path}`, {
    method, headers: { origin, 'content-type': 'application/json', ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}) },
    body: method === 'POST' ? JSON.stringify(fields) : undefined,
  });
  request.cookies.set(`sb-${new URL(config.url).hostname.split('.')[0]}-auth-token`, `base64-${Buffer.from(JSON.stringify(session)).toString('base64url')}`);
  const response = await (method === 'POST' ? POST : GET)(request, { params: Promise.resolve({ path: path.split('/').filter(Boolean) }) });
  return { status: response.status, body: await response.json() as { code?: string; message?: string; data?: { messages?: { text: string }[] } } };
}

vi.mock('server-only', () => ({}));

// Exercise the Cloud wire format and signed callbacks against the disposable DB.
// The transport is injected, never the process fetch or a configured external endpoint.
async function channel() {
  const db = await adminDatabase();
  const local = loadLocalSupabase();
  const worker = new Pool({ connectionString: local.worker_database_url });
  const staff = await authClient('cs_a'), admin = await authClient('admin_a');
  const number = `201${randomInt(100_000_000, 1_000_000_000)}`;
  const config = parseWhatsAppConfig({
    WHATSAPP_ADAPTER: 'cloud', WHATSAPP_GRAPH_VERSION: 'v25.0',
    WHATSAPP_PHONE_NUMBER_ID: String(randomInt(1_000_000_000, 10_000_000_000)),
    WHATSAPP_BUSINESS_ACCOUNT_ID: '99887766', WHATSAPP_APP_SECRET: randomUUID(),
    WHATSAPP_VERIFY_TOKEN: randomUUID(), WHATSAPP_ACCESS_TOKEN: randomUUID(),
  }, true);
  const sent: { url: string; body: Record<string, unknown>; providerId: string }[] = [];
  const adapter = createCloudWhatsAppAdapter(config, async (url, init) => {
    const providerId = `wamid.${randomUUID()}`;
    sent.push({ url: String(url), body: JSON.parse(String(init?.body)), providerId });
    return Response.json({ messages: [{ id: providerId }] });
  });
  const handler = whatsappSendHandler(worker, () => adapter, 'cloud', config.phone_number_id);
  const callback = async (fields: Record<string, unknown>) => {
    const value = { metadata: { phone_number_id: config.phone_number_id }, ...fields };
    const raw = Buffer.from(JSON.stringify({ object: 'whatsapp_business_account', entry: [
      { id: config.business_account_id, changes: [{ field: 'messages', value }] },
    ] }));
    const signature = 'sha256=' + createHmac('sha256', config.app_secret).update(raw).digest('hex');
    expect(verifyWhatsAppSignature(Buffer.concat([raw, Buffer.from(' ')]), signature, config.app_secret)).toBe(false);
    expect(verifyWhatsAppSignature(raw, signature, config.app_secret)).toBe(true);
    expect(() => parseWhatsAppWebhook(raw, { ...config, phone_number_id: '0' })).toThrow('WHATSAPP_CHANNEL_MISMATCH');
    const events = parseWhatsAppWebhook(raw, config);
    expect(events).toHaveLength(1);
    return (await worker.query("select app_private.record_whatsapp_event($1,'cloud',$2::jsonb) result",
      [config.phone_number_id, events[0]])).rows[0].result;
  };
  const inbound = async (text: string, at = Date.now()) => (await callback({ messages: [{
    id: `wamid.${randomUUID()}`, from: number, timestamp: String(Math.floor(at / 1000)), type: 'text', text: { body: text },
  }] })).conversation_id as string;
  async function lease(messageId: string) {
    const target = (await db.query(`select j.id from app_private.outbox_jobs j join app_private.domain_events e on e.id=j.event_id
      where e.aggregate_id=$1 and j.purpose='support.whatsapp_send' and j.state='pending'`, [messageId])).rows;
    expect(target).toHaveLength(1);
    await db.query('begin');
    try {
      await db.query("select id from app_private.outbox_jobs where purpose='support.whatsapp_send' and id<>$1 for update", [target[0].id]);
      const [job] = await claimJobs(worker, 'support.whatsapp_send', 1, 60);
      expect(job.id).toBe(target[0].id);
      return job;
    } finally { await db.query('rollback'); }
  }
  async function close() {
    await Promise.all([worker.end(), db.end(), admin.auth.signOut({ scope: 'local' }), staff.auth.signOut({ scope: 'local' })]);
  }
  return { db, worker, admin, staff, staffId: local.actors.cs_a.id, config, number, sent, callback, inbound, handler, lease, close };
}

const versioned = (id: string, version: number) => ({ p_conversation_id: id, p_expected_version: version, p_idempotency_key: randomUUID() });

test('GT-1102 a queued WhatsApp bot send racing human claim is suppressed and the owner sees the follow-up', async () => {
  const f = await channel();
  try {
    const id = await f.inbound('How do I book?');
    const bot = (await getConversation(f.admin, id)).messages.find(m => m.author === 'bot')!;
    expect(bot).toMatchObject({ delivery_state: 'queued', text: expect.stringContaining('saved quote') });
    const job = await f.lease(bot.message_id);
    expect(await f.inbound('I need a human')).toBe(id);
    const waiting = await getConversation(f.staff, id);
    expect(waiting).toMatchObject({ state: 'waiting', bot_paused: true });
    const session = (await f.staff.auth.getSession()).data.session!;
    const dispatch = await f.worker.connect();
    try {
      await Promise.all([f.db.query('begin'), dispatch.query('begin')]);
      const pids = await Promise.all([f.db.query('select pg_backend_pid() pid'), dispatch.query('select pg_backend_pid() pid')]);
      expect(pids[0].rows[0].pid).not.toBe(pids[1].rows[0].pid);
      await f.db.query("select set_config('request.jwt.claims',$1,true)", [Buffer.from(session.access_token.split('.')[1], 'base64url').toString()]);
      await f.db.query('set local role authenticated');
      // Both transactions are open before either can take the conversation lock.
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const claim = gate.then(async () => {
        const result = await f.db.query('select api.claim_conversation($1,$2,$3) result', [id, waiting.version, randomUUID()]);
        await f.db.query('commit');
        return result.rows[0].result;
      });
      const prepare = gate.then(async () => {
        const result = await dispatch.query("select app_private.prepare_whatsapp_send($1,$2,$3,'cloud',$4) result",
          [bot.message_id, job.id, job.lease_token, f.config.phone_number_id]);
        await dispatch.query('commit');
        return result.rows[0].result;
      });
      release();
      const results = await Promise.all([claim, prepare]);
      expect(results[0]).toMatchObject({ state: 'assigned', owner_id: f.staffId });
      expect(results[1]).toEqual({ state: 'complete', message_id: bot.message_id });
    } finally {
      await Promise.all([dispatch.query('rollback'), f.db.query('rollback')]);
      dispatch.release();
    }
    expect(await executeLeasedJob(f.worker, job, f.handler)).toBe('completed');
    const claimed = await getConversation(f.staff, id);
    expect(claimed.messages.find(m => m.message_id === bot.message_id)).toMatchObject({ delivery_state: 'suppressed', delivery_error_code: 'CURRENT_OWNER_REQUIRED' });
    expect(await f.inbound('How do I book a session?')).toBe(id);
    const after = await getConversation(f.staff, id);
    expect(after).toMatchObject({ state: 'assigned', owner_id: f.staffId, bot_paused: true, can_reply: true });
    expect(after.messages.slice(claimed.messages.length)).toEqual([expect.objectContaining({ author: 'customer', text: 'How do I book a session?' })]);
    expect(f.sent).toEqual([]);
    expect(after.messages.filter(message => message.author === 'bot').map(message => message.text)).toEqual([bot.text]);
    await invokeSupportCommand(f.staff, 'resolve_conversation', { ...versioned(id, after.version), p_resolution_code: 'answered', p_private_note: 'Synthetic explicit close' });
    expect((await getConversation(f.admin, id)).state).toBe('resolved');
  } finally { vi.unstubAllEnvs(); await f.close(); }
}, 60000);

test('GT-1103 GT-1104 Cloud policy blocks hour-25 retries, correlates approved sends and suppresses queued promotions after STOP', async () => {
  const f = await channel();
  try {
    const hour25 = Date.now() - 25 * 60 * 60 * 1000;
    const id = await f.inbound('Human support please', hour25 - 1000);
    const thread = () => getConversation(f.staff, id);
    await invokeSupportCommand(f.staff, 'claim_conversation', versioned(id, (await thread()).version));
    const name = `synthetic_promotion_${randomUUID().replaceAll('-', '')}`;
    const template = await f.admin.rpc('register_whatsapp_template', {
      p_name: name, p_language: 'en', p_parameter_count: 1, p_provider_mode: 'cloud',
      p_approval_evidence: 'Isolated approval fixture for promotional template', p_idempotency_key: randomUUID(),
    });
    expect(template.error).toBeNull();
    const reply = async (templateId: string | null) => f.staff.rpc('reply_to_conversation', {
      ...versioned(id, (await thread()).version), p_template_id: templateId,
      p_template_parameters: templateId ? ['summer'] : [], p_text: templateId ? null : 'Free-form retry',
    });
    expect((await reply(template.data.template_id)).error?.message).toBe('CONSENT_REQUIRED');
    expect(await f.inbound('START', hour25)).toBe(id);
    expect(await thread()).toMatchObject({ consent_status: 'opted_in', requires_template: true });
    expect((await reply(null)).error?.message).toBe('WINDOW_CLOSED');
    const retried = await supportHttp(f.staff, 'POST', `${id}/reply`, { text: 'Free-form HTTP retry', template_id: null, template_parameters: [], expected_version: (await thread()).version });
    expect(retried).toMatchObject({ status: 422, body: { code: 'WINDOW_CLOSED' } });
    expect((await reply(randomUUID())).error?.message).toBe('TEMPLATE_REQUIRED');
    expect((await thread()).messages.filter(m => m.author === 'staff')).toEqual([]);
    expect((await reply(template.data.template_id)).error).toBeNull();
    const first = (await thread()).messages.at(-1)!;
    expect(await executeLeasedJob(f.worker, await f.lease(first.message_id), f.handler)).toBe('completed');
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]).toMatchObject({ url: `https://graph.facebook.com/v25.0/${f.config.phone_number_id}/messages`, body: {
      to: f.number, biz_opaque_callback_data: first.message_id, type: 'template',
      template: { name, language: { code: 'en' }, components: [{ type: 'body', parameters: [{ type: 'text', text: 'summer' }] }] },
    } });
    const status = { statuses: [{ id: f.sent[0].providerId, recipient_id: f.number, timestamp: String(Math.floor(Date.now() / 1000)),
      status: 'delivered', biz_opaque_callback_data: first.message_id }] };
    expect(await f.callback(status)).toMatchObject({ state: 'delivered' });
    expect(await f.callback(status)).toMatchObject({ duplicate: true });
    expect((await thread()).messages.at(-1)).toMatchObject({ message_id: first.message_id, delivery_state: 'delivered' });
    const polls: string[] = [];
    const production = createCloudWhatsAppAdapter(f.config, async (url) => { polls.push(String(url)); return Response.json({ messages: [{ id: 'wamid.polled' }] }); });
    expect(await production.reconcile(first.message_id)).toEqual({ outcome: 'unknown', provider_message_id: null, safe_error_code: 'WHATSAPP_CALLBACK_REQUIRED' });
    expect(polls).toEqual([]);
    expect((await reply(template.data.template_id)).error).toBeNull();
    const queued = (await thread()).messages.at(-1)!;
    expect(queued).toMatchObject({ author: 'staff', delivery_state: 'queued' });
    const job = await f.lease(queued.message_id);
    expect(await f.inbound('STOP')).toBe(id);
    expect((await thread()).consent_status).toBe('opted_out');
    expect((await reply(template.data.template_id)).error?.message).toBe('CONSENT_REQUIRED');
    const withdrawn = await supportHttp(f.staff, 'POST', `${id}/reply`, { text: null, template_id: template.data.template_id, template_parameters: ['summer'], expected_version: (await thread()).version });
    expect(withdrawn).toMatchObject({ status: 403, body: { code: 'CONSENT_REQUIRED', message: 'Current consent is required.' } });
    expect(await executeLeasedJob(f.worker, job, f.handler)).toBe('completed');
    expect((await thread()).messages.find(m => m.message_id === queued.message_id)).toMatchObject({ delivery_state: 'suppressed', delivery_error_code: 'CONSENT_REQUIRED' });
    expect(f.sent.map(s => s.body.biz_opaque_callback_data)).toEqual([first.message_id]);
  } finally { vi.unstubAllEnvs(); await f.close(); }
}, 60000);

test('GT-1105 possession of a shared WhatsApp number does not authorize sibling receipt or attendance access', async () => {
  const f = await channel(), lesson = await completionFixture({ isolatedLearners: true });
  try {
    await approvePayrollEarning(lesson);
    for (const learner of lesson.learners.slice(0, 2)) {
      const customer = await getCustomer(f.admin, learner);
      await lesson.rpc('record_customer_contact', { p_learner_id: learner, p_channel: 'phone', p_destination: `+${f.number}`,
        p_evidence_note: 'Shared family contact only', p_expected_version: customer.customer.version, p_idempotency_key: randomUUID() });
    }
    const sibling = lesson.students[1];
    const receipt = (await f.db.query('select id from app_private.receipts where charge_id=$1', [lesson.chargeId])).rows[0].id;
    const id = await f.inbound('I need personal receipt and attendance details for my sibling');
    const thread = await getConversation(f.admin, id);
    expect(thread).toMatchObject({ state: 'waiting', bot_paused: true });
    expect(thread.messages.map(m => m.author)).toEqual(['customer', 'system']);
    expect(await executeLeasedJob(f.worker, await f.lease(thread.messages[1].message_id), f.handler)).toBe('completed');
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0].body.text).toMatchObject({ body: expect.stringMatching(/^Your request is waiting for a person\. FAQ automation is paused\./) });
    for (const marker of [receipt, lesson.enrollmentId, lesson.learnerId, lesson.occurrenceId, 'present', '3600', '50000']) {
      expect(JSON.stringify(f.sent[0].body.text)).not.toContain(marker);
    }
    expect(await f.inbound('LINK')).toBe(id);
    const challenge = (await getConversation(f.admin, id)).messages.at(-1)!;
    expect(await executeLeasedJob(f.worker, await f.lease(challenge.message_id), f.handler)).toBe('completed');
    const token = (f.sent[1].body.text as { body: string }).body.match(/: ([a-f0-9-]{72})$/)?.[1];
    expect(token).toHaveLength(72);
    const link = { p_conversation_id: id, p_learner_id: lesson.learnerId, p_single_use_thread_challenge: token, p_idempotency_key: randomUUID() };
    expect((await sibling.rpc('link_conversation_account', link)).error?.message).toBe('NOT_FOUND');
    expect((await lesson.learner.rpc('link_conversation_account', { ...link, p_idempotency_key: randomUUID() })).error).toBeNull();
    await expect(getConversation(sibling, id)).rejects.toThrow('FORBIDDEN');
    expect(await supportHttp(sibling, 'GET', id)).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } });
    const visible = await supportHttp(lesson.learner, 'GET', id);
    expect(visible.status).toBe(200);
    expect(JSON.stringify(visible.body)).not.toContain(receipt);
    const versions = { p_receipt_id: receipt };
    expect((await lesson.learner.rpc('list_receipt_versions', versions)).data.items).toHaveLength(1);
    expect((await sibling.rpc('list_receipt_versions', versions)).error?.message).toBe('FORBIDDEN');
    const delivery = { p_occurrence_id: lesson.occurrenceId, p_view: 'tutor' };
    expect(JSON.stringify((await lesson.tutor.rpc('get_occurrence_delivery', delivery)).data)).toContain('present');
    expect((await sibling.rpc('get_occurrence_delivery', delivery)).error?.message).toBe('FORBIDDEN');
    expect((await sibling.rpc('get_enrollment', { p_enrollment_id: lesson.enrollmentId })).error?.message).toBe('NOT_FOUND');
  } finally { vi.unstubAllEnvs(); await Promise.all([lesson.close(), f.close()]); }
}, 90000);
