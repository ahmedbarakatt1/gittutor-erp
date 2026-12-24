import { randomUUID } from 'node:crypto';
import { paymentFixture } from './payments';
import { settleEnrollment } from './financial-booking';
import { catalogFixtureIds } from '../../tools/catalog-seed';

export const GROUP3_PRICE = 55000;
export const GROUP3_DEPOSIT = 27500;

export async function privateGroupFixture() {
  const f = await paymentFixture({ isolatedLearners: true });
  let receiving: Awaited<ReturnType<typeof f.receiving>> | undefined;

  async function request(format = 'group3', studentIndex = 0) {
    const created = await f.rpc('create_tutoring_request', {
      p_learner_id: f.learners[studentIndex], p_topic: 'Limits', p_course: 'Calculus I',
      p_description: 'Three friends studying together', p_preferred_times: 'Evenings', p_format: format,
      p_idempotency_key: randomUUID(),
    }, f.students[studentIndex]);
    // Submitting needs a scanned upload, which has its own tests. Move the draft forward directly.
    await f.database.query("update app_private.tutoring_requests set state='submitted', version=version+1 where id=$1", [created.resource_id]);
    return created.resource_id as string;
  }

  function groupArgs(requestId: string, overrides: Record<string, unknown> = {}) {
    const times = f.interval();
    return {
      p_request_id: requestId, p_offer_id: catalogFixtureIds.group3_offer, p_tutor_id: f.tutorId,
      p_start_at: times.start_at, p_end_at: times.end_at, p_learner_ids: f.learners.slice(0, 3),
      p_payment_due_at: new Date(Date.parse(times.start_at) - 7_200_000).toISOString(),
      p_idempotency_key: randomUUID(), ...overrides,
    };
  }

  async function create(requestId: string, overrides: Record<string, unknown> = {}) {
    const data = await f.rpc('create_private_group', groupArgs(requestId, overrides), f.reviewer);
    return data as { resource_id: string; occurrence_id: string; enrollment_ids: string[] };
  }

  /** Seats in the same order as f.learners. */
  async function seats(occurrenceId: string) {
    const rows = await f.database.query(
      `select e.id, e.learner_id, e.state, e.hold_kind, e.version, e.hold_expires_at, e.current_quote_id,
              q.expires_at as quote_expires_at, q.customer_price_minor
         from app_private.enrollments e join app_private.quotes q on q.id = e.current_quote_id
        where e.occurrence_id = $1 order by array_position($2::uuid[], e.learner_id), e.created_at`,
      [occurrenceId, f.learners]);
    return rows.rows;
  }

  async function occurrence(occurrenceId: string) {
    return (await f.database.query('select * from app_private.occurrences where id=$1', [occurrenceId])).rows[0];
  }

  async function accept(enrollmentId: string, index: number) {
    const quoteId = (await f.database.query('select current_quote_id from app_private.enrollments where id=$1', [enrollmentId])).rows[0].current_quote_id;
    const quote = await f.rpc('get_quote', { p_quote_id: quoteId }, f.students[index]);
    await f.rpc('accept_quote', { p_quote_id: quoteId, p_quote_hash: quote.quote_hash, p_expected_version: quote.version, p_idempotency_key: randomUUID() }, f.students[index]);
  }

  async function pay(enrollmentId: string, index: number, amount = GROUP3_DEPOSIT) {
    receiving ??= await f.receiving();
    return settleEnrollment(f, enrollmentId, index, amount, receiving);
  }

  async function account() { return (receiving ??= await f.receiving()); }

  async function approveFee(occurrenceId: string, tier = 3, purpose: 'initial' | 'amendment' = 'initial') {
    const current = await occurrence(occurrenceId);
    const fee = { 2: 45000, 3: 62500, 4: 72500 }[tier as 2 | 3 | 4];
    return f.rpc('approve_tutor_fee', {
      p_occurrence_id: occurrenceId, p_tutor_id: f.tutorId, p_fee_minor: fee, p_currency: 'EGP', p_duration_minutes: 60,
      p_compensation_policy_version_id: catalogFixtureIds.group_pricing, p_target_tier: tier, p_purpose: purpose,
      p_reason: 'Exact private group agreement', p_expected_version: current.version, p_idempotency_key: randomUUID(),
    });
  }

  return { ...f, request, groupArgs, create, seats, occurrence, accept, pay, account, approveFee };
}
