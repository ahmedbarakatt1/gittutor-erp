import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { getPackageProposal } from '../../src/modules/packages/queries';
import { expectSignedInAccount } from '../helpers/browser-auth';
import { packageFixture } from '../helpers/packages';

const named = 'named_entitlement_covers_eligible_occurrence';
const monetary = 'allocated_value_with_explicit_top_up';

test('GT-1318 booking and payment instructions agree on both discounted credits and the 50 percent deposit boundary', async ({ page }) => {
  test.setTimeout(180000);
  for (const mode of [named, monetary] as const) {
    const f = await packageFixture({ coverageRule: mode, isolatedLearners: true });
    try {
      const learner = f.learnerActors[0];
      await page.context().clearCookies();
      await page.goto('/login');
      await page.getByLabel('Email address', { exact: true }).fill(learner.email);
      await page.getByLabel('Password', { exact: true }).fill(learner.password);
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await expectSignedInAccount(page, learner.id);
      const policy = await f.grantPolicy(50000);
      for (const [value, balance, gap] of (mode === named
        ? [[50000, 'EGP 0.00', 'EGP 0.00'], [25000, 'EGP 0.00', 'EGP 0.00']]
        : [[50000, 'EGP 75.00', 'EGP 0.00'], [25000, 'EGP 325.00', 'EGP 37.50']]) as [number, string, string][]) {
        const purchase = await f.purchase();
        await f.grant(String(purchase.resource_id), policy, value, 1000);
        const seat = await f.hold();
        let proposal = null;
        if (mode === monetary) {
          const created = await f.rpc('create_operation_proposal', { p_kind: 'package_coverage', p_target_id: seat.enrollmentId,
            p_requested_terms: { target_type: 'enrollment', package_purchase_id: purchase.resource_id, expected_package_version: 2,
              credit_quanta: 1000, remaining_service_price_minor: null, expires_at: new Date(Date.now() + 600000).toISOString() },
            p_reason: 'Explicit top-up for synthetic booking', p_expected_version: 1, p_idempotency_key: randomUUID() }, f.learner);
          proposal = String(created.proposal_id);
          const terms = await getPackageProposal(f.learner, proposal);
          await f.rpc('accept_operation_proposal', { p_proposal_id: proposal, p_terms_hash: terms.terms_hash,
            p_expected_version: terms.version, p_idempotency_key: randomUUID() }, f.learner);
        }
        await f.rpc('reserve_package_credit', { p_package_id: purchase.resource_id, p_enrollment_id: seat.enrollmentId,
          p_credit_quanta: 1000, p_coverage_proposal_id: proposal, p_expected_version: 2, p_idempotency_key: randomUUID() }, f.learner);
        await page.goto(`/learn/bookings/${seat.enrollmentId}`);
        const funding = page.getByRole('region', { name: 'Payment & confirmation', exact: true });
        await expect(funding.locator('span').filter({ hasText: 'Remaining balance' }).locator('strong')).toHaveText(balance);
        await funding.getByText('View payment breakdown', { exact: true }).click();
        const fact = (label: string) => page.locator('dt').filter({ hasText: new RegExp(`^${label}$`) }).locator('+ dd');
        await expect(funding.locator('dt').filter({ hasText: 'Still needed for confirmation' }).locator('+ dd')).toHaveText(gap);
        const charge = (await f.database.query('select id from finance_private.charges where enrollment_id=$1', [seat.enrollmentId])).rows[0].id;
        const link = funding.getByRole('link', { name: 'View payment instructions', exact: true });
        await expect(link).toHaveAttribute('href', `/learn/payments/charges/${charge}`);
        await link.click();
        await expect(page).toHaveURL(`/learn/payments/charges/${charge}`);
        await expect(fact('Remaining balance')).toHaveText(balance);
        await expect(fact('Still needed for confirmation')).toHaveText(gap);
        await expect(fact('Current tuition')).toHaveText(mode === named ? 'EGP 0.00' : 'EGP 575.00');
        await expect(fact('Package value applied')).toHaveText(mode === named ? 'EGP 0.00' : value === 50000 ? 'EGP 500.00' : 'EGP 250.00');
      }
    } finally { await f.close(); }
  }
});
