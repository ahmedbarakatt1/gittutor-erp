import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Pool, type Client } from 'pg';
import { paymentFixture } from './payments';
import { settleEnrollment } from './financial-booking';
import { loadLocalSupabase } from './supabase';
import { claimJobs } from '../../src/worker/claims';
import { executeLeasedJob } from '../../src/worker/execute';
import { calendarHandler } from '../../src/worker/calendar';
import { createFakeCalendarAdapter } from '../../src/server/providers/calendar';
import { getOperationProposal } from '../../src/modules/booking/queries';
import { getTutorReassignment } from '../../src/modules/teaching/operations';

type Actor = { id: string; email: string; password: string };

export type CalendarSeat = {
  actor: Actor;
  tutorId: string;
  learner: Actor;
  learnerId: string;
  occurrenceId: string;
  enrollmentId: string;
  startAt: string;
  endAt: string;
};

export type CalendarRoom = {
  occurrenceId: string;
  tutorId: string;
  connectionId: string | null;
  organizerEmail: string | null;
  ownerTutorId: string | null;
  providerEventId: string | null;
  joinUrl: string | null;
  meetingGeneration: number | null;
};

export type RetiredRoom = {
  occurrenceId: string;
  connectionId: string;
  providerEventId: string;
  status: string;
};

type Seat = CalendarSeat & { fixture: SeatFixture };
type SeatFixture = Awaited<ReturnType<typeof paymentFixture>>;

export type TutorCalendarFixture = {
  tutors: CalendarSeat[];
  admin: Actor;
  database: Client;
  drainCalendarJobs: () => Promise<void>;
  rooms: () => Promise<CalendarRoom[]>;
  retiredRooms: () => Promise<RetiredRoom[]>;
  rescheduleFirstAwayFromOverlap: () => Promise<{ startAt: string; endAt: string }>;
  reassignFirstToSecond: () => Promise<void>;
  close: () => Promise<void>;
};

const MIGRATIONS = [
  'supabase/migrations/20261209140000_tutor_calendar_connections.sql',
  'supabase/migrations/20261209150000_tutor_calendar_lifecycle.sql',
];

/**
 * Two independent tutors from bookingFixture(), each with an approved profile
 * and a synthetic confirmed booking. The signed-in tutor binds their own
 * calendar. This helper does not create an admin organizer.
 */
export async function tutorCalendarFixture(): Promise<TutorCalendarFixture> {
  for (const migration of MIGRATIONS) await access(migration);
  const first = await confirmedSeat();
  let second: Seat;
  try {
    second = await confirmedSeat();
  } catch (error) {
    await first.fixture.close();
    throw error;
  }
  const seats = [first, second];
  const occurrenceIds = seats.map(seat => seat.occurrenceId);
  assert.ok(
    Date.parse(first.startAt) < Date.parse(second.endAt) && Date.parse(second.startAt) < Date.parse(first.endAt),
    'TUTOR_CALENDAR_OVERLAP_REQUIRED',
  );
  const database = first.fixture.database;
  const config = loadLocalSupabase();

  async function pendingJobs() {
    return (await database.query(
      `select j.id
       from app_private.outbox_jobs j
       join app_private.domain_events e on e.id = j.event_id
       where j.purpose = 'calendar.sync' and j.state = 'pending' and e.aggregate_id = any($1::uuid[])
       order by j.created_at, j.id`,
      [occurrenceIds],
    )).rows as { id: string }[];
  }

  const directory = resolve('.local/fake-calendar', randomUUID());
  async function drainCalendarJobs() {
    const worker = new Pool({ connectionString: config.worker_database_url });
    const handler = calendarHandler(worker, () => createFakeCalendarAdapter(directory));
    try {
      for (let guard = 0; guard < 16; guard += 1) {
        const pending = await pendingJobs();
        if (!pending.length) return;
        const job = await claimOwned(database, worker, pending[0].id);
        const outcome = await executeLeasedJob(worker, job, handler);
        assert.equal(outcome, 'completed', `CALENDAR_JOB_${outcome}`);
      }
      assert.equal((await pendingJobs()).length, 0, 'CALENDAR_JOBS_REMAIN');
    } finally {
      await worker.end();
    }
  }

  async function rooms(): Promise<CalendarRoom[]> {
    const rows = (await database.query(
      `select o.id as occurrence_id, o.tutor_id, c.id as connection_id, c.organizer_email, c.owner_tutor_id,
              m.provider_event_id, m.join_url, m.meeting_generation
       from app_private.occurrences o
       left join app_private.calendar_events m on m.occurrence_id = o.id
       left join app_private.provider_connections c on c.id = m.connection_id
       where o.id = any($1::uuid[])
       order by o.id`,
      [occurrenceIds],
    )).rows;
    return rows.map(row => ({
      occurrenceId: row.occurrence_id as string,
      tutorId: row.tutor_id as string,
      connectionId: row.connection_id as string | null,
      organizerEmail: row.organizer_email as string | null,
      ownerTutorId: row.owner_tutor_id as string | null,
      providerEventId: row.provider_event_id as string | null,
      joinUrl: row.join_url as string | null,
      meetingGeneration: row.meeting_generation === null || row.meeting_generation === undefined
        ? null
        : Number(row.meeting_generation),
    }));
  }

  async function retiredRooms(): Promise<RetiredRoom[]> {
    const rows = (await database.query(
      `select occurrence_id, connection_id, provider_event_id, status
       from app_private.calendar_retired_rooms
       where occurrence_id = any($1::uuid[])
       order by occurrence_id, meeting_generation`,
      [occurrenceIds],
    )).rows;
    return rows.map(row => ({
      occurrenceId: row.occurrence_id as string,
      connectionId: row.connection_id as string,
      providerEventId: row.provider_event_id as string,
      status: row.status as string,
    }));
  }

  async function rescheduleFirstAwayFromOverlap() {
    const seat = first;
    const startAt = new Date(Date.parse(seat.startAt) + 24 * 60 * 60 * 1000).toISOString();
    const endAt = new Date(Date.parse(seat.endAt) + 24 * 60 * 60 * 1000).toISOString();
    const version = (await database.query('select version from app_private.occurrences where id = $1', [seat.occurrenceId])).rows[0].version;
    const proposal = await seat.fixture.rpc('create_operation_proposal', {
      p_kind: 'reschedule',
      p_target_id: seat.occurrenceId,
      p_requested_terms: {
        target_type: 'occurrence',
        start_at: startAt,
        end_at: endAt,
        time_zone: 'Africa/Cairo',
        expires_at: new Date(Date.now() + 600000).toISOString(),
      },
      p_reason: 'Stagger the first synthetic session after the overlap proof',
      p_expected_version: version,
      p_idempotency_key: randomUUID(),
    });
    for (const client of [seat.fixture.learner, seat.fixture.tutor]) {
      const terms = await getOperationProposal(client, proposal.proposal_id as string, {
        view: client === seat.fixture.tutor ? 'tutor' : 'customer',
      });
      await seat.fixture.rpc('accept_operation_proposal', {
        p_proposal_id: proposal.proposal_id,
        p_terms_hash: terms.terms_hash,
        p_expected_version: terms.version,
        p_idempotency_key: randomUUID(),
      }, client);
    }
    const review = await getOperationProposal(seat.fixture.admin, proposal.proposal_id as string, { view: 'admin' });
    await seat.fixture.rpc('approve_operation_proposal', {
      p_proposal_id: proposal.proposal_id,
      p_terms_hash: review.terms_hash,
      p_decision: 'approved',
      p_reason: 'Accepted synthetic stagger',
      p_expected_version: review.version,
      p_idempotency_key: randomUUID(),
    });
    await seat.fixture.rpc('reschedule_occurrence', {
      p_occurrence_id: seat.occurrenceId,
      p_start_at: startAt,
      p_end_at: endAt,
      p_time_zone: 'Africa/Cairo',
      p_reason: 'Apply the accepted stagger',
      p_accepted_proposal_id: proposal.proposal_id,
      p_expected_version: version,
      p_idempotency_key: randomUUID(),
    });
    seat.startAt = startAt;
    seat.endAt = endAt;
    return { startAt, endAt };
  }

  async function reassignFirstToSecond() {
    const version = (await database.query('select version from app_private.occurrences where id = $1', [first.occurrenceId])).rows[0].version;
    const proposed = await first.fixture.rpc('propose_tutor_reassignment', {
      p_occurrence_id: first.occurrenceId,
      p_new_tutor_id: second.tutorId,
      p_new_fee_minor: 25000,
      p_old_tutor_compensation_minor: 10000,
      p_expires_at: new Date(Date.now() + 3600000).toISOString(),
      p_reason: 'Synthetic reassignment after the sessions no longer overlap',
      p_expected_version: version,
      p_idempotency_key: randomUUID(),
    });
    const proposalId = proposed.proposal_id as string;
    const acceptors: Array<{ client: SeatFixture['admin']; view: 'customer' | 'tutor'; learnerId?: string }> = [
      { client: first.fixture.learner, view: 'customer', learnerId: first.learnerId },
      { client: first.fixture.tutor, view: 'tutor' },
      { client: second.fixture.tutor, view: 'tutor' },
    ];
    for (const acceptor of acceptors) {
      const terms = await getTutorReassignment(acceptor.client, proposalId, {
        view: acceptor.view,
        ...(acceptor.learnerId ? { learner_id: acceptor.learnerId } : {}),
      });
      await first.fixture.rpc('accept_tutor_reassignment', {
        p_proposal_id: proposalId,
        p_terms_hash: terms.terms_hash,
        p_expected_version: terms.version,
        p_idempotency_key: randomUUID(),
      }, acceptor.client);
    }
    const review = await getTutorReassignment(first.fixture.admin, proposalId, { view: 'admin' });
    const approved = await first.fixture.rpc('approve_tutor_reassignment', {
      p_proposal_id: proposalId,
      p_terms_hash: review.terms_hash,
      p_expected_version: review.version,
      p_idempotency_key: randomUUID(),
    });
    await first.fixture.rpc('commit_tutor_reassignment', {
      p_proposal_id: proposalId,
      p_expected_version: approved.version,
      p_idempotency_key: randomUUID(),
    });
  }

  async function close() {
    for (const seat of seats) {
      try {
        const row = (await seat.fixture.database.query(
          'select id, state, version from app_private.provider_connections where owner_tutor_id = $1',
          [seat.tutorId],
        )).rows[0];
        if (row && row.state !== 'revoked') {
          await seat.fixture.rpc('mutate_tutor_calendar', {
            p_action: 'disconnect',
            p_connection_id: row.id,
            p_expected_version: row.version,
            p_idempotency_key: randomUUID(),
          }, seat.fixture.tutor);
        }
      } catch {
        // Teardown must not hide the scenario result.
      }
    }
    await Promise.all(seats.map(seat => seat.fixture.close()));
  }

  return {
    tutors: seats.map(published),
    admin: config.actors.admin_a,
    database,
    drainCalendarJobs,
    rooms,
    retiredRooms,
    rescheduleFirstAwayFromOverlap,
    reassignFirstToSecond,
    close,
  };
}

async function confirmedSeat(): Promise<Seat> {
  const fixture = await paymentFixture({ isolatedLearners: true, charge: 'enrollment' });
  try {
    const row = (await fixture.database.query(
      `select o.id, o.version, o.pricing_version_id
       from app_private.occurrences o
       join app_private.enrollments e on e.occurrence_id = o.id
       where e.id = $1`,
      [fixture.enrollmentId],
    )).rows[0];
    assert.ok(row, 'TUTOR_CALENDAR_OCCURRENCE_MISSING');
    await fixture.rpc('approve_tutor_fee', {
      p_occurrence_id: row.id,
      p_tutor_id: fixture.tutorId,
      p_fee_minor: 25000,
      p_currency: 'EGP',
      p_duration_minutes: 60,
      p_compensation_policy_version_id: row.pricing_version_id,
      p_target_tier: null,
      p_purpose: 'initial',
      p_reason: 'Synthetic tutor-owned calendar agreement',
      p_expected_version: row.version,
      p_idempotency_key: randomUUID(),
    });
    const receiving = await fixture.receiving();
    await settleEnrollment(fixture, fixture.enrollmentId!, 0, 50000, receiving);
    const current = (await fixture.database.query(
      'select state, version, start_at, end_at from app_private.occurrences where id = $1',
      [row.id],
    )).rows[0];
    if (current.state !== 'confirmed') {
      await fixture.rpc('confirm_occurrence', {
        p_occurrence_id: row.id,
        p_expected_version: current.version,
        p_idempotency_key: randomUUID(),
      });
    }
    const confirmed = (await fixture.database.query(
      'select state, version, start_at, end_at from app_private.occurrences where id = $1',
      [row.id],
    )).rows[0];
    assert.equal(confirmed.state, 'confirmed', 'TUTOR_CALENDAR_BOOKING_NOT_CONFIRMED');
    const learner = fixture.learnerActors[0];
    assert.ok(learner?.email && learner.password, 'TUTOR_CALENDAR_LEARNER_MISSING');
    return {
      fixture,
      actor: fixture.actor,
      tutorId: fixture.tutorId,
      learner,
      learnerId: fixture.learners[0],
      occurrenceId: row.id as string,
      enrollmentId: fixture.enrollmentId!,
      startAt: new Date(confirmed.start_at).toISOString(),
      endAt: new Date(confirmed.end_at).toISOString(),
    };
  } catch (error) {
    await fixture.close();
    throw error;
  }
}

function published(seat: Seat): CalendarSeat {
  return {
    actor: seat.actor,
    tutorId: seat.tutorId,
    learner: seat.learner,
    learnerId: seat.learnerId,
    occurrenceId: seat.occurrenceId,
    enrollmentId: seat.enrollmentId,
    startAt: seat.startAt,
    endAt: seat.endAt,
  };
}

async function claimOwned(database: Client, worker: Pool, jobId: string) {
  await database.query('begin');
  try {
    await database.query(
      "select id from app_private.outbox_jobs where purpose = 'calendar.sync' and id <> $1 for update",
      [jobId],
    );
    const jobs = await claimJobs(worker, 'calendar.sync', 1, 120);
    assert.deepEqual(jobs.map(job => job.id), [jobId], 'CALENDAR_JOB_NOT_OWNED');
    return jobs[0];
  } finally {
    await database.query('rollback');
  }
}
