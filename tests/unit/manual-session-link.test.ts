import { expect, test } from 'vitest';
import { meetingAccessSchema, meetingCommands } from '../../src/modules/teaching/meetings';
import { findMeetingReadRoute, meetingCommandRoutes } from '../../src/server/meeting-http';

const occurrence = '20f368dd-1421-4d41-a618-e9b75d93849c';
const access = { occurrence_id: occurrence, occurrence_version: 2, meeting_generation: 2, integration_state: 'manual' };
const save = (p_meet_url: string) => meetingCommands.set_instructor_meet_link.input.safeParse({
  p_occurrence_id: occurrence, p_meet_url, p_expected_version: 1, p_idempotency_key: 'manual-link',
});

test('preserves signed HTTPS classroom URLs without requiring a Google account', () => {
  for (const join_url of ['https://class.example.test:8443/RoomA?pwd=Ab%2F#K', 'https://meet.google.com/abc-defg-hij', 'https://مدرسة.example/غرفة']) {
    expect(save(join_url).success).toBe(true);
    expect(meetingAccessSchema.parse({ ...access, join_url }).join_url).toBe(join_url);
  }
  expect(save('').success).toBe(true);
});

test('neither incoming nor returned meeting links permit credentials or unsafe destinations', () => {
  for (const join_url of ['javascript:alert(1)', '//example.test', 'http://class.example', 'https:///x', 'https://user@site.test',
    'https://@site.test', 'https://site.test:99999', 'https://a\\@b.test', 'https://a.test/\nx', 'https://a.test/' + 'x'.repeat(2048)]) {
    expect(save(join_url).success, join_url).toBe(false);
    expect(meetingAccessSchema.safeParse({ ...access, join_url }).success).toBe(false);
  }
  expect(meetingAccessSchema.safeParse({ ...access, integration_state: 'simulated', join_url: 'https://meet.example.test/fake' }).success).toBe(false);
});

test('only the instructor link command remains; calendar connection endpoints are absent', () => {
  expect(meetingCommandRoutes.map(route => route.rpc)).toEqual(['set_instructor_meet_link']);
  for (const url of ['calendar/connection', 'calendar/connections']) expect(findMeetingReadRoute(url)).toBeUndefined();
});
