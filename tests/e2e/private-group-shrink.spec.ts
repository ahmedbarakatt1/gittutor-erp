import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { catalogFixtureIds } from '../../tools/catalog-seed';
import { expectSignedInAccount } from '../helpers/browser-auth';
import { prepareAmendmentReceipt, reserveFutureAmendment } from '../helpers/financial-booking';
import { GROUP3_DEPOSIT, GROUP3_PRICE, privateGroupFixture } from '../helpers/private-groups';
import { loadLocalSupabase } from '../helpers/supabase';
import { policyFixture } from '../unit/policy-vectors';

const baseURL = 'http://127.0.0.1:3000';
// Two friends pay 575 each once the third leaves, so the 50% deposit rises from 275 to 287.50.
const PRICE_FOR_TWO = 57500;
const DIFFERENCE = PRICE_FOR_TWO / 2 - GROUP3_DEPOSIT;

async function signIn(page: Page, actor: { id: string; email: string; password: string }) {
  page.setDefaultTimeout(15_000);
  await page.goto('/login');
  await page.getByLabel('Email address', { exact: true }).fill(actor.email);
  await page.getByLabel('Password', { exact: true }).fill(actor.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expectSignedInAccount(page, actor.id);
}

/** Press the button a form is named after and return what the server answered. */
async function submit(page: Page, form: Locator, path: string) {
  const response = page.waitForResponse(result => new URL(result.url()).pathname === `/api/v1/${path}` && result.request().method() === 'POST');
  await form.getByRole('button', { name: await form.getAttribute('aria-label') || '', exact: true }).click();
  const result = await response, body = await result.json();
  expect(result.ok(), `${path} answered ${result.status()} ${body.code || ''}`).toBe(true);
  return body.data;
}

const cairoInput = (at: number) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(at)).replace(' ', 'T');

async function shot(page: Page, name: string) {
  await mkdir('.local/screenshots', { recursive: true });
  await page.screenshot({ path: `.local/screenshots/private-group-shrink-${name}-${test.info().project.name}.png`, fullPage: true });
}

test('a friend who did not pay is released and the other two accept, pay the difference and are confirmed', async ({ browser }, info) => {
  test.setTimeout(240_000);
  const f = await privateGroupFixture();
  const account = await f.account();
  const { occurrence_id: occurrenceId } = await f.create(await f.request());
  const seats = await f.seats(occurrenceId);
  for (const [index, seat] of seats.entries()) await f.accept(seat.id, index);
  await f.approveFee(occurrenceId);
  await f.pay(seats[0].id, 0);
  await f.pay(seats[1].id, 1);
  // The change form lists the newest policies first. Publish a current group-of-two policy, so the
  // test does not depend on finding the seed one among every version earlier tests have published.
  const seed = (await f.database.query('select content from app_private.policy_versions where id=$1', [catalogFixtureIds.group2_policy])).rows[0].content;
  const policy = await f.rpc('create_policy_draft', { p_kind: 'booking', p_scope: 'group', p_content: { ...policyFixture('group'), ...seed }, p_idempotency_key: randomUUID() });
  await f.rpc('approve_policy_version', { p_policy_version_id: policy.resource_id, p_effective_at: new Date().toISOString(), p_approval_note: 'Synthetic current group-of-two policy', p_expected_version: 1, p_idempotency_key: randomUUID() });
  const contexts = await Promise.all(Array.from({ length: 5 }, () => browser.newContext({ baseURL, viewport: info.project.use.viewport })));
  const errors: string[] = [];
  try {
    const [admin, reviewer, first, second, tutor] = await Promise.all(contexts.map(context => context.newPage()));
    for (const page of [admin, reviewer, first, second, tutor]) page.on('pageerror', error => errors.push(error.message));
    const staff = loadLocalSupabase().actors;
    await signIn(admin, staff.admin_a);
    await signIn(reviewer, staff.cs_a);
    await signIn(first, f.learnerActors[0]);
    await signIn(second, f.learnerActors[1]);
    await signIn(tutor, f.actor);

    // Staff follow-up: the friend who has not paid is released by hand.
    await admin.goto('/admin/private-groups');
    const sessionLink = `a[href="/admin/schedule?occurrence=${occurrenceId}"]`;
    const card = admin.locator('article').filter({ has: admin.locator(sessionLink) });
    const unpaid = card.locator('li').filter({ hasText: 'Deposit not paid' });
    await expect(unpaid).toHaveCount(1);
    await unpaid.locator('summary').click();
    const release = unpaid.getByRole('form', { name: 'Release the place', exact: true });
    await release.locator('[name="reason"]').fill('Did not pay the deposit');
    await shot(admin, '1-follow-up');
    await submit(admin, release, `enrollments/${seats[2].id}/cancel`);
    await expect(card.getByText('A place is free.', { exact: false })).toBeVisible();
    await shot(admin, '2-released');

    // The session screen: the fee for two, then the smaller group.
    await card.locator(sessionLink).click();
    const fee = admin.getByRole('form', { name: 'Approve exact tutor fee', exact: true });
    await fee.locator('[name="purpose"]').selectOption('amendment');
    await fee.locator('[name="target_tier"]').selectOption('2');
    await fee.locator('[name="pricing_id"]').selectOption(catalogFixtureIds.group_pricing);
    await fee.locator('[name="fee_minor"]').fill('450');
    await fee.locator('[name="reason"]').fill('Two friends continue');
    await submit(admin, fee, `occurrences/${occurrenceId}/fee-agreements`);
    await admin.getByText('Propose a group change', { exact: true }).click();
    const change = admin.getByRole('form', { name: 'Create group-change proposal', exact: true });
    await change.locator('[name="target_tier"]').selectOption('2');
    await change.locator('[name="replacement_policy"]').selectOption(String(policy.resource_id));
    await change.locator('[name="fee_agreement"]').selectOption({ index: 1 });
    await change.getByLabel('Responses expire at', { exact: true }).fill(cairoInput(Date.now() + 3_600_000));
    await change.locator('[name="reason"]').fill('Two friends continue');
    await shot(admin, '3-change-form');
    const amendmentId = String((await submit(admin, change, `occurrences/${occurrenceId}/amendments`)).amendment_id);

    // Each friend sees their own new price and answers for themselves.
    const proposalOf = async (page: Page, index: number) => {
      await page.goto(`/learn/bookings/${seats[index].id}`);
      const proposal = page.locator(`[data-proposal-id="${amendmentId}"]`);
      await proposal.locator('summary').first().click();
      return proposal;
    };
    // The terms are the friends' own rules, in the language the page is in.
    await second.goto(`/learn/bookings/${seats[1].id}`);
    await second.getByRole('button', { name: 'العربية', exact: true }).click();
    await expect(second.locator('html')).toHaveAttribute('lang', 'ar');
    await expect(await proposalOf(second, 1)).toContainText('مكانك محفوظ لحد بداية الحصة');
    await shot(second, '4-friend-2-arabic');
    await second.getByRole('button', { name: 'English', exact: true }).click();
    await expect(second.locator('html')).toHaveAttribute('lang', 'en');
    for (const [index, page] of [first, second].entries()) {
      const proposal = await proposalOf(page, index);
      await expect(proposal).toContainText('Your place is kept until the session starts');
      await expect(page.locator('body')).not.toContainText('A reservation hold lasts');
      const consent = proposal.getByRole('form', { name: 'Accept these proposed terms', exact: true });
      await consent.getByRole('checkbox').check();
      await shot(page, `4-friend-${index + 1}-accepts`);
      await submit(page, consent, `amendments/${amendmentId}/accept`);
    }

    await tutor.goto(`/tutor/schedule?occurrence=${occurrenceId}`);
    await tutor.getByText('Review proposed terms', { exact: true }).click();
    const terms = tutor.getByRole('form', { name: 'Accept my teaching terms', exact: true });
    await terms.getByRole('checkbox').check();
    await shot(tutor, '5-tutor-accepts');
    await submit(tutor, terms, `amendments/${amendmentId}/accept`);

    // Nothing is applied while the higher deposit is still short.
    await admin.reload();
    await admin.getByText('Review proposed terms', { exact: true }).click();
    const commit = admin.getByRole('form', { name: 'Apply accepted group change', exact: true });
    const early = admin.waitForResponse(result => new URL(result.url()).pathname === `/api/v1/amendments/${amendmentId}/commit`);
    await commit.getByRole('button', { name: 'Apply accepted group change', exact: true }).click();
    const refused = await early;
    expect(refused.ok()).toBe(false);
    info.annotations.push({ type: 'commit-before-difference', description: `${refused.status()} ${(await refused.json()).code}` });
    await expect(commit.getByRole('alert')).toBeVisible();
    await shot(admin, '6-commit-before-difference');
    expect(await f.session(occurrenceId)).toMatchObject({ target_tier: 3 });

    // The first friend's difference goes through the payment screens.
    const prepared = await prepareAmendmentReceipt(f, seats[0].id, 0, DIFFERENCE, account);
    await first.goto(`/learn/payments/${prepared.receipt.receipt_id}`);
    await first.locator('summary').filter({ hasText: /^Specify how this transfer should be used$/ }).click();
    const planForm = first.getByRole('form', { name: 'Save payment plan', exact: true });
    await planForm.getByLabel(/^Apply these funds to —/).selectOption(amendmentId);
    await planForm.locator(`[name="amount-${prepared.chargeId}"]`).fill('12.50');
    await planForm.getByLabel('I authorize these exact amounts for the selected charges.', { exact: true }).check();
    await shot(first, '7-friend-pays-difference');
    const plan = await submit(first, planForm, `receipts/${prepared.receipt.receipt_id}/payment-plans`);
    await reviewer.goto(`/service/payments/${prepared.receipt.case_id}`);
    const choosePlan = async () => {
      await reviewer.getByLabel('Choose an incoming transfer', { exact: true }).selectOption(prepared.transfer.id);
      await reviewer.getByLabel('Saved customer payment plan', { exact: true }).selectOption(plan.payment_plan_id);
    };
    await choosePlan();
    const link = await submit(reviewer, reviewer.getByRole('form', { name: 'Request source-owner confirmation', exact: true }), `review-cases/${prepared.receipt.case_id}/link-payment-plan`);
    await first.goto(`/learn/payments/plans/${link.plan_link_id}`);
    const agree = first.getByRole('form', { name: 'Accept payment plan', exact: true });
    await agree.getByRole('checkbox').check();
    await submit(first, agree, `transfers/${prepared.transfer.id}/accept-payment-plan`);
    await reviewer.reload();
    await choosePlan();
    const reserve = reviewer.getByRole('form', { name: 'Reserve funds for proposed change', exact: true });
    await expect(reserve.getByRole('button', { name: 'Reserve funds for proposed change', exact: true })).toBeEnabled();
    await shot(reviewer, '8-reviewer-reserves');
    await submit(reviewer, reserve, `review-cases/${prepared.receipt.case_id}/reserve-amendment-payment`);
    // The second friend repeats the same screens, so their difference is recorded directly.
    await reserveFutureAmendment(f, amendmentId, seats[1].id, 1, DIFFERENCE, account);

    await admin.reload();
    await admin.getByText('Review proposed terms', { exact: true }).click();
    await submit(admin, admin.getByRole('form', { name: 'Apply accepted group change', exact: true }), `amendments/${amendmentId}/commit`);
    expect(await f.session(occurrenceId)).toMatchObject({ state: 'confirmed', target_tier: 2 });
    expect((await f.seats(occurrenceId)).map(seat => [seat.state, Number(seat.customer_price_minor)]))
      .toEqual([['confirmed', PRICE_FOR_TWO], ['confirmed', PRICE_FOR_TWO], ['cancelled', GROUP3_PRICE]]);
    await admin.reload();
    await shot(admin, '9-confirmed-session');
    await first.goto(`/learn/bookings/${seats[0].id}`);
    await expect(first.getByText('Confirmed', { exact: true }).first()).toBeVisible();
    await expect(first.locator('[data-proposal-id]')).toHaveCount(0);
    await expect(first.locator('body')).not.toContainText('A reservation hold lasts');
    await shot(first, '10-friend-confirmed');
    await admin.goto('/admin/private-groups');
    await expect(admin.locator('section[aria-label="Private groups"]')).toBeVisible();
    await expect(admin.locator(sessionLink)).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally {
    await Promise.all(contexts.map(context => context.close()));
    await f.close();
  }
});
