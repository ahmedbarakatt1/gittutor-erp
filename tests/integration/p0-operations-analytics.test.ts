import { createHash, randomUUID } from 'node:crypto';
import { expect, test, vi } from 'vitest';
vi.mock('server-only', () => ({}));
import { cohortCsv, getCohortReport, invokeAnalyticsCommand, listAnalyticsInquiries } from '../../src/modules/analytics/queries';
import { cohortConversionRate } from '../../src/modules/analytics/acquisition';
import { getCustomer } from '../../src/modules/crm/queries';
import { proposalFixture } from '../helpers/proposal-fixtures';

type Fixture = Awaited<ReturnType<typeof proposalFixture>>;

async function analytics(f: Fixture) {
  const admin = f.clients.admin, adminId = (await admin.auth.getUser()).data.user!.id;
  // Guarded synthetic metadata only, as in the payment evidence fixture.
  const evidence = randomUUID();
  await f.database.query(`insert into app_private.files(id,uploader_account_id,parent_type,purpose,object_key,object_version,
    checksum_sha256,detected_mime,byte_size,scan_state,source_provenance)
    values($1,$2,'analytics','analytics_evidence',$3,'synthetic-metadata-v1',$4,'application/pdf',512,'clean','synthetic_development_metadata_no_bytes')`,
  [evidence, adminId, `synthetic-test/${evidence}`, createHash('sha256').update(evidence).digest('hex')]);
  const review = { p_evidence_file_id: evidence, p_reason: 'Verified synthetic historical evidence' };
  const command = async (name: Parameters<typeof invokeAnalyticsCommand>[1], args: Record<string, unknown>) =>
    (await invokeAnalyticsCommand(admin, name, { ...args, p_idempotency_key: randomUUID() })).data.resource_id;
  const campaign = () => command('create_campaign', { p_source: 'synthetic', p_external_campaign_id: randomUUID(),
    p_name: 'Synthetic acquisition', p_active_from: '2024-01-01', p_active_to: '2099-12-31' });
  const attribute = (inquiry: string, campaignId: string) => command('review_attribution', { ...review, p_inquiry_id: inquiry,
    p_attribution: 'verified_campaign', p_campaign_id: campaignId, p_expected_version: 1 });
  const completeHistory = (learner: string) => command('record_learner_history', { ...review, p_learner_id: learner,
    p_history_complete: true, p_expected_version: 1 });
  const link = (inquiry: string, learner: string) => command('link_inquiry_learner', { ...review, p_inquiry_id: inquiry, p_learner_id: learner });
  const inquiry = async (actor: string, at: string, learner: string | null = null) =>
    (await f.database.query("select app_private.analytics_record_inquiry('support',$1,null,$2,$3,null,$4) id",
      [randomUUID(), actor, at, learner])).rows[0].id as string;
  const report = async (campaignId: string, from: string, to: string) => getCohortReport(admin, {
    p_from: from, p_to: to, p_campaign_id: campaignId,
    p_as_of: (await f.database.query(`select to_char(clock_timestamp() at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') stamp`)).rows[0].stamp,
  });
  return { admin, adminId, campaign, attribute, completeHistory, link, inquiry, report };
}

// Synthetic historical source facts consumed by T12, using the same isolated seam
// as analytics.test.ts. Every attendee has an independent approved occurrence.
async function historicalAttendance(f: Fixture, name: string, day: string, approvedBy: string) {
  const occurrence = await f.occurrence(), seat = await f.hold(occurrence.id, name);
  const start = `${day}T10:00:00Z`, end = `${day}T11:00:00Z`;
  const assignment = (await f.database.query('select id from app_private.tutor_assignments where occurrence_id=$1 and active', [occurrence.id])).rows[0].id;
  const attendance = randomUUID(), completion = randomUUID();
  await f.database.query(`insert into app_private.attendance_snapshots(id,occurrence_id,version,assignment_id,actual_start_at,
    actual_end_at,entries,actor_account_id,command_id) values($1,$2,1,$3,$4,$5,$6,$7,$8)`, [attendance, occurrence.id, assignment, start, end,
    JSON.stringify([{ enrollment_id: seat.enrollment_id, attendance: 'present', attended_seconds: 3600, reason: null }]), f.accountIds.tutor, randomUUID()]);
  await f.database.query(`insert into app_private.completions(id,occurrence_id,assignment_id,fee_agreement_id,policy_version_id,
    attendance_id,topic_summary,submitted_by,command_id) values($1,$2,$3,$4,$5,$6,'Historical source attendance',$7,$8)`,
  [completion, occurrence.id, assignment, occurrence.feeId, f.policyIds.private, attendance, f.accountIds.tutor, randomUUID()]);
  await f.database.query(`update app_private.occurrences set state='completed',start_at=$2,end_at=$3,
    confirmation_deadline_at=$2::timestamptz-interval '1 day' where id=$1`, [occurrence.id, start, end]);
  await f.database.query("update app_private.enrollments set state='confirmed' where occurrence_id=$1", [occurrence.id]);
  await f.database.query('insert into app_private.completion_approvals(completion_id,approved_by,command_id) values($1,$2,$3)',
    [completion, approvedBy, randomUUID()]);
  return occurrence.id;
}

test('GT-1003 GT-1509 one guardian inquiry converts separately per sibling and exported cohort counts reconcile to 5 of 10', async () => {
  const a = await proposalFixture(), b = await proposalFixture();
  try {
    const x = await analytics(a), campaign = await x.campaign();
    await a.link('learner');
    await a.link('sibling');
    const january = () => x.report(campaign, '2025-01-01', '2025-01-31');
    const first = await x.inquiry(a.accountIds.guardian, '2025-01-10T12:00:00Z');
    await x.attribute(first, campaign);
    expect((await january()).summary.learners).toBe(0);
    for (const name of ['learner', 'sibling']) {
      await x.link(first, a.learnerIds[name]);
      await x.completeHistory(a.learnerIds[name]);
    }
    expect((await january()).summary).toMatchObject({ learners: 2, interactions: 2, attended: 0, newly_taught: 0 });
    const one = await historicalAttendance(a, 'learner', '2025-01-12', x.adminId);
    const halfway = await january();
    expect(halfway.summary).toMatchObject({ learners: 2, attended: 1, newly_taught: 1 });
    expect(halfway.items.find(row => row.learner_id === a.learnerIds.learner)).toMatchObject({ first_inquiry_id: first, first_occurrence_id: one, newly_taught: true });
    expect(halfway.items.find(row => row.learner_id === a.learnerIds.sibling)).toMatchObject({ first_inquiry_id: first, first_occurrence_id: null, newly_taught: false });
    const two = await historicalAttendance(a, 'sibling', '2025-01-13', x.adminId);
    const both = await january();
    expect(both.summary).toMatchObject({ learners: 2, interactions: 2, attended: 2, newly_taught: 2 });
    expect(both.items.map(row => row.first_occurrence_id).sort()).toEqual([one, two].sort());

    // Fill the two SCN-EXPORT groups with fresh, disjoint learner identities.
    for (const [fixture, names, at] of [
      [a, ['guardian', 'stranger'], '2025-01-15T10:00:00Z'],
      [a, ['tutor'], '2025-02-01T10:00:00Z'],
      [b, ['learner', 'sibling', 'guardian', 'tutor', 'stranger'], '2025-02-01T10:00:00Z'],
    ] as const) {
      for (const name of names) {
        const learner = fixture.learnerIds[name];
        const inquiry = await x.inquiry(fixture.accountIds[name], at);
        await x.link(inquiry, learner);
        await x.attribute(inquiry, campaign);
        await x.completeHistory(learner);
      }
    }
    await historicalAttendance(b, 'learner', '2025-02-12', x.adminId);
    await historicalAttendance(b, 'sibling', '2025-02-13', x.adminId);
    await historicalAttendance(b, 'stranger', '2025-02-14', x.adminId);
    const groups = [await january(), await x.report(campaign, '2025-02-01', '2025-02-28')];
    const counts = groups.map(({ summary: { newly_taught, learners } }) => ({ newly_taught, learners }));
    expect(counts).toEqual([{ newly_taught: 2, learners: 4 }, { newly_taught: 3, learners: 6 }]);
    for (const group of groups) {
      const lines = cohortCsv(group.items).split('\r\n');
      const field = lines[0].split(',').indexOf('"newly_taught"');
      expect(field).toBeGreaterThan(0);
      expect(lines.length - 1).toBe(group.summary.learners);
      expect(lines.slice(1).filter(line => line.split(',')[field] === '"true"')).toHaveLength(group.summary.newly_taught);
      const audit = await x.admin.rpc('audit_cohort_export', { p_filters: { from: group.from, to: group.to, as_of: group.as_of,
        observation_days: 30, campaign_id: campaign, source: null, format: null, subject_id: null },
        p_row_count: group.summary.learners, p_newly_taught_count: group.summary.newly_taught });
      expect(audit.error).toBeNull();
    }
    const all = await x.report(campaign, '2025-01-01', '2025-02-28');
    expect(all.summary).toMatchObject({ learners: 10, newly_taught: 5 });
    expect(new Set(all.items.map(row => row.learner_id)).size).toBe(10);
    expect({ numerator: all.summary.newly_taught, denominator: all.summary.learners }).toEqual({ numerator: 5, denominator: 10 });
    expect(cohortConversionRate(counts)).toBe(5 / 10);
    const rest = all.items.filter(row => row.first_inquiry_id !== first);
    const restTaught = rest.filter(row => row.newly_taught).length;
    expect(both.summary).toMatchObject({ learners: 2, newly_taught: 2 });
    expect({ learners: rest.length, newly_taught: restTaught }).toEqual({ learners: 8, newly_taught: 3 });
    const repartition = [{ newly_taught: 2, learners: 2 }, { newly_taught: 3, learners: 8 }];
    const averaged = (2 / 2 + 3 / 8) / 2;
    expect(averaged).toBe(0.6875);
    expect(cohortConversionRate(repartition)).toBe(5 / 10);
    expect(cohortConversionRate(repartition)).not.toBe(averaged);
  } finally { await Promise.all([a.close(), b.close()]); }
}, 150000);

test('GT-1507 January first touch and prior attendance survive a repeat inquiry, contact update and later campaign booking', async () => {
  const f = await proposalFixture();
  try {
    const x = await analytics(f), original = await x.campaign(), later = await x.campaign();
    const learner = f.learnerIds.learner, actor = f.accountIds.learner;
    const prior = await historicalAttendance(f, 'learner', '2024-12-10', x.adminId);
    const first = await x.inquiry(actor, '2025-01-31T21:30:00Z');
    await x.link(first, learner);
    await x.attribute(first, original);
    await x.completeHistory(learner);
    const january = () => x.report(original, '2025-01-01', '2025-01-31');
    const baseline = await january();
    expect(baseline.summary).toMatchObject({ learners: 1, returning: 1, newly_taught: 0, interactions: 1 });
    const identity = (await getCustomer(x.admin, learner)).customer;
    const repeat = await x.inquiry(actor, '2025-02-01T07:00:00Z');
    await x.link(repeat, learner);
    await x.attribute(repeat, later);
    await f.rpc(x.admin, 'record_customer_contact', { p_learner_id: learner, p_channel: 'email',
      p_destination: `changed.${randomUUID()}@example.test`, p_evidence_note: 'New contact, same synthetic person',
      p_expected_version: identity.version, p_idempotency_key: randomUUID() });
    const booking = await f.hold((await f.occurrence()).id);
    const quote = await f.rpc(f.clients.learner, 'get_quote', { p_quote_id: booking.quote_id });
    await f.rpc(f.clients.learner, 'accept_quote', { p_quote_id: booking.quote_id, p_quote_hash: quote.quote_hash,
      p_expected_version: quote.version, p_idempotency_key: randomUUID() });
    const observed = (await listAnalyticsInquiries(x.admin, { p_learner_id: learner })).items.find(row => row.source_event_id === booking.enrollment_id)!;
    expect(observed.source).toBe('website_booking');
    await x.attribute(observed.inquiry_id, later);
    const after = await january();
    expect(after.summary).toMatchObject({ learners: 1, returning: 1, interactions: 2, newly_taught: 0 });
    expect(after.items[0]).toMatchObject({ learner_id: learner, first_inquiry_id: first, cohort_date: '2025-01-31', first_occurrence_id: prior,
      campaign_id: original, history_status: 'returning', newly_taught: false });
    expect((await x.report(later, '2025-02-01', '2025-02-28')).summary).toMatchObject({ learners: 0, newly_taught: 0 });
    const identities = await f.database.query(`select l.id,l.person_id from app_private.learners l join app_private.crm_customers c on c.learner_id=l.id
      where l.account_id=$1 or l.person_id=$2`, [actor, identity.person_id]);
    expect(identities.rows).toEqual([{ id: learner, person_id: identity.person_id }]);
    const links = (await listAnalyticsInquiries(x.admin, { p_learner_id: learner })).items;
    expect(links.find(row => row.inquiry_id === observed.inquiry_id)).toMatchObject({ campaign_id: later, learner_ids: [learner] });
    expect(links.find(row => row.inquiry_id === repeat)).toMatchObject({ campaign_id: later, learner_ids: [learner] });
  } finally { await f.close(); }
}, 90000);
