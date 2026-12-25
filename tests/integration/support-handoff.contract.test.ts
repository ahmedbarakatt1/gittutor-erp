import { createHmac, randomInt, randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { expect, test, vi } from 'vitest';
import { GET, POST } from '../../src/app/api/webhooks/whatsapp/route';
import { adminDatabase, loadLocalSupabase } from '../helpers/supabase';

vi.mock('server-only', () => ({}));

test('GT-1108 a delayed WhatsApp redelivery through the cloud webhook adds no second reply or queue item', async () => {
  const config = loadLocalSupabase(), database = await adminDatabase();
  const channel = { business: String(randomInt(1e9, 2e9)), phone: String(randomInt(1e9, 2e9)), secret: `synthetic-app-secret-${randomUUID()}`, verify: `synthetic-verify-${randomUUID()}` };
  for (const [name, value] of Object.entries({
    APP_ENV: 'test', APP_BASE_URL: 'http://localhost:3000', NEXT_PUBLIC_SUPABASE_URL: config.url,
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: config.publishable_key, SUPABASE_SECRET_KEY: config.secret_key,
    WORKER_DATABASE_URL: config.worker_database_url!, WHATSAPP_ADAPTER: 'cloud',
    WHATSAPP_BUSINESS_ACCOUNT_ID: channel.business, WHATSAPP_PHONE_NUMBER_ID: channel.phone,
    WHATSAPP_ACCESS_TOKEN: 'synthetic-token', WHATSAPP_APP_SECRET: channel.secret,
    WHATSAPP_VERIFY_TOKEN: channel.verify, WHATSAPP_GRAPH_VERSION: 'v23.0',
  })) vi.stubEnv(name, value);
  const url = 'http://localhost:3000/api/webhooks/whatsapp';
  const sender = `2010${randomInt(1e7, 1e8)}`;
  const payload = (text: string, id: string, at: number, business = channel.business) => JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: business, changes: [{ field: 'messages', value: { metadata: { phone_number_id: channel.phone }, messages: [{ id, from: sender, timestamp: String(at), type: 'text', text: { body: text } }] } }] }] });
  const deliver = async (body: string, secret = channel.secret) => (await POST(new NextRequest(url, { method: 'POST', body, headers: { 'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}` } }))).status;
  const state = async () => (await database.query(
    `select (select count(*)::int from app_private.whatsapp_channels w where w.phone_number_id=$1) conversations,
      (select count(*)::int from app_private.support_messages m join app_private.whatsapp_channels w on w.conversation_id=m.conversation_id where w.phone_number_id=$1) messages,
      (select count(*)::int from app_private.outbox_jobs j join app_private.domain_events e on e.id=j.event_id join app_private.support_messages m on m.id=e.aggregate_id join app_private.whatsapp_channels w on w.conversation_id=m.conversation_id where w.phone_number_id=$1 and j.purpose='support.whatsapp_send') replies,
      (select string_agg(c.state, ',') from app_private.conversations c join app_private.whatsapp_channels w on w.conversation_id=c.id where w.phone_number_id=$1) queue`,
    [channel.phone],
  )).rows[0];
  try {
    // The provider's callback contract: its own verify token and body signature, and only this channel.
    const challenge = (token: string) => GET(new NextRequest(`${url}?hub.mode=subscribe&hub.verify_token=${token}&hub.challenge=12345`));
    expect(await (await challenge(channel.verify)).text()).toBe('12345');
    expect((await challenge('another-token')).status).toBe(403);
    const now = Math.floor(Date.now() / 1000);
    const question = payload('How do I book?', `wamid.${randomUUID()}`, now - 120);
    expect(await deliver(question, 'wrong-secret')).not.toBe(200);
    expect(await deliver(payload('How do I book?', `wamid.${randomUUID()}`, now - 120, '999'))).not.toBe(200);
    expect(await state()).toEqual({ conversations: 0, messages: 0, replies: 0, queue: null });

    expect(await deliver(question)).toBe(200);
    expect(await state()).toEqual({ conversations: 1, messages: 2, replies: 1, queue: 'bot' });
    const escalation = payload('I need a human about a refund', `wamid.${randomUUID()}`, now - 60);
    expect(await deliver(escalation)).toBe(200);
    const queued = await state();
    expect(queued).toMatchObject({ conversations: 1, queue: 'waiting' });

    // Both notifications arrive again, later and out of order.
    expect(await deliver(escalation)).toBe(200);
    expect(await deliver(question)).toBe(200);
    expect(await state()).toEqual(queued);
  } finally {
    vi.unstubAllEnvs();
    await database.end();
  }
}, 60000);
