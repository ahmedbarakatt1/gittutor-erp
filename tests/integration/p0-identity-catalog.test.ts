import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { bookingFixture } from '../helpers/booking';
import { anonymousClient } from '../helpers/supabase';
import { policyFixture, pricingFixture } from '../unit/policy-vectors';
import { fixtureId } from '../../tools/db-seed';
import { catalogFixtureIds as ids } from '../../tools/catalog-seed';
import { listPublicOffers } from '../../src/modules/catalog/queries';
import { getQuote, listAdminFeeAgreements } from '../../src/modules/booking/queries';

type Fixture = Awaited<ReturnType<typeof bookingFixture>>;

async function schedule(f: Fixture, tier: 3 | 4, offer = tier === 3 ? ids.group3_offer : ids.group4_offer) {
  const time = f.interval();
  const occurrence = await f.rpc('create_occurrence', {
    p_offer_id: offer, p_tutor_id: f.tutorId, p_start_at: time.start_at, p_end_at: time.end_at,
    p_time_zone: 'Africa/Cairo', p_target_tier: tier, p_idempotency_key: randomUUID(),
  });
  return String(occurrence.occurrence_id);
}

function feeInput(f: Fixture, id: string, tier: number, fee: number | null) {
  return {
    p_occurrence_id: id, p_tutor_id: f.tutorId, p_fee_minor: fee, p_currency: 'EGP', p_duration_minutes: 60,
    p_compensation_policy_version_id: ids.group_pricing, p_target_tier: tier, p_purpose: 'initial',
    p_reason: 'Synthetic exact group agreement', p_expected_version: 1, p_idempotency_key: randomUUID(),
  };
}

test('GT-1205 fee approval rejects invalid amounts atomically and commits one exact versioned agreement per occurrence', async () => {
  const f = await bookingFixture({ isolatedLearners: true });
  try {
    await f.availability();
    for (const [tier, fee] of [[3, 60000], [3, 65000], [4, 70000], [4, 75000]] as const) {
      const id = await schedule(f, tier);
      if (fee === 60000) {
        for (const invalid of [null, 59999, 65001, 62500.5]) {
          const input = feeInput(f, id, tier, invalid);
          const denied = await f.admin.rpc('approve_tutor_fee', input);
          expect(denied.data).toBeNull();
          // PostgREST rejects fractional input at the bigint boundary before the RPC body.
          if (invalid === 62500.5) expect(denied.error?.code).toBe('22P02');
          else expect(denied.error?.message).toBe('AMOUNT_OUT_OF_RANGE');
          const snapshot = await f.database.query(`select version, current_fee_agreement_id,
            (select count(*)::int from finance_private.tutor_fee_agreements where occurrence_id=$1) agreements,
            (select count(*)::int from app_private.command_results where idempotency_key=$2) results
            from app_private.occurrences where id=$1`, [id, input.p_idempotency_key]);
          expect(snapshot.rows).toEqual([{ version: 1, current_fee_agreement_id: null, agreements: 0, results: 0 }]);
        }
      }
      const saved = await f.rpc('approve_tutor_fee', feeInput(f, id, tier, fee));
      const rows = await f.database.query(`select a.id, a.pricing_version_id, a.fee_minor::int, a.target_tier,
        a.id=o.current_fee_agreement_id as current, a.approved_at is not null as approved, a.approved_by
        from finance_private.tutor_fee_agreements a join app_private.occurrences o on o.id=a.occurrence_id where o.id=$1`, [id]);
      expect(rows.rows).toEqual([{ id: saved.fee_agreement_id, pricing_version_id: ids.group_pricing, fee_minor: fee,
        target_tier: tier, current: true, approved: true, approved_by: (await f.admin.auth.getUser()).data.user!.id }]);
    }
  } finally { await f.close(); }
}, 90000);

test('GT-1211 accepted three-seat quotes and internal fees survive a replacement tariff and policy', async () => {
  const f = await bookingFixture({ isolatedLearners: true });
  try {
    await f.availability();
    const old = await schedule(f, 3);
    const fee = await f.rpc('approve_tutor_fee', feeInput(f, old, 3, 62500));
    const seat = await f.reserve(old);
    const quote = await getQuote(f.students[0], String(seat.quote_id));
    await f.rpc('accept_quote', { p_quote_id: quote.quote_id, p_quote_hash: quote.quote_hash, p_expected_version: quote.version, p_idempotency_key: randomUUID() }, f.students[0]);
    const accepted = await getQuote(f.students[0], quote.quote_id);
    expect(accepted).toMatchObject({ customer_price_minor: 55000, policy_version_id: ids.group3_policy, pricing_version_id: ids.group_pricing, accepted_at: expect.any(String) });
    const internal = await listAdminFeeAgreements(f.admin, old);
    expect(internal.items).toEqual([expect.objectContaining({ fee_agreement_id: fee.fee_agreement_id, fee_minor: 62500, compensation_policy_version_id: ids.group_pricing, is_current: true })]);

    const { customer_pricing, compensation } = pricingFixture('group');
    customer_pricing.group_tiers!.find(row => row.group_size === 3)!.seat_price_minor = 56000;
    const pricing = await f.rpc('create_pricing_draft', { p_scope: 'group', p_customer_pricing: customer_pricing, p_compensation: compensation, p_idempotency_key: randomUUID() });
    const approval = { p_approval_note: 'Synthetic three-seat replacement tariff', p_effective_at: new Date().toISOString() };
    await f.rpc('approve_pricing_version', { ...approval, p_pricing_version_id: pricing.pricing_version_id, p_expected_version: 1, p_idempotency_key: randomUUID() });
    const content = policyFixture('group');
    Object.assign(content, { group_target_size: 3, group_minimum_size: 2, group_capacity: 4, customer_pricing_version: pricing.pricing_version_id, compensation_policy_version: pricing.pricing_version_id });
    const pack = content.package_contract as Record<string, unknown>;
    Object.assign(pack, { package_policy_version_id: null, eligible_offer_ids: null });
    const draft = await f.rpc('create_policy_draft', { p_kind: 'booking', p_scope: 'group', p_content: content, p_idempotency_key: randomUUID() });
    const offer = await f.rpc('create_offer', { p_subject_id: fixtureId('subject_calculus'), p_format: 'group', p_duration_minutes: 60, p_capacity: 4, p_target_tier: 3, p_pricing_version_id: pricing.pricing_version_id, p_policy_version_id: draft.policy_version_id, p_idempotency_key: randomUUID() });
    Object.assign(pack, { package_policy_version_id: draft.policy_version_id, eligible_offer_ids: [offer.offer_id] });
    await f.rpc('update_policy_draft', { p_policy_version_id: draft.policy_version_id, p_content: content, p_expected_version: 1, p_idempotency_key: randomUUID() });
    await f.rpc('approve_policy_version', { ...approval, p_policy_version_id: draft.policy_version_id, p_expected_version: 2, p_idempotency_key: randomUUID() });
    await f.rpc('publish_offer', { p_offer_id: offer.offer_id, p_effective_at: approval.p_effective_at, p_expected_version: 1, p_idempotency_key: randomUUID() });

    const next = await f.reserve(await schedule(f, 3, String(offer.offer_id)));
    const newer = await getQuote(f.students[0], String(next.quote_id));
    expect(newer).toMatchObject({ customer_price_minor: 56000, pricing_version_id: pricing.pricing_version_id, policy_version_id: draft.policy_version_id });
    expect(newer.pricing_version_id).not.toBe(accepted.pricing_version_id);
    expect(newer.policy_version_id).not.toBe(accepted.policy_version_id);
    const original = await getQuote(f.students[0], quote.quote_id);
    expect(original).toEqual(accepted);
    expect(JSON.stringify([original, newer])).not.toMatch(/fee_minor|fee_agreement|compensation|margin|contribution/i);
    expect(await listAdminFeeAgreements(f.admin, old)).toEqual(internal);
    expect((await f.students[0].rpc('list_admin_fee_agreements', { p_occurrence_id: old })).error?.message).toBe('FORBIDDEN');
    const snapshot = await f.database.query(`select q.customer_price_minor::int, q.pricing_version_id, q.policy_version_id,
      a.fee_minor::int, a.pricing_version_id as compensation_version from app_private.quotes q
      join app_private.quote_acceptances qa on qa.quote_id=q.id and qa.terms_hash=q.terms_hash
      join finance_private.tutor_fee_agreements a on a.occurrence_id=q.occurrence_id where q.id=$1`, [seat.quote_id]);
    expect(snapshot.rows).toEqual([{ customer_price_minor: 55000, pricing_version_id: ids.group_pricing,
      policy_version_id: ids.group3_policy, fee_minor: 62500, compensation_version: ids.group_pricing }]);
  } finally { await f.close(); }
}, 90000);

test('GT-1602 only the complete published offer in a mixed subject is discoverable after sign-in', async () => {
  const f = await bookingFixture({ isolatedLearners: true });
  try {
    const subject = randomUUID();
    await f.database.query('insert into app_private.subjects(id,slug,title) values($1,$2,$3)', [subject, `catalog-${subject.slice(0, 8)}`, 'Synthetic policy comparison']);
    const create = async (policy: unknown) => f.rpc('create_offer', { p_subject_id: subject, p_format: 'private', p_duration_minutes: 60, p_capacity: 1, p_target_tier: null, p_pricing_version_id: ids.private_pricing, p_policy_version_id: policy, p_idempotency_key: randomUUID() });
    const approved = await create(ids.private_policy);
    const draft = await create(ids.private_policy);
    const incomplete = await f.rpc('create_policy_draft', { p_kind: 'booking', p_scope: 'private', p_content: { ...policyFixture('private'), hold_minutes: null, customer_pricing_version: ids.private_pricing, compensation_policy_version: ids.private_pricing }, p_idempotency_key: randomUUID() });
    const blocked = await create(incomplete.policy_version_id);
    const effective = new Date().toISOString();
    expect((await f.admin.rpc('approve_policy_version', { p_policy_version_id: incomplete.policy_version_id, p_effective_at: effective, p_approval_note: 'Missing required hold duration', p_expected_version: 1, p_idempotency_key: randomUUID() })).error?.message).toBe('POLICY_INCOMPLETE');
    await f.rpc('publish_offer', { p_offer_id: approved.offer_id, p_effective_at: effective, p_expected_version: 1, p_idempotency_key: randomUUID() });
    const anonymous = await anonymousClient().rpc('list_public_offers', { p_subject_id: subject });
    expect(anonymous.data).toBeNull();
    expect(anonymous.error).not.toBeNull();
    const result = await listPublicOffers(f.students[0], { subject_id: subject });
    expect(result.items).toHaveLength(1);
    expect(result.items).toEqual([expect.objectContaining({ offer_id: approved.offer_id, pricing_version_id: ids.private_pricing, policy_version_id: ids.private_policy })]);
    expect(Object.keys(result.items[0]).sort()).toEqual(['availability', 'capacity', 'currency', 'customer_terms_hash', 'duration_minutes', 'format', 'offer_id', 'policy_summary', 'policy_version_id', 'pricing_version_id', 'seat_price_minor', 'subject', 'target_tier', 'title']);
    expect(result.next_cursor).toBeNull();
    expect(anonymous.data).toBeNull();
    expect(JSON.stringify(anonymous.error)).not.toContain(String(approved.offer_id));
    expect(JSON.stringify(result)).not.toMatch(/fee_minor|fee_min|fee_max|compensation|margin|contribution|internal_note|payout/i);
    for (const hidden of [draft, blocked]) expect((await listPublicOffers(f.students[0], { offer_id: String(hidden.offer_id) })).items).toEqual([]);
    const grants = await f.database.query(`select has_function_privilege('anon',p.oid,'execute') as visitor,
      has_function_privilege('authenticated',p.oid,'execute') as verified,
      has_table_privilege('authenticated','finance_private.pricing_compensation','select') as raw
      from pg_proc p where pronamespace='api'::regnamespace and proname='list_public_offers'`);
    expect(grants.rows).toEqual([{ visitor: false, verified: true, raw: false }]);
  } finally { await f.close(); }
}, 60000);
