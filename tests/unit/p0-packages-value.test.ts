import { expect, test } from 'vitest';
import { calculateFundingAmounts } from '../../src/modules/booking/funding';
import { describeCoverage } from '../../src/modules/packages/eligibility';
import { allocateBatch, allocateSequential } from '../../src/modules/packages/value';

function sequential(price: number, steps: readonly number[]) {
  let state = { remaining_credit_quanta: 3000, remaining_value_minor: price };
  const amounts = steps.map(requested_credit_quanta => {
    const next = allocateSequential({ ...state, requested_credit_quanta });
    state = next;
    return next.allocated_value_minor;
  });
  return { amounts, remaining_credit_quanta: state.remaining_credit_quanta, remaining_value_minor: state.remaining_value_minor };
}

test('GT-1315 sequential equal, sequential uneven and stable batch largest remainder conserve 100001 and 100000 exactly', () => {
  const equal = sequential(100001, [1000, 1000, 1000]);
  expect(equal.amounts).toEqual([33333, 33334, 33334]);
  expect(equal.amounts.reduce((sum, amount) => sum + amount, 0)).toBe(100001);
  expect(equal).toMatchObject({ remaining_credit_quanta: 0, remaining_value_minor: 0 });

  const uneven = sequential(100000, [1000, 500, 1500]);
  expect(uneven.amounts).toEqual([33333, 16666, 50001]);
  expect(uneven.amounts.reduce((sum, amount) => sum + amount, 0)).toBe(100000);
  expect(uneven).toMatchObject({ remaining_credit_quanta: 0, remaining_value_minor: 0 });

  const batch = allocateBatch({
    total_value_minor: 100001,
    allocations: [
      { allocation_id: 'credit_lot_c', credit_quanta: 1000 },
      { allocation_id: 'credit_lot_a', credit_quanta: 1000 },
      { allocation_id: 'credit_lot_b', credit_quanta: 1000 },
    ],
  });
  expect(batch).toEqual([
    { allocation_id: 'credit_lot_a', value_minor: 33334 },
    { allocation_id: 'credit_lot_b', value_minor: 33334 },
    { allocation_id: 'credit_lot_c', value_minor: 33333 },
  ]);
  expect(batch.reduce((sum, row) => sum + row.value_minor, 0)).toBe(100001);
});

const halfDeposit = { depositBasisPoints: 5000, depositRounding: 'ceiling_minor_unit' as const };

test('GT-1318 named coverage ignores the 57500 reference price and value coverage leaves 7500 or the 3750 deposit gap', () => {
  for (const carrying_value_minor of [50000, 25000]) {
    expect(describeCoverage({
      coverage_rule: 'named_entitlement_covers_eligible_occurrence', required_credit_quanta: 1000, reserved_credit_quanta: 1000,
      carrying_value_minor, accepted_customer_price_minor: 57500, remaining_service_terms: null,
    })).toEqual({ service_satisfied: true, top_up_minor: 0, requires_review: false });
  }
  expect(describeCoverage({
    coverage_rule: 'allocated_value_with_explicit_top_up', required_credit_quanta: 1000, reserved_credit_quanta: 1000,
    carrying_value_minor: 50000, accepted_customer_price_minor: 57500, remaining_service_terms: null,
  }).top_up_minor).toBe(7500);
  expect(describeCoverage({
    coverage_rule: 'allocated_value_with_explicit_top_up', required_credit_quanta: 1000, reserved_credit_quanta: 1000,
    carrying_value_minor: 25000, accepted_customer_price_minor: 57500, remaining_service_terms: null,
  }).top_up_minor).toBe(32500);
  expect(calculateFundingAmounts({ netChargeMinor: 0, allocatedCashMinor: 0, appliedPackageValueMinor: 0, ...halfDeposit }))
    .toEqual({ requiredMinor: 0, appliedMinor: 0, balanceMinor: 0, additionalRequiredMinor: 0, financiallyEligible: true });
  expect(calculateFundingAmounts({ netChargeMinor: 57500, allocatedCashMinor: 0, appliedPackageValueMinor: 50000, ...halfDeposit }))
    .toMatchObject({ requiredMinor: 28750, balanceMinor: 7500, additionalRequiredMinor: 0, financiallyEligible: true });
  expect(calculateFundingAmounts({ netChargeMinor: 57500, allocatedCashMinor: 0, appliedPackageValueMinor: 25000, ...halfDeposit }))
    .toMatchObject({ requiredMinor: 28750, balanceMinor: 32500, additionalRequiredMinor: 3750, financiallyEligible: false });
  expect(calculateFundingAmounts({ netChargeMinor: 57500, allocatedCashMinor: 3750, appliedPackageValueMinor: 25000, ...halfDeposit }))
    .toMatchObject({ appliedMinor: 28750, balanceMinor: 28750, additionalRequiredMinor: 0, financiallyEligible: true });
});
