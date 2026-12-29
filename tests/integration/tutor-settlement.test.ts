import { randomUUID } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { completionFixture } from '../helpers/completion';
import { approvePayrollEarning } from '../helpers/payroll';

vi.mock('server-only', () => ({}));

// The tutor rate for new bookings is the approved compensation version; a booked session keeps its agreement.
const raisedRate = { currency: 'EGP', group_fee_bands: null, private_fee_rule: { currency: 'EGP', fee_min_minor: 40000, fee_max_minor: 40000, exact_occurrence_approval_required: true } };
const sameCustomerPrice = { currency: 'EGP', pricing_unit: 'per_occurrence', duration_minutes: 60, group_tiers: null, private_seat_price_minor: 50000 };

test('GT-605 a later change to the tutor rate leaves the fee agreed for a booked session unchanged', async () => {
  const f = await completionFixture({ isolatedLearners: true });
  try {
    const agreements = async () => (await f.database.query('select * from finance_private.tutor_fee_agreements where occurrence_id=$1 order by id', [f.occurrenceId])).rows;
    const booked = await agreements();
    expect(booked.map(row => Number(row.fee_minor))).toEqual([25000]);

    const draft = await f.rpc('create_pricing_draft', { p_scope: 'private', p_customer_pricing: sameCustomerPrice, p_compensation: raisedRate, p_idempotency_key: randomUUID() });
    await f.rpc('approve_pricing_version', { p_pricing_version_id: draft.pricing_version_id, p_effective_at: new Date(Date.now() - 1000).toISOString(), p_approval_note: 'Synthetic raised rate for new bookings', p_expected_version: 1, p_idempotency_key: randomUUID() });
    const version = (await f.database.query('select version from app_private.occurrences where id=$1', [f.occurrenceId])).rows[0].version as number;
    const repriced = await f.admin.rpc('approve_tutor_fee', { p_occurrence_id: f.occurrenceId, p_tutor_id: f.tutorId, p_fee_minor: 40000, p_currency: 'EGP', p_duration_minutes: 60, p_compensation_policy_version_id: draft.pricing_version_id, p_target_tier: null, p_purpose: 'initial', p_reason: 'The new rate must not reach the booked session', p_expected_version: version, p_idempotency_key: randomUUID() });
    expect(repriced.error).not.toBeNull();

    const earningId = await approvePayrollEarning(f);
    expect(Number((await f.database.query('select amount_minor from finance_private.tutor_earnings where id=$1', [earningId])).rows[0].amount_minor)).toBe(25000);
    expect(await agreements()).toEqual(booked);
  } finally { await f.close(); }
}, 90000);
