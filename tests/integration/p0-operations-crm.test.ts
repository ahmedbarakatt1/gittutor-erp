import { randomInt, randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { expect, test, vi } from 'vitest';
import { GET, POST } from '../../src/app/api/v1/exports/[[...path]]/route';
import { exportSchemas } from '../../src/modules/crm/exports';
import { getCustomer, getExport, listIdentityMatches } from '../../src/modules/crm/queries';
import { bookingFixture } from '../helpers/booking';
import { completionFixture } from '../helpers/completion';
import { approvePayrollEarning } from '../helpers/payroll';
import { exportInfrastructure, renderExport } from '../helpers/exports';
import { loadLocalSupabase } from '../helpers/supabase';

vi.mock('server-only', () => ({}));

async function exportHttp(client: { auth: { getSession(): Promise<{ data: { session: { access_token: string } | null } }> } }, method: 'GET' | 'POST', path: string, fields?: Record<string, unknown>) {
  const config = loadLocalSupabase(), origin = 'http://localhost:3000';
  vi.stubEnv('APP_ENV', 'test');
  vi.stubEnv('APP_BASE_URL', origin);
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', config.url);
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY', config.publishable_key);
  // The content route opens its own worker pool and private object store.
  vi.stubEnv('SUPABASE_SECRET_KEY', config.secret_key);
  vi.stubEnv('WORKER_DATABASE_URL', config.worker_database_url!);
  const session = (await client.auth.getSession()).data.session!;
  const request = new NextRequest(`${origin}/api/v1/exports${path}`, {
    method, headers: { origin, 'content-type': 'application/json', ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}) },
    body: method === 'POST' ? JSON.stringify(fields) : undefined,
  });
  request.cookies.set(`sb-${new URL(config.url).hostname.split('.')[0]}-auth-token`, `base64-${Buffer.from(JSON.stringify(session)).toString('base64url')}`);
  const response = await (method === 'POST' ? POST : GET)(request, { params: Promise.resolve({ path: path.split('/').filter(Boolean) }) });
  return { status: response.status, body: await response.json() as { code?: string; data?: { export_id?: string; job_id?: string; filters?: { learner_ids?: string[] }; grain?: string; row_count?: number } } };
}

test('GT-702 a shared family phone flags a review but preserves both paid attendance histories', async () => {
  const a = await completionFixture({ isolatedLearners: true });
  const b = await completionFixture({ isolatedLearners: true });
  try {
    await approvePayrollEarning(a);
    await approvePayrollEarning(b);
    const phone = `+201${randomInt(100_000_000, 1_000_000_000)}`;
    const ids = [a.learnerId, b.learnerId];
    const facts = async () => (await a.database.query(`
      select l.id learner_id,l.person_id,l.account_id,e.id enrollment_id,r.id receipt_id,c.id completion_id,
        att.attendance,att.attended_seconds::int,pa.id allocation_id,pa.amount_minor::int
      from app_private.learners l join app_private.enrollments e on e.learner_id=l.id
      join app_private.analytics_attendance(now()) att on att.occurrence_id=e.occurrence_id and att.learner_id=l.id
      join app_private.completions c on c.occurrence_id=e.occurrence_id
      join finance_private.charges ch on ch.enrollment_id=e.id and ch.learner_id=l.id
      join app_private.receipts r on r.charge_id=ch.id and r.learner_id=l.id
      join finance_private.payment_allocations pa on pa.charge_id=ch.id
      where l.id=any($1::uuid[]) order by array_position($1::uuid[],l.id)`, [ids])).rows;
    const before = await facts();
    expect(before).toHaveLength(2);
    for (const key of ['person_id', 'receipt_id', 'completion_id', 'allocation_id']) expect(before[0][key]).not.toBe(before[1][key]);
    for (const [i, f] of [a, b].entries()) {
      expect(before[i]).toMatchObject({ learner_id: f.learnerId, account_id: f.learnerAccountId, enrollment_id: f.enrollmentId,
        attendance: 'present', attended_seconds: 3600, amount_minor: 50000 });
      await f.rpc('record_customer_contact', { p_learner_id: f.learnerId, p_channel: 'phone', p_destination: phone,
        p_evidence_note: 'Family contact, not proof of identity', p_expected_version: (await getCustomer(f.admin, f.learnerId)).customer.version,
        p_idempotency_key: randomUUID() });
    }
    const pending = await listIdentityMatches(a.admin, { learner_id: a.learnerId, state: 'pending' });
    expect(pending.items).toHaveLength(1);
    const match = pending.items[0];
    expect([match.left_learner.learner_id, match.right_learner.learner_id].sort()).toEqual([...ids].sort());
    expect(match.masked_contact).toBe(`***${phone.slice(-4)}`);
    expect((await a.admin.rpc('review_identity_match', { p_match_id: match.match_id, p_decision: 'aliased',
      p_person_id: match.left_learner.person_id, p_evidence_note: ' ', p_expected_version: match.version,
      p_idempotency_key: randomUUID() })).error?.message).toBe('VALIDATION_ERROR');
    expect((await a.database.query('select * from app_private.crm_identity_reviews where match_id=$1', [match.match_id])).rows).toEqual([]);
    expect(await facts()).toEqual(before);
    for (const row of before) {
      const history = (await getCustomer(a.admin, row.learner_id)).history_page.items;
      expect(history.filter(h => h.event_type === 'receipt').map(h => h.reference_id)).toEqual([row.receipt_id]);
      expect(history.filter(h => h.event_type === 'completion').map(h => h.reference_id)).toEqual([row.completion_id]);
    }
  } finally { await Promise.all([a.close(), b.close()]); }
}, 120000);

test('GT-704 a mixed guardian export fails closed and GT-1509 a linked-only CSV excludes unrelated records and compensation', async () => {
  const f = await completionFixture({ isolatedLearners: true }), infra = exportInfrastructure();
  try {
    const guardian = f.students[2], stranger = f.students[1];
    const contact = (await guardian.rpc('get_my_verified_contacts')).data.items[0].contact_id;
    const invite = await f.rpc('create_guardian_invitation', { p_contact_id: contact, p_scopes: ['profile', 'booking', 'payments'],
      p_expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(), p_idempotency_key: randomUUID() }, f.learner);
    const event = (await f.database.query("select payload from app_private.domain_events where event_type='guardian_invitation_created' and aggregate_id=$1", [invite.invitation_id])).rows[0];
    await f.rpc('accept_guardian_invitation', { p_invitation_id: invite.invitation_id, p_single_use_token: event.payload.single_use_token,
      p_expected_version: 1, p_idempotency_key: randomUUID() }, guardian);
    const unrelated = await f.reserve(String((await f.occurrence()).occurrence_id), 1);
    const quote = await f.rpc('get_quote', { p_quote_id: unrelated.quote_id }, stranger);
    await f.rpc('accept_quote', { p_quote_id: unrelated.quote_id, p_quote_hash: quote.quote_hash, p_expected_version: quote.version,
      p_idempotency_key: randomUUID() }, stranger);
    const charge = (await f.database.query('select id from finance_private.charges where enrollment_id=$1', [unrelated.enrollment_id])).rows[0].id;
    const file = await f.evidence({ purpose: 'payment_receipt', parentType: 'charge', parentId: charge, chargeId: charge,
      uploaderId: f.learnerActors[1].id, learnerId: f.learners[1] });
    const receipt = await f.rpc('submit_receipt', { p_enrollment_id: unrelated.enrollment_id, p_charge_id: charge, p_file_id: file,
      p_receiving_account_version_id: f.receivingAccount.versionId, p_channel: 'instapay', p_transferred_amount_minor: 25000,
      p_currency: 'EGP', p_reference: 'Unrelated synthetic receipt', p_transferred_at: null, p_idempotency_key: randomUUID() }, stranger);
    expect(receipt.receipt_id).toBeTruthy();
    const asOf = (await f.database.query(`select to_char(clock_timestamp() at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') at_utc`)).rows[0].at_utc;
    const request = (ids: string[]) => ({ p_kind: 'own_account', p_filters: { learner_ids: ids }, p_columns: [...exportSchemas.own_account],
      p_as_of: asOf, p_idempotency_key: randomUUID() });
    const denied = await guardian.rpc('request_export', request([f.learnerId, f.learners[1]]));
    expect(denied.error?.message).toBe('NOT_FOUND');
    expect(denied.data).toBeNull();
    const jobs = () => f.database.query('select id from app_private.export_jobs where requester_id=$1', [f.learnerActors[2].id]);
    expect((await jobs()).rows).toEqual([]);
    const mixed = await exportHttp(guardian, 'POST', '', { kind: 'own_account', filters: { learner_ids: [f.learnerId, f.learners[1]] }, columns: [...exportSchemas.own_account], as_of: asOf });
    expect(mixed).toMatchObject({ status: 404, body: { code: 'NOT_FOUND' } });
    expect(mixed.body.data).toBeUndefined();
    expect((await jobs()).rows).toEqual([]);
    const made = await exportHttp(guardian, 'POST', '', { kind: 'own_account', filters: { learner_ids: [f.learnerId] }, columns: [...exportSchemas.own_account], as_of: asOf });
    expect(made.status).toBe(202);
    expect(await renderExport(f.database, String(made.body.data!.job_id))).toBe('completed');
    const view = await getExport(guardian, String(made.body.data!.export_id));
    expect(view).toMatchObject({ grain: 'enrollment', row_count: 2, filters: { learner_ids: [f.learnerId] } });
    expect(await exportHttp(guardian, 'GET', `/${view.export_id}`)).toMatchObject({ status: 200, body: { data: { grain: 'enrollment', row_count: 2, filters: { learner_ids: [f.learnerId] } } } });
    expect(await exportHttp(stranger, 'GET', `/${view.export_id}`)).toMatchObject({ status: 404, body: { code: 'NOT_FOUND' } });
    const csv = Buffer.from(await infra.download.download(guardian, view.export_id)).toString('utf8');
    const rows = csv.trim().split('\r\n');
    expect(rows).toHaveLength(3);
    expect(rows[0].replace(/^\uFEFF/, '')).toBe(exportSchemas.own_account.map(column => `"${column}"`).join(','));
    expect(rows.slice(1).every(row => row.startsWith(`"${f.learnerId}",`))).toBe(true);
    expect(csv).toContain(`"${f.enrollmentId}","${f.occurrenceId}"`);
    expect(csv).toContain('"50000","50000","0","EGP"');
    expect(csv).not.toContain(String(unrelated.enrollment_id));
    expect(csv).not.toContain(f.learners[1]);
    expect(csv).not.toContain(String(receipt.receipt_id));
    expect(csv).not.toContain(file);
    expect(csv).not.toContain(charge);
    expect(csv).not.toMatch(/receipt|tutor_fee|margin|internal_note/);
    await expect(infra.download.download(stranger, view.export_id)).rejects.toThrow('NOT_FOUND');
  } finally { vi.unstubAllEnvs(); await Promise.all([infra.close(), f.close()]); }
}, 90000);

test('GT-707 a forwarded export link downloads nothing for another account and records the denial', async () => {
  const f = await bookingFixture(), infra = exportInfrastructure();
  try {
    const learner = (await f.database.query('select id from app_private.learners where account_id=$1', [f.actor.id])).rows[0].id as string;
    const made = await f.rpc('request_export', { p_kind: 'own_account', p_filters: { learner_ids: [learner] }, p_columns: [...exportSchemas.own_account], p_as_of: new Date().toISOString(), p_idempotency_key: randomUUID() }, f.tutor);
    expect(await renderExport(f.database, String(made.job_id))).toBe('completed');
    expect(Buffer.from(await infra.download.download(f.tutor, String(made.export_id))).toString('utf8')).toContain('"learner_id"');
    const recipient = (await f.students[0].auth.getUser()).data.user!.id;
    const denials = async () => (await f.database.query('select count(*)::int n from app_private.export_access_events where export_id=$1 and actor_id=$2 and not allowed', [made.export_id, recipient])).rows[0].n as number;
    expect(await denials()).toBe(0);
    const forwarded = await exportHttp(f.students[0], 'GET', `/${made.export_id}/content`);
    expect(forwarded.status).toBe(404);
    expect(forwarded.body.data).toBeUndefined();
    expect(await denials()).toBe(1);
  } finally { await infra.close(); await f.close(); vi.unstubAllEnvs(); }
}, 60000);
