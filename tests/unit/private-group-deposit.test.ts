import { describe, expect, test } from 'vitest';
import { amountToConfirm, depositReceived } from '../../src/modules/private-groups/deposit';

// The server reports nothing left to pay both before a price is accepted and after it is paid.
const funding = { integration_state: 'ready' as const, charge_id: '00000000-0000-4000-8000-000000000001', additional_required_minor: 0, reconciliation_state: 'clear' as const };

describe('deposit received', () => {
  test('is true once a charge exists and nothing more is required', () => {
    expect(depositReceived(funding)).toBe(true);
  });
  test('is false before the price is accepted, when no charge exists yet', () => {
    expect(depositReceived({ ...funding, charge_id: null })).toBe(false);
  });
  test('is false while money is still owed or under review', () => {
    expect(depositReceived({ ...funding, additional_required_minor: 27500 })).toBe(false);
    expect(depositReceived({ ...funding, reconciliation_state: 'requires_review' as const })).toBe(false);
  });
  test('is false while payments are not connected', () => {
    expect(depositReceived({ integration_state: 'awaiting_T06_integration' as const })).toBe(false);
  });
});

describe('amount shown to confirm a seat', () => {
  test('is the quoted deposit before the price is accepted', () => {
    expect(amountToConfirm({ ...funding, charge_id: null, required_for_confirmation_minor: 0 }, 27500)).toBe(27500);
  });
  test('is what funding still requires once a charge exists, even for a new quote', () => {
    expect(amountToConfirm({ ...funding, required_for_confirmation_minor: 0 }, 27500)).toBe(0);
    expect(amountToConfirm({ ...funding, required_for_confirmation_minor: 1200 }, 27500)).toBe(1200);
  });
  test('is what funding requires when the booking carries no quoted deposit', () => {
    expect(amountToConfirm({ ...funding, charge_id: null, required_for_confirmation_minor: 0 }, undefined)).toBe(0);
  });
});
