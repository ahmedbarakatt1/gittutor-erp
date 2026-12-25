import { expect, test } from 'vitest';
import { calculateGroupPricing, projectCustomerPricing } from '../../src/modules/catalog/pricing';
import { policyId, pricingFixture, pricingId } from './policy-vectors';

const { customer_pricing: customer, compensation } = pricingFixture('group');

function checkTier(size: number, seat: number, total: number, selections: [number, number][]) {
  expect(projectCustomerPricing(customer, size, policyId, pricingId)).toStrictEqual({
    contract_id: 'git_tutor_customer_pricing', version: pricingId, commercial_policy_version_id: policyId,
    currency: 'EGP', pricing_unit: 'per_occurrence', duration_minutes: 60,
    tier_id: `group_${size}`, group_size: size, seat_price_minor: seat,
  });
  for (const [fee, contribution] of selections) {
    expect(calculateGroupPricing(customer, compensation, size, fee)).toStrictEqual({
      customer_tuition_total_minor: total, approved_tutor_fee_minor: fee, internal_contribution_minor: contribution,
    });
  }
}

test('GT-1201 the pair pays two seats with one occurrence fee', () => {
  checkTier(2, 57500, 115000, [[45000, 70000]]);
});

test('GT-1202 three seats preserve the approved fee and both contribution endpoints', () => {
  checkTier(3, 55000, 165000, [[60000, 105000], [62500, 102500], [65000, 100000]]);
});

test('GT-1203 four seats preserve the approved fee and both contribution endpoints', () => {
  checkTier(4, 50000, 200000, [[70000, 130000], [72500, 127500], [75000, 125000]]);
});

test('GT-1204 unsupported quotes never return a billable amount', () => {
  for (const [size, currency] of [[0, 'EGP'], [1, 'EGP'], [5, 'EGP'], [2, 'UNSUPPORTED']] as const) {
    const input = { ...customer, currency };
    expect(() => projectCustomerPricing(input, size, policyId, pricingId)).toThrow('VALIDATION_ERROR');
    expect(() => calculateGroupPricing(input, compensation, size, 45000)).toThrow('VALIDATION_ERROR');
  }
});
