import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { expect, test, vi } from 'vitest';
import { POST } from '../../src/app/api/v1/[...path]/route';
import { getEnrollment } from '../../src/modules/booking/queries';
import { getMeetingAccess, getOccurrenceMeeting } from '../../src/modules/teaching/meetings';
import { raceBookingCalls } from '../helpers/booking';
import { groupRemovalFixture } from '../helpers/group-removal';
import { paymentFixture } from '../helpers/payments';
import { loadLocalSupabase } from '../helpers/supabase';

vi.mock('server-only', () => ({}));

test('GT-205 money arriving after a hold expires stays recorded even though the seat was sold', async () => {
  const f = await paymentFixture({ charge: 'enrollment', isolatedLearners: true });
  try {
    const enrollmentId = f.enrollmentId!;
    const occurrenceId = (await f.database.query('select occurrence_id from app_private.enrollments where id=$1', [enrollmentId])).rows[0].occurrence_id as string;
    const chargeId = (await f.database.query('select id from finance_private.charges where enrollment_id=$1', [enrollmentId])).rows[0].id as string;
    const receiving = await f.receiving();
    const payer = (await f.students[0].auth.getUser()).data.user!.id;
    const transfer = await f.transfer(receiving.id, 50000, true, false);
    const ownership = await f.evidence({ purpose: 'payer_ownership', parentType: 'transfer', parentId: transfer.id });
    await f.rpc('bind_transfer_payer', { p_transfer_id: transfer.id, p_payer_account_id: payer, p_evidence_file_id: ownership, p_reason: 'Synthetic source payer', p_expected_version: transfer.version, p_idempotency_key: randomUUID() }, f.reviewer);
    const fileId = await f.evidence({ purpose: 'payment_receipt', parentType: 'charge', parentId: chargeId, uploaderId: payer, learnerId: f.learners[0], chargeId });
    const receipt = await f.rpc('submit_receipt', { p_enrollment_id: enrollmentId, p_charge_id: chargeId, p_file_id: fileId, p_receiving_account_version_id: receiving.versionId, p_channel: 'instapay', p_transferred_amount_minor: 50000, p_currency: 'EGP', p_reference: 'Synthetic late payment', p_transferred_at: null, p_idempotency_key: randomUUID() }, f.students[0]);
    const claim = await f.rpc('claim_review_case', { p_case_id: receipt.case_id, p_expected_version: 1, p_idempotency_key: randomUUID() }, f.reviewer);
    const allocation = { p_case_id: receipt.case_id, p_transfer_id: transfer.id, p_evidence_version: 1, p_payment_plan_id: null, p_allocations: [{ charge_id: chargeId, amount_minor: 50000 }], p_expected_version: claim.version, p_idempotency_key: randomUUID() };

    // The hold lapses while the payment is under review, and another family books the seat.
    await f.database.query("update app_private.enrollments set hold_expires_at=now()-interval '1 second' where id=$1", [enrollmentId]);
    const [late, sale] = await raceBookingCalls([
      { client: f.reviewer, name: 'allocate_transfer', args: allocation },
      { client: f.students[1], name: 'reserve_enrollment', args: { p_occurrence_id: occurrenceId, p_learner_id: f.learners[1], p_idempotency_key: randomUUID() } },
    ]);
    expect(sale.error).toBeNull();
    expect(late.error).toMatch(/^(WINDOW_CLOSED|RETRYABLE_CONFLICT)$/);
    expect((await f.reviewer.rpc('allocate_transfer', allocation)).error?.message).toBe('WINDOW_CLOSED');

    expect((await f.database.query('select learner_id, state from app_private.enrollments where occurrence_id=$1 order by state', [occurrenceId])).rows)
      .toEqual([{ learner_id: f.learners[0], state: 'expired' }, { learner_id: f.learners[1], state: 'held' }]);
    expect((await f.database.query('select finance_private.finance_transfer_balance($1) data', [transfer.id])).rows[0].data)
      .toMatchObject({ gross_settled_minor: 50000, net_allocated_minor: 0, available_minor: 50000 });
    expect((await f.database.query('select count(*)::int n from app_private.receipts where id=$1', [receipt.receipt_id])).rows[0].n).toBe(1);
  } finally { await f.close(); }
}, 60000);

test('GT-206 one cancellation releases exactly one seat and the remaining students keep meeting access', async () => {
  const f = await groupRemovalFixture(4, true, { isolatedLearners: true });
  try {
    const link = 'https://meet.example.test/gt-206';
    const room = await getOccurrenceMeeting(f.tutor, f.occurrenceId, { view: 'tutor' });
    await f.rpc('set_instructor_meet_link', { p_occurrence_id: f.occurrenceId, p_meet_url: link, p_expected_version: room.occurrence_version, p_idempotency_key: randomUUID() }, f.tutor);

    const leaving = f.students[3], seatId = f.seats[3];
    const seat = await getEnrollment(leaving, seatId);
    const requested = await f.rpc('create_operation_proposal', { p_kind: 'cancellation_remedy', p_target_id: seatId, p_requested_terms: { target_type: 'enrollment', remedy: 'cash_refund', expires_at: new Date(Date.now() + 600000).toISOString() }, p_reason: 'One member cancels', p_expected_version: seat.version, p_idempotency_key: randomUUID() }, leaving);
    const reviewed = await f.rpc('revise_cancellation_proposal', { p_proposal_id: requested.proposal_id, p_tutor_compensation_minor: 0, p_reason: 'No compensation before the session', p_expected_version: 1, p_idempotency_key: randomUUID() });
    for (const [client, view] of [[leaving, 'customer'], [f.tutor, 'tutor']] as const) {
      const terms = await f.rpc('get_operation_proposal', { p_proposal_id: reviewed.proposal_id, p_view: view }, client);
      await f.rpc('accept_operation_proposal', { p_proposal_id: reviewed.proposal_id, p_terms_hash: terms.terms_hash, p_expected_version: terms.version, p_idempotency_key: randomUUID() }, client);
    }
    const review = await f.rpc('get_operation_proposal', { p_proposal_id: reviewed.proposal_id, p_view: 'admin' });
    await f.rpc('approve_operation_proposal', { p_proposal_id: reviewed.proposal_id, p_terms_hash: review.terms_hash, p_decision: 'approved', p_reason: 'Accepted cancellation', p_expected_version: review.version, p_idempotency_key: randomUUID() });
    await f.rpc('cancel_enrollment', { p_enrollment_id: seatId, p_remedy_proposal_id: reviewed.proposal_id, p_reason: 'Execute the approved cancellation', p_expected_version: seat.version, p_idempotency_key: randomUUID() }, leaving);

    const occurrence = (await f.database.query('select state, capacity from app_private.occurrences where id=$1', [f.occurrenceId])).rows[0];
    expect(occurrence).toEqual({ state: 'confirmed', capacity: 4 });
    const seats = (await f.database.query('select id, state from app_private.enrollments where occurrence_id=$1', [f.occurrenceId])).rows;
    expect(Object.fromEntries(seats.map(row => [row.id, row.state]))).toEqual({ [f.seats[0]]: 'confirmed', [f.seats[1]]: 'confirmed', [f.seats[2]]: 'confirmed', [seatId]: 'cancelled' });
    for (const student of f.students.slice(0, 3)) expect((await getMeetingAccess(student, f.occurrenceId)).join_url).toBe(link);
    await expect(getMeetingAccess(leaving, f.occurrenceId)).rejects.toThrow('STATE_CONFLICT');
  } finally { await f.close(); }
}, 120000);

test('GT-207 reducing capacity below the confirmed seats returns 409 and keeps every enrollment', async () => {
  const f = await groupRemovalFixture(3, true, { isolatedLearners: true });
  const config = loadLocalSupabase(), origin = 'http://localhost:3000';
  try {
    const seats = async () => (await f.database.query('select id, state, version from app_private.enrollments where occurrence_id=$1 order by id', [f.occurrenceId])).rows;
    const occurrence = async () => (await f.database.query('select state, capacity, version from app_private.occurrences where id=$1', [f.occurrenceId])).rows[0];
    const before = { seats: await seats(), occurrence: await occurrence() };
    expect(before.seats.map(row => row.state)).toEqual(['confirmed', 'confirmed', 'confirmed']);
    expect(before.occurrence.capacity).toBe(4);

    vi.stubEnv('APP_ENV', 'test');
    vi.stubEnv('APP_BASE_URL', origin);
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', config.url);
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY', config.publishable_key);
    const session = (await f.admin.auth.getSession()).data.session!;
    const request = new NextRequest(`${origin}/api/v1/occurrences/${f.occurrenceId}/capacity`, {
      method: 'POST', headers: { origin, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
      body: JSON.stringify({ capacity: 2, reason: 'Synthetic smaller room', expected_version: before.occurrence.version }),
    });
    request.cookies.set(`sb-${new URL(config.url).hostname.split('.')[0]}-auth-token`, `base64-${Buffer.from(JSON.stringify(session)).toString('base64url')}`);
    const response = await POST(request, { params: Promise.resolve({ path: ['occurrences', f.occurrenceId, 'capacity'] }) });
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe('CAPACITY_CONFLICT');
    expect({ seats: await seats(), occurrence: await occurrence() }).toEqual(before);
  } finally {
    vi.unstubAllEnvs();
    await f.close();
  }
}, 120000);
