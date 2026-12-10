import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { calendarFixture, provisionFakeMeeting } from '../helpers/calendar';
import { adminDatabase } from '../helpers/supabase';
import { getMeetingAccess, getOccurrenceMeeting } from '../../src/modules/teaching/meetings';

const link = 'https://meet.google.com/abc-defg-hij';

test('the assigned instructor link is the join button for that instructor and learner only', async () => {
  const f = await calendarFixture({ isolatedLearners: true });
  try {
    const before = await getOccurrenceMeeting(f.tutor, f.occurrenceId, { view: 'tutor' });
    // calendarFixture connects this tutor before confirmation. Its queued provider room
    // is provisioning, not waiting for the instructor to supply a manual link.
    expect(before).toMatchObject({ reason: 'PROVISIONING', meeting_status: 'pending', can_join: false });
    const saved = await f.rpc('set_instructor_meet_link', {
      p_occurrence_id: f.occurrenceId,
      p_meet_url: ' HTTPS://MEET.GOOGLE.COM/abc-defg-hij?authuser=0 ',
      p_expected_version: before.occurrence_version,
      p_idempotency_key: randomUUID(),
    }, f.tutor);
    expect(saved.version).toBe(before.occurrence_version + 1);
    const tutor = await getOccurrenceMeeting(f.tutor, f.occurrenceId, { view: 'tutor' });
    const learner = await getOccurrenceMeeting(f.learner, f.occurrenceId);
    expect(tutor.can_join).toBe(true);
    expect(learner.can_join).toBe(true);
    expect((await getMeetingAccess(f.tutor, f.occurrenceId, { view: 'tutor' })).join_url).toBe(link + '?authuser=0');
    expect((await getMeetingAccess(f.learner, f.occurrenceId)).join_url).toBe(link + '?authuser=0');
    const staff = await getOccurrenceMeeting(f.admin, f.occurrenceId, { view: 'admin' });
    expect(staff).toMatchObject({ meeting_status: 'ready', can_join: false, join_path: null });
    expect(staff).not.toHaveProperty('join_url');
    await expect(getMeetingAccess(f.admin, f.occurrenceId, { view: 'admin' })).rejects.toThrow('STATE_CONFLICT');
    await expect(getMeetingAccess(f.reviewer, f.occurrenceId, { view: 'admin' })).rejects.toThrow('FORBIDDEN');
    await expect(getMeetingAccess(f.students[1], f.occurrenceId)).rejects.toThrow('NOT_FOUND');

    const guardian = f.students[2];
    const { items } = await f.rpc('get_my_verified_contacts', {}, guardian);
    const invitation = await f.rpc('create_guardian_invitation', {
      p_contact_id: (items as {contact_id: string}[])[0].contact_id, p_scopes: ['booking'],
      p_expires_at: new Date(Date.now() + 3600000).toISOString(), p_idempotency_key: randomUUID(),
    }, f.learner);
    const { rows: [event] } = await f.database.query("select payload->>'single_use_token' token from app_private.domain_events where event_type='guardian_invitation_created' and aggregate_id=$1", [invitation.invitation_id]);
    const consent = await f.rpc('accept_guardian_invitation', { p_invitation_id: invitation.invitation_id,
      p_single_use_token: event.token, p_expected_version: 1, p_idempotency_key: randomUUID() }, guardian);
    expect((await getMeetingAccess(guardian, f.occurrenceId, { learner_id: f.learnerId })).join_url).toBe(link + '?authuser=0');
    await f.rpc('revoke_guardian_link', { p_guardian_link_id: consent.guardian_link_id, p_reason: 'Synthetic end of booking consent',
      p_expected_version: consent.version, p_idempotency_key: randomUUID() }, f.learner);
    await expect(getMeetingAccess(guardian, f.occurrenceId, { learner_id: f.learnerId })).rejects.toThrow('NOT_FOUND');
    await expect(f.rpc('set_instructor_meet_link', {
      p_occurrence_id: f.occurrenceId, p_meet_url: 'https://evil.example/meet', p_expected_version: saved.version, p_idempotency_key: randomUUID(),
    }, f.tutor)).rejects.toThrow('VALIDATION_ERROR');
    expect((await f.database.query('select instructor_meet_url from app_private.occurrences where id=$1', [f.occurrenceId])).rows[0].instructor_meet_url).toContain('meet.google.com');
  } finally {
    await f.close();
  }
}, 90000);

describe('manual room eligibility', () => {
  let f: Awaited<ReturnType<typeof calendarFixture>>;
  beforeAll(async () => {
    f = await calendarFixture({ isolatedLearners: true });
    const before = await getOccurrenceMeeting(f.tutor, f.occurrenceId, { view: 'tutor' });
    await f.rpc('set_instructor_meet_link', { p_occurrence_id: f.occurrenceId, p_meet_url: link,
      p_expected_version: before.occurrence_version, p_idempotency_key: randomUUID() }, f.tutor);
    expect((await getMeetingAccess(f.learner, f.occurrenceId)).join_url).toBe(link);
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
      expect(view).toMatchObject({ can_join: false, join_path: null, reason });
      if (reason !== 'NOT_CONFIRMED') expect(view.meeting_status).toBe('revoked');
      await expect(f.database.query('select api.get_meeting_access($1)', [f.occurrenceId])).rejects.toThrow('STATE_CONFLICT');
    } finally { await f.database.query('rollback'); }
  });
});

test('clearing a manual override never serves the stale link; a resynced Calendar room retains legacy access', async () => {
  const f = await calendarFixture({ isolatedLearners: true });
  try {
    const before = await provisionFakeMeeting(f, f.occurrenceId);
    const legacy = await getMeetingAccess(f.admin, f.occurrenceId, { view: 'admin' });
    const save = (p_meet_url: string, p_expected_version: number) => f.rpc('set_instructor_meet_link', {
      p_occurrence_id: f.occurrenceId, p_meet_url, p_expected_version, p_idempotency_key: randomUUID(),
    }, f.tutor);
    const manual = await save(link, before.occurrence_version);
    expect(await getMeetingAccess(f.learner, f.occurrenceId)).toMatchObject({ occurrence_version: manual.version, join_url: link });
    await expect(getMeetingAccess(f.admin, f.occurrenceId, { view: 'admin' })).rejects.toThrow('STATE_CONFLICT');
    await save('', Number(manual.version));
    await expect(getMeetingAccess(f.learner, f.occurrenceId)).rejects.toThrow('STATE_CONFLICT');
    await provisionFakeMeeting(f, f.occurrenceId);
    expect((await getMeetingAccess(f.learner, f.occurrenceId)).join_url).toBe(legacy.join_url);
    expect((await getMeetingAccess(f.admin, f.occurrenceId, { view: 'admin' })).join_url).toBe(legacy.join_url);
  } finally { await f.close(); }
}, 90000);

test('a join concurrent with a tutor saving a replacement returns the new version and its URL together', async () => {
  const f = await calendarFixture({ isolatedLearners: true });
  const reader = await adminDatabase(), writer = f.database;
  const next = 'https://meet.google.com/ddd-eeee-fff';
  try {
    const version = (await getOccurrenceMeeting(f.tutor, f.occurrenceId, { view: 'tutor' })).occurrence_version;
    const saved = await f.rpc('set_instructor_meet_link', { p_occurrence_id: f.occurrenceId, p_meet_url: link,
      p_expected_version: version, p_idempotency_key: randomUUID() }, f.tutor);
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
    expect(await observed).toMatchObject({ occurrence_version: updated.version, join_url: next });
  } finally {
    await writer.query('rollback');
    await reader.query('rollback');
    await reader.end();
    await f.close();
  }
}, 90000);
