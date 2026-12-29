import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { Pool } from 'pg';
import { expect, test } from 'vitest';
import { getOperationProposal } from '../../src/modules/booking/queries';
import { createLocalEmailAdapter } from '../../src/server/providers/email';
import { claimJobs } from '../../src/worker/claims';
import { executeLeasedJob } from '../../src/worker/execute';
import { notificationRouteHandler, notificationSendHandler } from '../../src/worker/notifications';
import { bookingFixture } from '../helpers/booking';
import { calendarFixture } from '../helpers/calendar';
import { loadLocalSupabase } from '../helpers/supabase';

type Database = Awaited<ReturnType<typeof bookingFixture>>['database'];

/** Lease exactly one queued job and leave every other job untouched. */
async function claim(database: Database, worker: Pool, purpose: string, target: string) {
  await database.query('begin');
  try {
    await database.query('select id from app_private.outbox_jobs where purpose=$1 and id<>$2 for update', [purpose, target]);
    const [job] = await claimJobs(worker, purpose, 1, 60);
    expect(job?.id).toBe(target);
    return job;
  } finally {
    await database.query('rollback');
  }
}

/** Deliver one routing job through the real worker handler, as if it were due now. */
async function route(database: Database, worker: Pool, jobId: string) {
  await database.query('update app_private.outbox_jobs set available_at=now() where id=$1', [jobId]);
  expect(await executeLeasedJob(worker, await claim(database, worker, 'notifications.route', jobId), notificationRouteHandler(worker))).toBe('completed');
}

async function deliveriesFor(database: Database, eventId: string) {
  return (await database.query(
    `select d.id, d.recipient_account_id, d.channel, j.id job_id from app_private.notification_deliveries d
     left join app_private.domain_events e on e.aggregate_id=d.id and e.event_type='notification_dispatch'
     left join app_private.outbox_jobs j on j.event_id=e.id and j.purpose='notifications.send'
     where d.event_id=$1 order by d.recipient_account_id, d.channel`,
    [eventId],
  )).rows as { id: string; recipient_account_id: string; channel: string; job_id: string }[];
}

async function send(database: Database, directory: string, jobId: string) {
  const worker = new Pool({ connectionString: loadLocalSupabase().worker_database_url });
  try {
    const handler = notificationSendHandler(worker, () => createLocalEmailAdapter(directory, true), 'http://localhost:3000');
    expect(await executeLeasedJob(worker, await claim(database, worker, 'notifications.send', jobId), handler)).toBe('completed');
  } finally {
    await worker.end();
  }
}

/** Put a finished job back on the queue, as after a worker dies before its acknowledgement lands. */
const redeliver = (database: Database, jobId: string) => database.query(
  "update app_private.outbox_jobs set state='pending', lease_token=null, lease_expires_at=null, available_at=now() where id=$1", [jobId],
);

const sentTo = async (directory: string) => Promise.all((await readdir(directory)).map(async name =>
  JSON.parse(await readFile(join(directory, name), 'utf8')).message.to as string));

test('GT-904 replaying one booking confirmation five times sends one message to each recipient', async () => {
  const f = await calendarFixture({ isolatedLearners: true });
  const directory = await mkdtemp(join(tmpdir(), 'git-tutor-replay-'));
  try {
    const source = (await f.database.query(
      `select e.id event_id, j.id from app_private.domain_events e join app_private.outbox_jobs j on j.event_id=e.id
       where e.aggregate_id=$1 and e.event_type in ('occurrence_confirmed','booking_confirm_occurrence') and j.purpose='notifications.route'`,
      [f.occurrenceId],
    )).rows;
    expect(source).toHaveLength(1);
    // Five deliveries of the same confirmation, each to a worker that has just restarted.
    for (let replay = 0; replay < 5; replay += 1) {
      if (replay) await redeliver(f.database, source[0].id);
      const worker = new Pool({ connectionString: loadLocalSupabase().worker_database_url });
      try {
        await route(f.database, worker, source[0].id);
      } finally {
        await worker.end();
      }
    }
    const deliveries = await deliveriesFor(f.database, source[0].event_id);
    const perRecipient = deliveries.map(row => `${row.recipient_account_id}:${row.channel}`);
    expect(new Set(perRecipient).size).toBe(perRecipient.length);
    const email = deliveries.filter(row => row.channel === 'email');
    const recipients = new Set(email.map(row => row.recipient_account_id));
    expect([...recipients]).toEqual(expect.arrayContaining([f.learnerActors[0].id, f.actor.id]));
    for (const delivery of email) {
      await send(f.database, directory, delivery.job_id);
      await redeliver(f.database, delivery.job_id);
      await send(f.database, directory, delivery.job_id);
    }
    const addresses = await sentTo(directory);
    expect(addresses).toHaveLength(recipients.size);
    expect(new Set(addresses).size).toBe(recipients.size);
    expect((await f.database.query(
      'select count(*)::int n from app_private.notification_attempts a join app_private.notification_deliveries d on d.id=a.delivery_id where d.event_id=$1 and d.channel=$2',
      [source[0].event_id, 'email'],
    )).rows[0].n).toBe(recipients.size);
  } finally {
    await f.close();
  }
}, 90_000);

test('GT-307 a queued reminder is suppressed by a reschedule and each participant gets one current reminder', async () => {
  const f = await calendarFixture({ isolatedLearners: true });
  const directory = await mkdtemp(join(tmpdir(), 'git-tutor-reminder-'));
  const worker = new Pool({ connectionString: loadLocalSupabase().worker_database_url });
  try {
    const earliestReminder = async () => (await f.database.query(
      `select s.event_id, j.id from app_private.notification_reminder_schedules s
       join app_private.outbox_jobs j on j.event_id=s.event_id and j.purpose='notifications.route'
       join app_private.occurrences o on o.id=s.occurrence_id and o.version=s.occurrence_version
       where s.occurrence_id=$1 order by s.due_at limit 1`,
      [f.occurrenceId],
    )).rows[0] as { event_id: string; id: string };
    const old = await earliestReminder();
    await route(f.database, worker, old.id);
    const queued = (await deliveriesFor(f.database, old.event_id)).filter(row => row.channel === 'email');
    const participants = [f.learnerActors[0], f.actor];
    expect(queued.map(row => row.recipient_account_id).sort()).toEqual(participants.map(actor => actor.id).sort());

    const times = f.interval(30);
    const version = (await f.database.query('select version from app_private.occurrences where id=$1', [f.occurrenceId])).rows[0].version as number;
    const proposal = (await f.rpc('create_operation_proposal', {
      p_kind: 'reschedule', p_target_id: f.occurrenceId,
      p_requested_terms: { target_type: 'occurrence', ...times, time_zone: 'Africa/Cairo', expires_at: new Date(Date.now() + 600_000).toISOString() },
      p_reason: 'Move after the reminder was queued', p_expected_version: version, p_idempotency_key: randomUUID(),
    })).proposal_id as string;
    for (const client of [f.students[0], f.tutor]) {
      const view = await getOperationProposal(client, proposal, { view: client === f.tutor ? 'tutor' : 'customer' });
      await f.rpc('accept_operation_proposal', { p_proposal_id: proposal, p_terms_hash: view.terms_hash, p_expected_version: view.version, p_idempotency_key: randomUUID() }, client);
    }
    const review = await getOperationProposal(f.admin, proposal, { view: 'admin' });
    await f.rpc('approve_operation_proposal', { p_proposal_id: proposal, p_terms_hash: review.terms_hash, p_decision: 'approved', p_reason: 'Accepted by both participants', p_expected_version: review.version, p_idempotency_key: randomUUID() });
    await f.rpc('reschedule_occurrence', {
      p_occurrence_id: f.occurrenceId, p_start_at: times.start_at, p_end_at: times.end_at, p_time_zone: 'Africa/Cairo',
      p_accepted_proposal_id: proposal, p_reason: 'Commit the accepted time', p_expected_version: version, p_idempotency_key: randomUUID(),
    });

    for (const delivery of queued) await send(f.database, directory, delivery.job_id);
    expect(await readdir(directory)).toEqual([]);
    expect((await f.database.query(
      'select distinct state from app_private.notification_deliveries where id=any($1::uuid[])', [queued.map(row => row.id)],
    )).rows).toEqual([{ state: 'suppressed' }]);

    const current = await earliestReminder();
    expect(current.event_id).not.toBe(old.event_id);
    await route(f.database, worker, current.id);
    const fresh = (await deliveriesFor(f.database, current.event_id)).filter(row => row.channel === 'email');
    for (const delivery of fresh) await send(f.database, directory, delivery.job_id);
    expect((await sentTo(directory)).sort()).toEqual(participants.map(actor => actor.email).sort());
    const starts = (await f.database.query(
      'select distinct a.content->>$2 starts_at from app_private.notification_attempts a where a.delivery_id=any($1::uuid[])',
      [fresh.map(row => row.id), 'starts_at'],
    )).rows.map(row => new Date(row.starts_at).toISOString());
    expect(starts).toEqual([times.start_at]);
  } finally {
    await worker.end();
    await f.close();
  }
}, 90_000);

test('GT-906 a hard-bounced notice stays visible until the address is corrected and is then resent once', async () => {
  const f = await bookingFixture({ isolatedLearners: true });
  const config = loadLocalSupabase();
  const worker = new Pool({ connectionString: config.worker_database_url });
  const directory = await mkdtemp(join(tmpdir(), 'git-tutor-bounce-'));
  try {
    const recipient = f.learnerActors[0];
    await f.availability();
    const occurrence = await f.occurrence();
    const enrollment = await f.reserve(occurrence.occurrence_id as string);
    const source = (await f.database.query(
      "select j.id,e.id event_id from app_private.outbox_jobs j join app_private.domain_events e on e.id=j.event_id where e.aggregate_id=$1 and e.event_type='booking_reserve_enrollment' and j.purpose='notifications.route'",
      [enrollment.enrollment_id],
    )).rows[0];
    const route = await claim(f.database, worker, 'notifications.route', source.id);
    await worker.query('select app_private.route_notification_event($1,$2)', [route.id, route.lease_token]);
    const delivery = (await f.database.query(
      "select d.id,j.id job_id from app_private.notification_deliveries d join app_private.domain_events e on e.aggregate_id=d.id and e.event_type='notification_dispatch' join app_private.outbox_jobs j on j.event_id=e.id where d.event_id=$1 and d.recipient_account_id=$2 and d.channel='email'",
      [source.event_id, recipient.id],
    )).rows[0];

    const handler = notificationSendHandler(worker, () => createLocalEmailAdapter(directory, true), 'http://localhost:3000');
    const attempts = async () => (await f.database.query(
      'select id,state,destination,provider_message_id from app_private.notification_attempts where delivery_id=$1 order by attempt_number', [delivery.id],
    )).rows;
    const bounce = (attempt: { id: string; provider_message_id: string }, callbackId = randomUUID()) => worker.query(
      'select app_private.record_email_callback($1,$2,$3,$4,$5)',
      [attempt.id, attempt.provider_message_id, callbackId, 'bounced', new Date().toISOString()],
    );
    const listed = async () => ((await f.rpc('list_notification_deliveries', { p_limit: 100, p_state: 'bounced' })) as unknown as {
      items: { delivery_id: string; can_retry: boolean }[];
    }).items.find(item => item.delivery_id === delivery.id);
    const tasks = async () => (await f.database.query(
      'select state from app_private.notification_contact_tasks where delivery_id=$1', [delivery.id],
    )).rows;
    const retry = (client = f.admin, key: string = randomUUID()) => client.rpc('retry_notification', {
      p_delivery_id: delivery.id, p_reason: 'Recipient confirmed the corrected address', p_idempotency_key: key,
    });

    expect(await executeLeasedJob(worker, await claim(f.database, worker, 'notifications.send', delivery.job_id), handler)).toBe('completed');
    const [first] = await attempts();
    expect(first.destination).toBe(recipient.email);
    const callbackId = randomUUID();
    await bounce(first, callbackId);

    // The failure stays listed with an open task, and the address that bounced cannot be sent to again.
    expect(await listed()).toMatchObject({ can_retry: false });
    expect(await tasks()).toEqual([{ state: 'open' }]);
    expect((await retry()).error?.message).toBe('STATE_CONFLICT');

    const provider = createClient(config.url, config.secret_key, { auth: { persistSession: false, autoRefreshToken: false } });
    const corrected = `corrected-${randomUUID()}@example.test`;
    expect((await provider.auth.admin.updateUserById(recipient.id, { email: corrected, email_confirm: true })).error).toBeNull();
    expect(await listed()).toMatchObject({ can_retry: true });
    expect(await tasks()).toEqual([{ state: 'open' }]);

    expect((await retry(f.students[1])).error?.message).toBe('FORBIDDEN');
    const key = randomUUID();
    const queued = await retry(f.admin, key);
    expect(queued.error).toBeNull();
    expect((await retry(f.admin, key)).data).toEqual(queued.data);
    expect((await retry()).error?.message).toBe('STATE_CONFLICT');

    const next = (await f.database.query(
      "select j.id from app_private.outbox_jobs j join app_private.domain_events e on e.id=j.event_id where e.aggregate_id=$1 and j.purpose='notifications.send' and j.state='pending'", [delivery.id],
    )).rows;
    expect(next).toHaveLength(1);
    expect(await executeLeasedJob(worker, await claim(f.database, worker, 'notifications.send', next[0].id), handler)).toBe('completed');

    const resent = await attempts();
    expect(resent.map(row => [row.state, row.destination])).toEqual([['bounced', recipient.email], ['sent', corrected]]);
    expect((await readdir(directory)).sort()).toEqual(resent.map(row => `${row.id}.json`).sort());
    expect(JSON.parse(await readFile(join(directory, `${resent[1].id}.json`), 'utf8')).message.to).toBe(corrected);
    expect(await tasks()).toEqual([{ state: 'resolved' }]);
    expect((await f.database.query(
      "select count(*)::int n from app_private.domain_events where event_type='notification_retry_requested' and aggregate_id=$1", [delivery.id],
    )).rows[0].n).toBe(1);

    // Late callbacks about the replaced address must not reopen the resolved task.
    await bounce(first, callbackId);
    await bounce(first);
    expect(await tasks()).toEqual([{ state: 'resolved' }]);

    // A bounce from the corrected address is a new failure and must surface again.
    await bounce(resent[1]);
    expect(await tasks()).toEqual([{ state: 'open' }]);
    expect(await listed()).toMatchObject({ can_retry: false });
  } finally {
    await worker.end();
    await f.close();
  }
}, 90_000);
