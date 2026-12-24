import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { privateGroupFixture, GROUP3_PRICE } from '../helpers/private-groups';
import { catalogFixtureIds } from '../../tools/catalog-seed';

describe('private group for friends who come together', () => {
  let f: Awaited<ReturnType<typeof privateGroupFixture>>;
  beforeAll(async () => { f = await privateGroupFixture(); }, 180_000);
  afterAll(async () => { await f?.close(); });

  test('customer service creates a private group of three from a request', async () => {
    const requestId = await f.request();
    const args = f.groupArgs(requestId);
    const response = await f.reviewer.rpc('create_private_group', args);
    expect(response.error).toBeNull();
    expect(response.status).toBe(201);
    const data = response.data as { occurrence_id: string; enrollment_ids: string[] };
    const occurrence = await f.occurrence(data.occurrence_id);
    expect(occurrence).toMatchObject({ state: 'forming', format: 'group', target_tier: 3 });
    expect(occurrence.confirmation_deadline_at).toEqual(occurrence.start_at);
    const seats = await f.seats(data.occurrence_id);
    expect(seats.map(seat => seat.learner_id)).toEqual(f.learners.slice(0, 3));
    for (const seat of seats) {
      expect(seat).toMatchObject({ state: 'held', hold_kind: 'ordinary' });
      expect(seat.hold_expires_at).toEqual(occurrence.start_at);
      expect(seat.quote_expires_at).toEqual(occurrence.start_at);
      expect(Number(seat.customer_price_minor)).toBe(GROUP3_PRICE);
    }
    const request = (await f.database.query('select state, matched_occurrence_id from app_private.tutoring_requests where id=$1', [requestId])).rows[0];
    expect(request).toEqual({ state: 'matched', matched_occurrence_id: data.occurrence_id });
    const notices = await f.database.query("select count(*)::int n from app_private.domain_events where event_type='enrollment_held' and aggregate_id = any($1::uuid[])", [data.enrollment_ids]);
    expect(notices.rows[0].n).toBe(3);
    expect((await f.reviewer.rpc('create_private_group', args)).data).toEqual(data);
  });

  test('a learner cannot create a private group', async () => {
    const requestId = await f.request();
    expect((await f.students[0].rpc('create_private_group', f.groupArgs(requestId))).error?.message).toBe('FORBIDDEN');
  });

  test('group size, request learner and payment date are enforced without partial records', async () => {
    const requestId = await f.request();
    const counts = async () => (await f.database.query(
      'select (select count(*)::int from app_private.occurrences where tutor_id=$1) occurrences, (select count(*)::int from app_private.private_groups where request_id=$2) groups',
      [f.tutorId, requestId])).rows[0];
    const before = await counts();
    const refused = async (overrides: Record<string, unknown>, code: string) =>
      expect((await f.reviewer.rpc('create_private_group', f.groupArgs(requestId, overrides))).error?.message).toBe(code);
    await refused({ p_learner_ids: f.learners.slice(0, 2) }, 'CAPACITY_CONFLICT');
    await refused({ p_learner_ids: f.learners.slice(1, 4) }, 'VALIDATION_ERROR');
    await refused({ p_learner_ids: [f.learners[0], f.learners[0], f.learners[1]] }, 'VALIDATION_ERROR');
    await refused({ p_payment_due_at: new Date(Date.now() - 60_000).toISOString() }, 'INVALID_TIME');
    const times = f.interval();
    await refused({ p_start_at: times.start_at, p_end_at: times.end_at, p_payment_due_at: times.start_at }, 'INVALID_TIME');
    expect(await counts()).toEqual(before);
    await f.create(requestId);
    await refused({}, 'STATE_CONFLICT');
  });

  test('a private group is invisible and closed to outsiders', async () => {
    const { occurrence_id: occurrenceId } = await f.create(await f.request());
    const outsider = f.students[3];
    const listed = await outsider.rpc('list_offer_occurrences', { p_offer_id: catalogFixtureIds.group3_offer, p_limit: 100 });
    expect(listed.error).toBeNull();
    expect(JSON.stringify(listed.data)).not.toContain(occurrenceId);
    const offers = await outsider.rpc('list_public_offers', { p_limit: 100 });
    expect(offers.error).toBeNull();
    expect(JSON.stringify(offers.data)).not.toContain(occurrenceId);
    for (const name of ['reserve_enrollment', 'join_waitlist']) {
      const refused = await outsider.rpc(name, { p_occurrence_id: occurrenceId, p_learner_id: f.learners[3], p_idempotency_key: randomUUID() });
      expect(refused.error?.message).toBe('NOT_FOUND');
    }
    const otherRequest = await f.request('group3', 3);
    const matches = await f.reviewer.rpc('list_tutoring_request_matches', { p_request_id: otherRequest, p_limit: 100 });
    expect(matches.error).toBeNull();
    expect(JSON.stringify(matches.data)).not.toContain(occurrenceId);
    const seats = await f.database.query('select app_private.booking_available_seats(o) n from app_private.occurrences o where id=$1', [occurrenceId]);
    expect(seats.rows[0].n).toBe(0);
  });
});
