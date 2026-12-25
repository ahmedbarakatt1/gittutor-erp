import { expect, test } from 'vitest';
import { calculateFundingAmounts } from '../../src/modules/booking/funding';
import { policyFixture } from './policy-vectors';

test('GT-1210 a 57500 cash seat crosses the selected half-deposit threshold at exactly 28750', () => {
  const half = policyFixture('group');
  expect(half).toMatchObject({ deposit_basis_points: 5000, deposit_rounding: 'ceiling_minor_unit' });
  const cash = (allocatedCashMinor: number, policy = half) => calculateFundingAmounts({
    netChargeMinor: 57500, allocatedCashMinor, appliedPackageValueMinor: 0,
    depositBasisPoints: Number(policy.deposit_basis_points), depositRounding: policy.deposit_rounding as 'ceiling_minor_unit',
  });
  expect(cash(28749)).toEqual({ requiredMinor: 28750, appliedMinor: 28749, additionalRequiredMinor: 1, balanceMinor: 28751, financiallyEligible: false });
  expect(cash(28750)).toEqual({ requiredMinor: 28750, appliedMinor: 28750, additionalRequiredMinor: 0, balanceMinor: 28750, financiallyEligible: true });
  expect(cash(28750, { ...half, deposit_basis_points: 10000 })).toMatchObject({ requiredMinor: 57500, additionalRequiredMinor: 28750, financiallyEligible: false });
});
