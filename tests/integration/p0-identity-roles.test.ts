import { randomUUID } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { bookingFixture } from '../helpers/booking';
import { paymentFixture } from '../helpers/payments';
import { createVerifiedRefund } from '../helpers/refunds';
import { fixtureId } from '../../tools/db-seed';
import { catalogFixtureIds } from '../../tools/catalog-seed';
import { getPublicTutor } from '../../src/modules/catalog/queries';
import { exportSchemas } from '../../src/modules/crm/exports';

vi.mock('server-only', () => ({}));

test('GT-106 the same signed-in approver loses the pending refund and outstanding export on demotion', async () => {
  const f = await paymentFixture({ isolatedLearners: true });
  try {
    const grant = await f.rpc('grant_staff_role', { p_account_id: f.actor.id, p_role: 'admin', p_reason: 'Temporary refund duty', p_idempotency_key: randomUUID() });
    const agent = f.tutor;
    const session = (await agent.auth.getSession()).data.session!;
    expect((await f.rpc('get_my_account', {}, agent)).roles).toContain('admin');
    const refund = await createVerifiedRefund(f);
    const input = { p_refund_id: refund.refundId, p_remedy_id: null, p_destination_version_id: refund.destinationVersionId, p_amount_minor: 5000, p_reason: 'Verified surplus refund', p_expected_version: refund.version, p_idempotency_key: randomUUID() };
    const job = await f.rpc('request_export', { p_kind: 'admin_sessions', p_filters: { tutor_id: f.tutorId }, p_columns: [...exportSchemas.admin_sessions], p_as_of: new Date().toISOString(), p_idempotency_key: randomUUID() }, agent);
    const exportArgs = { p_export_id: job.export_id };
    expect((await f.rpc('get_export', exportArgs, agent)).export_id).toBe(job.export_id);
    await f.rpc('revoke_staff_role', { p_role_grant_id: grant.role_grant_id, p_reason: 'Refund duty ended', p_expected_version: 1, p_idempotency_key: randomUUID() });
    expect((await agent.auth.getSession()).data.session?.access_token === session.access_token).toBe(true);
    expect((await f.rpc('get_my_account', {}, agent)).roles).not.toContain('admin');
    const denied = await agent.rpc('approve_refund', input);
    expect(denied.error?.message).toBe('FORBIDDEN');
    expect(denied.data).toBeNull();
    expect((await agent.rpc('get_export', exportArgs)).error?.message).toMatch(/NOT_FOUND|FORBIDDEN/);
    expect((await f.database.query('select finance_private.finance_transfer_balance($1) data', [refund.transferId])).rows[0].data.refund_reserved_minor).toBe(0);
    await f.rpc('approve_refund', input);
    expect((await f.database.query('select finance_private.finance_transfer_balance($1) data', [refund.transferId])).rows[0].data.refund_reserved_minor).toBe(5000);
  } finally { await f.close(); }
}, 90000);

test('GT-1607 GT-1608 only administrators grant a tutor role and publish each reviewed biography', async () => {
  const f = await bookingFixture({ isolatedLearners: true });
  try {
    const [applicant, reader] = f.students;
    const account = f.learnerActors[0].id;
    const admin = (await f.admin.auth.getUser()).data.user!.id;
    const subject = fixtureId('subject_calculus');
    const contact = (await f.database.query('select id from app_private.verified_contacts where account_id=$1 and revoked_at is null', [account])).rows[0].id;
    const application = { p_display_name: 'Synthetic mathematics tutor', p_subject_ids: [subject], p_bio: 'First reviewed biography for calculus.', p_contact_id: contact, p_idempotency_key: randomUUID() };
    const grants = async () => (await f.database.query("select id from app_private.account_roles where account_id=$1 and role='tutor' and revoked_at is null", [account])).rows;
    for (const extra of [{ p_role: 'tutor' }, { p_state: 'approved' }, { p_approved_by: admin }]) {
      const spoof = await applicant.rpc('submit_tutor_application', { ...application, ...extra });
      expect(spoof.data).toBeNull();
      expect(spoof.error?.code).toBe('PGRST202');
    }
    expect(await grants()).toEqual([]);
    expect((await f.rpc('get_tutor_applications', {}, applicant)).items).toEqual([]);
    const submitted = await f.rpc('submit_tutor_application', application, applicant);
    const review = { p_application_id: submitted.application_id, p_decision: 'approved', p_reason: 'synthetic_internal_fee_note', p_approved_subject_ids: [subject], p_expected_version: 1, p_idempotency_key: randomUUID() };
    expect((await applicant.rpc('review_tutor_application', review)).error?.message).toBe('FORBIDDEN');
    expect((await f.rpc('get_tutor_applications', {}, applicant)).items).toEqual([expect.objectContaining({ application_id: submitted.application_id, state: 'pending' })]);
    expect((await f.rpc('get_my_account', {}, applicant)).roles).toEqual(['student']);
    expect(await grants()).toEqual([]);
    const approved = await f.rpc('review_tutor_application', review);
    expect(await f.rpc('review_tutor_application', review)).toEqual(approved);
    expect((await f.rpc('get_my_account', {}, applicant)).roles).toContain('tutor');
    const roles = await grants();
    expect(roles).toHaveLength(1);
    const audits = await f.database.query(`select action, actor_account_id, aggregate_id from app_private.audit_events
      where aggregate_id in ($1,$2) and action in ('staff_role_granted','tutor_application_reviewed') order by action`, [roles[0].id, submitted.application_id]);
    expect(audits.rows).toEqual([
      { action: 'staff_role_granted', actor_account_id: admin, aggregate_id: roles[0].id },
      { action: 'tutor_application_reviewed', actor_account_id: admin, aggregate_id: submitted.application_id },
    ]);
    const tutor = String(approved.tutor_id);
    const own = () => f.rpc('get_tutor_profile', {}, applicant);
    const publish = (profile: Record<string, unknown>) => ({ p_tutor_id: tutor, p_profile_version_id: profile.draft_profile_version_id, p_decision: 'approved', p_reason: 'Reviewed public biography', p_expected_version: profile.version, p_idempotency_key: randomUUID() });
    const published = async () => (await f.database.query("select id from app_private.tutor_profile_versions where tutor_id=$1 and state='approved' order by version", [tutor])).rows.map(row => row.id);
    const original = await own();
    await f.rpc('approve_tutor_profile', publish(original));
    const first = await getPublicTutor(reader, tutor);
    expect(first).toEqual({ tutor_id: tutor, display_name: application.p_display_name, bio: application.p_bio, subjects: [{ subject_id: subject, title: expect.any(String), slug: expect.any(String) }], photo_reference: null });
    const availability = await f.rpc('get_admin_tutor_availability', { p_tutor_id: tutor });
    await f.rpc('set_availability', { p_tutor_id: tutor, p_weekly_intervals: f.weekly, p_dated_exceptions: [], p_reason: 'Synthetic availability', p_expected_version: availability.version, p_idempotency_key: randomUUID() });
    const time = f.interval();
    const occurrence = await f.rpc('create_occurrence', { p_offer_id: catalogFixtureIds.group3_offer, p_tutor_id: tutor, p_start_at: time.start_at, p_end_at: time.end_at, p_time_zone: 'Africa/Cairo', p_target_tier: 3, p_idempotency_key: randomUUID() });
    const agreement = await f.rpc('approve_tutor_fee', { p_occurrence_id: occurrence.occurrence_id, p_tutor_id: tutor, p_fee_minor: 62500, p_currency: 'EGP', p_duration_minutes: 60, p_compensation_policy_version_id: catalogFixtureIds.group_pricing, p_target_tier: 3, p_purpose: 'initial', p_reason: 'Reviewed synthetic teaching fee', p_expected_version: 1, p_idempotency_key: randomUUID() });
    const update = { ...application, p_bio: 'Second reviewed biography for calculus.', p_locale: 'ar', p_expected_version: (await own()).version, p_idempotency_key: randomUUID() };
    for (const extra of [{ p_approved_by: admin }, { p_state: 'approved' }, { p_fee_minor: 65000 }, { p_exact_fee_minor: 65000 }]) {
      expect((await applicant.rpc('update_tutor_profile', { ...update, ...extra })).error?.code).toBe('PGRST202');
    }
    await f.rpc('update_tutor_profile', update, applicant);
    const revised = await own();
    expect(revised).toMatchObject({ locale: 'ar', contact_id: contact, approved_profile_version_id: original.draft_profile_version_id });
    expect(revised.draft_profile_version_id).not.toBe(original.draft_profile_version_id);
    const secondReview = publish(revised);
    expect((await applicant.rpc('approve_tutor_profile', secondReview)).error?.message).toBe('FORBIDDEN');
    expect(await getPublicTutor(reader, tutor)).toEqual(first);
    expect(await published()).toEqual([original.draft_profile_version_id]);
    await f.rpc('approve_tutor_profile', secondReview);
    expect(await published()).toEqual([original.draft_profile_version_id, revised.draft_profile_version_id]);
    expect((await own()).approved_profile_version_id).toBe(revised.draft_profile_version_id);
    const second = await getPublicTutor(reader, tutor);
    expect(second).toEqual({ ...first, bio: update.p_bio });
    for (const marker of [contact, f.learnerActors[0].email, review.p_reason, '62500', 'payout', 'compensation', 'contact_id']) expect(JSON.stringify([first, second])).not.toContain(marker);
    expect((await f.database.query('select fee_minor::int from finance_private.tutor_fee_agreements where id=$1', [agreement.fee_agreement_id])).rows).toEqual([{ fee_minor: 62500 }]);
  } finally { await f.close(); }
}, 90000);
