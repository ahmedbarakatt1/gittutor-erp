import { randomUUID } from 'node:crypto';
import { paymentFixture } from './payments';
import { settleEnrollment } from './financial-booking';

/** Confirmed local timetable: verified quote, source payment and exact fee. No calendar connection, organizer, OAuth or sync job. */
export async function calendarFixture(options: { isolatedLearners?: boolean } = {}) {
  const f = await paymentFixture({ charge: 'enrollment', ...options });
  try {
    const row = (await f.database.query('select o.* from app_private.occurrences o join app_private.enrollments e on e.occurrence_id=o.id where e.id=$1', [f.enrollmentId])).rows[0];
    await f.rpc('approve_tutor_fee', { p_occurrence_id: row.id, p_tutor_id: f.tutorId, p_fee_minor: 25000, p_currency: 'EGP', p_duration_minutes: 60, p_compensation_policy_version_id: row.pricing_version_id, p_target_tier: null, p_purpose: 'initial', p_reason: 'Synthetic calendar exact agreement', p_expected_version: row.version, p_idempotency_key: randomUUID() });
    const receiving = await f.receiving();
    await settleEnrollment(f, f.enrollmentId!, 0, 50000, receiving);
    const current = (await f.database.query('select state,version from app_private.occurrences where id=$1', [row.id])).rows[0];
    if (current.state !== 'confirmed') await f.rpc('confirm_occurrence', { p_occurrence_id: row.id, p_expected_version: current.version, p_idempotency_key: randomUUID() });
    if ((await f.database.query('select state from app_private.occurrences where id=$1', [row.id])).rows[0].state !== 'confirmed') throw new Error('OCCURRENCE_NOT_CONFIRMED');
    return { ...f, occurrenceId: row.id as string };
  } catch (error) {
    await f.close();
    throw error;
  }
}
