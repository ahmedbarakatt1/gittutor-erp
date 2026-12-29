import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { OfferTerms } from '../../src/components/catalog/offer-terms';
import type { PublicPolicySummary } from '../../src/modules/catalog/queries';

const terms = {
  offer_format: 'group', deposit_basis_points: 5000, hold_minutes: 30, confirmation_deadline_minutes_before_start: 1440,
  group_minimum_size: 2, formation_failure_action: 'offer_revised_quote_or_cancel', amendment_acceptance_minutes: 60,
  latest_amendment_minutes_before_start: 60, post_confirmation_dropout_price_guarantee: true, customer_cancellation_windows: [],
  allowed_refund_remedies: [], package_enabled: false,
} as unknown as PublicPolicySummary;

const render = (privateGroup: boolean, language: 'en' | 'ar' = 'en') =>
  renderToStaticMarkup(createElement(OfferTerms, { terms, policyId: 'policy', language, privateGroup }));

describe('booking terms of a private group of friends', () => {
  test('state the rules that apply to the friends instead of the public group rules', () => {
    const page = render(true);
    expect(page).not.toContain('A reservation hold lasts 30 minutes.');
    expect(page).not.toContain('at least 1440 minutes before the start');
    expect(page).not.toContain('or the group will be cancelled');
    expect(page).toContain('Your place is kept until the session starts, even after the deposit date');
    expect(page).toContain('A place still unpaid when the session starts is released.');
    // What still applies to them stays: the deposit share and how a smaller group is agreed.
    expect(page).toContain('50% of the tuition is required for confirmation');
    expect(page).toContain('The acceptance window is 60 minutes');
  });

  test('are stated in Arabic too', () => {
    const page = render(true, 'ar');
    expect(page).toContain('مكانك محفوظ لحد بداية الحصة');
    expect(page).not.toContain('المقعد بيفضل محجوز مؤقتًا');
  });

  test('leave a public group with its published hold and formation rules', () => {
    const page = render(false);
    expect(page).toContain('A reservation hold lasts 30 minutes.');
    expect(page).toContain('or the group will be cancelled');
    expect(page).not.toContain('Your place is kept until the session starts');
  });
});
