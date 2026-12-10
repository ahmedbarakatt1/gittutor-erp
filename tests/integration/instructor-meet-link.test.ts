import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { calendarFixture } from '../helpers/calendar';
import { getMeetingAccess, getOccurrenceMeeting } from '../../src/modules/teaching/meetings';

const link = 'https://meet.google.com/abc-defg-hij';

test('the assigned instructor link is the join button for that instructor and learner only', async () => {
  const f = await calendarFixture({ isolatedLearners: true });
  try {
    const before = await getOccurrenceMeeting(f.tutor, f.occurrenceId, { view: 'tutor' });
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
    expect((await getOccurrenceMeeting(f.admin, f.occurrenceId, { view: 'admin' })).can_join).toBe(false);
    await expect(getMeetingAccess(f.admin, f.occurrenceId, { view: 'admin' })).rejects.toThrow('STATE_CONFLICT');
    await expect(f.rpc('set_instructor_meet_link', {
      p_occurrence_id: f.occurrenceId, p_meet_url: 'https://evil.example/meet', p_expected_version: saved.version, p_idempotency_key: randomUUID(),
    }, f.tutor)).rejects.toThrow('VALIDATION_ERROR');
    expect((await f.database.query('select instructor_meet_url from app_private.occurrences where id=$1', [f.occurrenceId])).rows[0].instructor_meet_url).toContain('meet.google.com');
  } finally {
    await f.close();
  }
}, 90000);
