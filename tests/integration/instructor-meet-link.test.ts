import { randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { calendarFixture } from '../helpers/calendar';
import { adminDatabase } from '../helpers/supabase';
import { getMeetingAccess, getOccurrenceMeeting } from '../../src/modules/teaching/meetings';

const link = 'https://Rooms.Example.TEST/AbC/Session?Pwd=Keep#Frag';
const origin = 'https://rooms.example.test/';

async function expectNoCalendarDelivery(database: Client, occurrenceId: string) {
  const count = async (sql: string) => (await database.query<{ n: number }>(sql, [occurrenceId])).rows[0].n;
  expect(await count(`select count(*)::int n from app_private.domain_events e
    join app_private.outbox_jobs j on j.event_id = e.id
    where e.aggregate_id = $1 and j.purpose = 'calendar.sync'`)).toBe(0);
  expect(await count('select count(*)::int n from app_private.calendar_events where occurrence_id = $1')).toBe(0);
  expect(await count(`select count(*)::int n from app_private.provider_connections c
    join app_private.occurrences o on o.tutor_id = c.owner_tutor_id
    where o.id = $1`)).toBe(0);
}

test('the assigned tutor and enrolled student receive the exact pasted https link and a guardian does not', async () => {
  const f = await calendarFixture({ isolatedLearners: true });
  try {
    const before = await getOccurrenceMeeting(f.tutor, f.occurrenceId, { view: 'tutor' });
    expect(before).toMatchObject({
      can_join: false, join_path: null, reason: 'INSTRUCTOR_LINK_REQUIRED', meeting_status: 'not_requested', integration_state: 'manual',
    });
    expect(before).not.toHaveProperty('join_url');
    expect(JSON.stringify(before)).not.toContain('example.test');
    const saved = await f.rpc('set_instructor_meet_link', {
      p_occurrence_id: f.occurrenceId,
      p_meet_url: `  ${link}  `,
      p_expected_version: before.occurrence_version,
      p_idempotency_key: randomUUID(),
    }, f.tutor);
    expect(Number(saved.version)).toBe(before.occurrence_version + 1);
    const tutor = await getMeetingAccess(f.tutor, f.occurrenceId, { view: 'tutor' });
    const learner = await getMeetingAccess(f.learner, f.occurrenceId);
    expect(learner).toEqual(tutor);
    expect(learner).toMatchObject({
      join_url: link, integration_state: 'manual', occurrence_version: Number(saved.version), meeting_generation: Number(saved.version),
    });
    const learnerRoom = await getOccurrenceMeeting(f.learner, f.occurrenceId);
    expect(learnerRoom).toMatchObject({
      can_join: true, meeting_status: 'ready', reason: null, integration_state: 'manual',
      occurrence_version: Number(saved.version), meeting_generation: Number(saved.version),
      join_path: `/api/v1/occurrences/${f.occurrenceId}/meeting/access`,
    });
    expect(learnerRoom).not.toHaveProperty('join_url');
    expect(JSON.stringify(learnerRoom)).not.toContain(link);
    expect((await f.database.query('select instructor_meet_url from app_private.occurrences where id=$1', [f.occurrenceId])).rows[0].instructor_meet_url).toBe(link);
    const staff = await getOccurrenceMeeting(f.admin, f.occurrenceId, { view: 'admin' });
    expect(staff).toMatchObject({ meeting_status: 'ready', can_join: false, join_path: null, reason: null, integration_state: 'manual' });
    expect(staff).not.toHaveProperty('join_url');
    expect(JSON.stringify(staff)).not.toContain(link);
    await expect(getMeetingAccess(f.admin, f.occurrenceId, { view: 'admin' })).rejects.toThrow('STATE_CONFLICT');
    await expect(getMeetingAccess(f.reviewer, f.occurrenceId, { view: 'admin' })).rejects.toThrow('FORBIDDEN');
    await expect(getMeetingAccess(f.students[1], f.occurrenceId)).rejects.toThrow('NOT_FOUND');
    await expect(f.rpc('set_instructor_meet_link', {
      p_occurrence_id: f.occurrenceId, p_meet_url: 'https://rooms.example.test/student-attempt',
      p_expected_version: Number(saved.version), p_idempotency_key: randomUUID(),
    }, f.learner)).rejects.toThrow('FORBIDDEN');
    expect((await getMeetingAccess(f.learner, f.occurrenceId)).join_url).toBe(link);

    // Booking consent is active. Only the enrolled student's own account may retrieve the link.
    const guardian = f.students[2];
    const { items } = await f.rpc('get_my_verified_contacts', {}, guardian);
    const invitation = await f.rpc('create_guardian_invitation', {
      p_contact_id: (items as { contact_id: string }[])[0].contact_id, p_scopes: ['booking'],
      p_expires_at: new Date(Date.now() + 3600000).toISOString(), p_idempotency_key: randomUUID(),
    }, f.learner);
    const { rows: [event] } = await f.database.query("select payload->>'single_use_token' token from app_private.domain_events where event_type='guardian_invitation_created' and aggregate_id=$1", [invitation.invitation_id]);
    const consent = await f.rpc('accept_guardian_invitation', {
      p_invitation_id: invitation.invitation_id, p_single_use_token: event.token, p_expected_version: 1, p_idempotency_key: randomUUID(),
    }, guardian);
    expect(consent.guardian_link_id).toEqual(expect.any(String));
    const guardianAccess = await guardian.rpc('get_meeting_access', {
      p_occurrence_id: f.occurrenceId, p_view: 'customer', p_learner_id: f.learnerId,
    });
    expect(guardianAccess.error?.message).toBe('NOT_FOUND');
    expect(guardianAccess.data).toBeNull();
    expect(JSON.stringify(guardianAccess)).not.toContain(link);
    expect(JSON.stringify(guardianAccess)).not.toContain('Pwd=Keep');
    await expect(getMeetingAccess(guardian, f.occurrenceId, { learner_id: f.learnerId })).rejects.toThrow('NOT_FOUND');
    await expect(getOccurrenceMeeting(guardian, f.occurrenceId, { learner_id: f.learnerId })).rejects.toThrow('NOT_FOUND');
    expect((await getMeetingAccess(f.learner, f.occurrenceId)).join_url).toBe(link);

    const maxUrl = `${origin}${'A'.repeat(2048 - origin.length)}`;
    expect(maxUrl).toHaveLength(2048);
    const long = await f.rpc('set_instructor_meet_link', {
      p_occurrence_id: f.occurrenceId, p_meet_url: maxUrl, p_expected_version: Number(saved.version), p_idempotency_key: randomUUID(),
    }, f.tutor);
    expect((await getMeetingAccess(f.learner, f.occurrenceId)).join_url).toBe(maxUrl);
    expect((await getMeetingAccess(f.tutor, f.occurrenceId, { view: 'tutor' })).join_url).toBe(maxUrl);
    const tooLong = `${origin}${'B'.repeat(2049 - origin.length)}`;
    expect(tooLong).toHaveLength(2049);
    for (const p_meet_url of [tooLong, 'https://user:secret@rooms.example.test/room', 'https://user@rooms.example.test/room', 'http://rooms.example.test/room']) {
      await expect(f.rpc('set_instructor_meet_link', {
        p_occurrence_id: f.occurrenceId, p_meet_url, p_expected_version: Number(long.version), p_idempotency_key: randomUUID(),
      }, f.tutor)).rejects.toThrow('VALIDATION_ERROR');
    }
    expect((await f.database.query('select instructor_meet_url from app_private.occurrences where id=$1', [f.occurrenceId])).rows[0].instructor_meet_url).toBe(maxUrl);
    expect((await getMeetingAccess(f.learner, f.occurrenceId)).join_url).toBe(maxUrl);
    await expectNoCalendarDelivery(f.database, f.occurrenceId);
  } finally {
    await f.close();
  }
}, 120000);

describe('manual room eligibility', () => {
  let f: Awaited<ReturnType<typeof calendarFixture>>;
  beforeAll(async () => {
    f = await calendarFixture({ isolatedLearners: true });
    const before = await getOccurrenceMeeting(f.tutor, f.occurrenceId, { view: 'tutor' });
    expect(before).toMatchObject({ reason: 'INSTRUCTOR_LINK_REQUIRED', can_join: false, join_path: null, integration_state: 'manual' });
    await f.rpc('set_instructor_meet_link', {
      p_occurrence_id: f.occurrenceId, p_meet_url: link, p_expected_version: before.occurrence_version, p_idempotency_key: randomUUID(),
    }, f.tutor);
    const access = await getMeetingAccess(f.learner, f.occurrenceId);
    expect(access.join_url).toBe(link);
    expect(access.integration_state).toBe('manual');
    expect(access.meeting_generation).toBe(access.occurrence_version);
    await expectNoCalendarDelivery(f.database, f.occurrenceId);
  }, 90000);
  afterAll(async () => { await f?.close(); });

  // Change only this fixture's record, inside rollback. Exercise the actual public
  // read functions as the learner with their signed-in claims, not as the fixture owner.
  test.each([
    ['removed seat', "update app_private.enrollments set state='cancelled' where id=$1", 'enrollmentId', 'ACCESS_REVOKED'],
    ['forming session', "update app_private.occurrences set state='forming' where id=$1", 'occurrenceId', 'NOT_CONFIRMED'],
    ['cancelled session', "update app_private.occurrences set state='cancelled' where id=$1", 'occurrenceId', 'ACCESS_REVOKED'],
    ['past end', "update app_private.occurrences set start_at=now()-interval '2 hours',end_at=now()-interval '1 hour' where id=$1", 'occurrenceId', 'SESSION_ENDED'],
    ['unverified tutor', 'update auth.users set email_confirmed_at=null where id=$1', 'actorId', 'ACCESS_REVOKED'],
    ['inactive tutor', 'update app_private.accounts set active=false where id=$1', 'actorId', 'ACCESS_REVOKED'],
    ['revoked tutor role', "update app_private.account_roles set revoked_at=now() where account_id=$1 and role='tutor' and revoked_at is null", 'actorId', 'ACCESS_REVOKED'],
    ['withdrawn instructor profile', 'update app_private.tutors set approved_profile_version_id=null where id=$1', 'tutorId', 'ACCESS_REVOKED'],
  ] as const)('%s prevents readiness and retrieval', async (_label, prepare, target, reason) => {
    const session = (await f.learner.auth.getSession()).data.session!;
    const claims = Buffer.from(session.access_token.split('.')[1], 'base64url').toString();
    await f.database.query('begin');
    try {
      expect((await f.database.query(prepare, [target === 'actorId' ? f.actor.id : f[target]])).rowCount).toBe(1);
      await f.database.query("select set_config('request.jwt.claims',$1,true)", [claims]);
      await f.database.query('set local role authenticated');
      const { rows: [{ view }] } = await f.database.query('select api.get_occurrence_meeting($1) as view', [f.occurrenceId]);
      expect(view).toMatchObject({ can_join: false, join_path: null, reason, integration_state: 'manual' });
      expect(view.join_url ?? null).toBeNull();
      expect(JSON.stringify(view)).not.toContain(link);
      expect(JSON.stringify(view)).not.toContain('Pwd=Keep');
      if (reason !== 'NOT_CONFIRMED') expect(view.meeting_status).toBe('revoked');
      await expect(f.database.query('select api.get_meeting_access($1)', [f.occurrenceId])).rejects.toThrow('STATE_CONFLICT');
    } finally { await f.database.query('rollback'); }
  });
});

test('GT-402 clearing a session link withdraws that URL and does not open a calendar room', async () => {
  const f = await calendarFixture({ isolatedLearners: true });
  try {
    const before = await getOccurrenceMeeting(f.tutor, f.occurrenceId, { view: 'tutor' });
    const save = (p_meet_url: string, p_expected_version: number) => f.rpc('set_instructor_meet_link', {
      p_occurrence_id: f.occurrenceId, p_meet_url, p_expected_version, p_idempotency_key: randomUUID(),
    }, f.tutor);
    const manual = await save(link, before.occurrence_version);
    expect(await getMeetingAccess(f.learner, f.occurrenceId)).toMatchObject({
      occurrence_version: Number(manual.version), meeting_generation: Number(manual.version), integration_state: 'manual', join_url: link,
    });
    await expect(getMeetingAccess(f.admin, f.occurrenceId, { view: 'admin' })).rejects.toThrow('STATE_CONFLICT');
    await save('', Number(manual.version));
    await expect(getMeetingAccess(f.learner, f.occurrenceId)).rejects.toThrow('STATE_CONFLICT');
    await expect(getMeetingAccess(f.tutor, f.occurrenceId, { view: 'tutor' })).rejects.toThrow('STATE_CONFLICT');
    const status = await getOccurrenceMeeting(f.learner, f.occurrenceId);
    expect(status).toMatchObject({
      can_join: false, join_path: null, reason: 'INSTRUCTOR_LINK_REQUIRED', meeting_status: 'not_requested', integration_state: 'manual',
    });
    expect(status).not.toHaveProperty('join_url');
    expect(JSON.stringify(status)).not.toContain(link);
    expect((await f.database.query('select instructor_meet_url from app_private.occurrences where id=$1', [f.occurrenceId])).rows[0].instructor_meet_url).toBeNull();
    await expectNoCalendarDelivery(f.database, f.occurrenceId);
  } finally { await f.close(); }
}, 90000);

test('GT-402 a join concurrent with a tutor saving a replacement returns the new version and its URL together', async () => {
  const f = await calendarFixture({ isolatedLearners: true });
  const reader = await adminDatabase(), writer = f.database;
  const next = 'https://Rooms.Example.TEST/Second/Room?Pwd=Two#Part';
  try {
    const version = (await getOccurrenceMeeting(f.tutor, f.occurrenceId, { view: 'tutor' })).occurrence_version;
    const saved = await f.rpc('set_instructor_meet_link', {
      p_occurrence_id: f.occurrenceId, p_meet_url: link, p_expected_version: version, p_idempotency_key: randomUUID(),
    }, f.tutor);
    for (const [db, client] of [[reader, f.learner], [writer, f.tutor]] as const) {
      const session = (await client.auth.getSession()).data.session!;
      await db.query("begin; set local statement_timeout='10s'");
      await db.query("select set_config('request.jwt.claims',$1,true)", [Buffer.from(session.access_token.split('.')[1], 'base64url').toString()]);
      await db.query('set local role authenticated');
    }
    const { rows: [{ pid }] } = await reader.query('select pg_backend_pid() as pid');
    const { rows: [{ updated }] } = await writer.query('select api.set_instructor_meet_link($1,$2,$3,$4) updated',
      [f.occurrenceId, next, saved.version, randomUUID()]);
    const join = reader.query('select api.get_meeting_access($1) as access', [f.occurrenceId]);
    // Observe the actual lock wait before committing; do not infer ordering from a delay.
    const observed = join.then(r => r.rows[0].access, (e: Error) => ({ error: e.message }));
    await expect.poll(async () => (await writer.query('select pg_backend_pid()=any(pg_blocking_pids($1)) as waiting', [pid])).rows[0].waiting,
      { timeout: 5000 }).toBe(true);
    await writer.query('commit');
    expect(await observed).toMatchObject({
      occurrence_version: updated.version, meeting_generation: updated.version, integration_state: 'manual', join_url: next,
    });
    expect(JSON.stringify(await observed)).not.toContain('Pwd=Keep');
  } finally {
    await writer.query('rollback');
    await reader.query('rollback');
    await reader.end();
    await f.close();
  }
}, 90000);
