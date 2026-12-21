import { createHash, randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { Pool } from 'pg';
import { afterEach, expect, test, vi } from 'vitest';
import { POST } from '../../src/app/api/v1/[...path]/route';
import { invokeFileCommandWithStatus } from '../../src/modules/files/commands';
import { listReviewCases } from '../../src/modules/payments/queries';
import { parseServerConfig } from '../../src/server/config';
import { createFileContentService, createPrivateObjectStore } from '../../src/server/files';
import { catalogFixtureIds } from '../../tools/catalog-seed';
import { raceBookingCalls } from '../helpers/booking';
import { runFileScan, syntheticPdf } from '../helpers/files';
import { claimedSettledReceipt } from '../helpers/payment-review';
import { paymentFixture } from '../helpers/payments';
import { authClient, loadLocalSupabase } from '../helpers/supabase';

vi.mock('server-only', () => ({}));
afterEach(() => vi.unstubAllEnvs());

type Fixture = Awaited<ReturnType<typeof paymentFixture>>;
const seat = () => paymentFixture({ charge: 'enrollment', isolatedLearners: true });

// Use the actual route, cookie-bound local Auth session, RPC and application error mapping.
async function postAs(client: Fixture['learner'], path: string, fields: Record<string, unknown>) {
  const config = loadLocalSupabase(), origin = 'http://localhost:3000';
  vi.stubEnv('APP_BASE_URL', origin);
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', config.url);
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY', config.publishable_key);
  const session = (await client.auth.getSession()).data.session!;
  const request = new NextRequest(`${origin}/api/v1/${path}`, {
    method: 'POST', headers: { origin, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() }, body: JSON.stringify(fields),
  });
  request.cookies.set(`sb-${new URL(config.url).hostname.split('.')[0]}-auth-token`, `base64-${Buffer.from(JSON.stringify(session)).toString('base64url')}`);
  const response = await POST(request, { params: Promise.resolve({ path: path.split('/') }) });
  return { status: response.status, code: (await response.json()).code };
}

async function approveFee(f: Fixture, enrollment = f.enrollmentId) {
  const id = (await f.database.query('select occurrence_id from app_private.enrollments where id=$1', [enrollment])).rows[0].occurrence_id;
  await f.rpc('approve_tutor_fee', { p_occurrence_id: id, p_tutor_id: f.tutorId, p_fee_minor: 25000, p_currency: 'EGP', p_duration_minutes: 60,
    p_compensation_policy_version_id: catalogFixtureIds.private_pricing, p_target_tier: null, p_purpose: 'initial', p_reason: 'Synthetic exact seat fee', p_expected_version: 1, p_idempotency_key: randomUUID() });
}

async function deniedState(f: Fixture) {
  const state = (await f.database.query(`select e.state, o.state as occurrence, finance_private.finance_charge_balance(c.id) as balance,
    (select count(*)::int from finance_private.payment_allocations where charge_id=c.id) allocations,
    (select count(*)::int from app_private.booking_commitments where occurrence_id=o.id) confirmations
    from finance_private.charges c join app_private.enrollments e on e.id=c.enrollment_id join app_private.occurrences o on o.id=e.occurrence_id where c.id=$1`, [f.chargeId])).rows[0];
  expect(state).toMatchObject({ state: 'held', occurrence: 'forming', balance: { commercial_net_minor: 50000, allocated_cash_minor: 0, receivable_minor: 50000 }, allocations: 0, confirmations: 0 });
  return state;
}

const allocation = (caseId: string, transferId: string, chargeId: string, version = 2) => ({
  p_case_id: caseId, p_transfer_id: transferId, p_evidence_version: 1, p_payment_plan_id: null,
  p_allocations: [{ charge_id: chargeId, amount_minor: 50000 }], p_expected_version: version, p_idempotency_key: randomUUID(),
});
const body = (transfer: string, charge: string, version: number) => ({ transfer_id: transfer, evidence_version: 1, payment_plan_id: null,
  allocations: [{ charge_id: charge, amount_minor: 50000 }], expected_version: version });
const claim = (f: Fixture, id: unknown) => f.rpc('claim_review_case', { p_case_id: id, p_expected_version: 1, p_idempotency_key: randomUUID() }, f.reviewer);
const verifyArgs = (source: Awaited<ReturnType<Fixture['transfer']>>) => ({ p_transfer_id: source.id, p_statement_evidence_id: source.fileId,
  p_external_id: source.externalId, p_settled_at: source.observedAt, p_amount_minor: source.amount, p_currency: 'EGP',
  p_verification_note: 'Independent synthetic account statement', p_expected_version: source.version, p_idempotency_key: randomUUID() });

async function secondSeat(f: Fixture) {
  const occurrence = await f.occurrence(), held = await f.reserve(String(occurrence.occurrence_id));
  const quote = await f.rpc('get_quote', { p_quote_id: held.quote_id }, f.learner);
  await f.rpc('accept_quote', { p_quote_id: held.quote_id, p_quote_hash: quote.quote_hash, p_expected_version: quote.version, p_idempotency_key: randomUUID() }, f.learner);
  const charge = (await f.database.query('select id from finance_private.charges where enrollment_id=$1', [held.enrollment_id])).rows[0].id;
  return { enrollmentId: String(held.enrollment_id), chargeId: String(charge) };
}

async function receiptFor(f: Fixture, target: { enrollmentId: string | null; chargeId: string }, version: string, reference: string) {
  const file = await f.evidence({ purpose: 'payment_receipt', parentType: 'charge', parentId: target.chargeId, chargeId: target.chargeId, uploaderId: f.learnerAccountId, learnerId: f.learnerId });
  const receipt = await f.rpc('submit_receipt', { p_enrollment_id: target.enrollmentId, p_charge_id: target.chargeId, p_file_id: file,
    p_receiving_account_version_id: version, p_channel: 'instapay', p_transferred_amount_minor: 50000, p_currency: 'EGP', p_reference: reference, p_transferred_at: null, p_idempotency_key: randomUUID() }, f.learner);
  const owner = await claim(f, receipt.case_id);
  expect(owner.version).toBe(2);
  return String(receipt.case_id);
}

test('GT-501 GT-1410 both approval roles fail without a receipt and replay leaves one unmatched 50000 cash posting', async () => {
  const f = await seat();
  try {
    await approveFee(f);
    const account = await f.receiving(), transfer = await f.transfer(account.id, 50000, false, false), args = verifyArgs(transfer);
    const verified = await f.rpc('verify_transfer_settlement', args, f.reviewer);
    const before = await deniedState(f);
    for (const actor of [f.reviewer, f.admin]) {
      expect((await actor.rpc('allocate_transfer', allocation(randomUUID(), transfer.id, f.chargeId, 1))).error?.message).toBe('NOT_FOUND');
    }
    expect(await f.rpc('verify_transfer_settlement', args, f.reviewer)).toEqual(verified);
    expect((await f.database.query('select id from app_private.receipts where charge_id=$1', [f.chargeId])).rows).toEqual([]);
    expect((await f.database.query('select account_code,signed_minor::int from finance_private.ledger_lines where transfer_id=$1 order by account_code', [transfer.id])).rows).toEqual([
      { account_code: 'channel_cash', signed_minor: 50000 }, { account_code: 'unapplied_customer_funds', signed_minor: -50000 },
    ]);
    expect((await f.database.query('select finance_private.finance_transfer_balance($1) b', [transfer.id])).rows[0].b).toMatchObject({ gross_settled_minor: 50000, net_allocated_minor: 0, unapplied_signed_minor: 50000, payer_account_id: null });
    expect(await deniedState(f)).toEqual(before);
    // Even an owned source and a live, claimed receipt on another seat cannot substitute for the missing proof.
    const owned = await f.transfer(account.id, 50000);
    const unrelated = await receiptFor(f, await secondSeat(f), account.versionId, owned.externalId);
    for (const actor of [f.reviewer, f.admin]) {
      expect((await actor.rpc('allocate_transfer', allocation(unrelated, owned.id, f.chargeId))).error?.message).toBe('CONSENT_REQUIRED');
    }
    expect(await deniedState(f)).toEqual(before);
  } finally { await f.close(); }
}, 60000);

test('GT-502 staff and unrelated guardian proof fail both direct submission and reuse by the student', async () => {
  const f = await seat(), guardian = await authClient('guardian_b');
  try {
    await approveFee(f);
    const account = await f.receiving(), source = await f.transfer(account.id, 50000), before = await deniedState(f);
    for (const client of [f.reviewer, f.admin, guardian]) {
      const uploaderId = (await client.auth.getUser()).data.user!.id;
      const file = await f.evidence({ purpose: 'payment_receipt', parentType: 'charge', parentId: f.chargeId, learnerId: f.learnerId, chargeId: f.chargeId, uploaderId });
      const fields = { enrollment_id: f.enrollmentId, charge_id: f.chargeId, file_id: file, receiving_account_version_id: account.versionId,
        channel: 'instapay', transferred_amount_minor: 50000, currency: 'EGP', reference: source.externalId, transferred_at: null };
      expect(await postAs(client, 'receipts', fields)).toEqual({ status: 404, code: 'NOT_FOUND' });
      expect(await postAs(f.learner, 'receipts', fields)).toEqual({ status: 409, code: 'EVIDENCE_REQUIRED' });
      expect(await deniedState(f)).toEqual(before);
    }
    expect((await f.database.query('select id from app_private.receipts where charge_id=$1', [f.chargeId])).rows).toEqual([]);
  } finally { await guardian.auth.signOut({ scope: 'local' }); await f.close(); }
}, 60000);

test('GT-503 GT-509 readable evidence cannot settle pending cash or redirect a different receiving account', async () => {
  const f = await seat();
  try {
    await approveFee(f);
    const claimedAccount = await f.receiving(), otherAccount = await f.receiving(), before = await deniedState(f);
    for (const settled of [false, true]) {
      const source = await f.transfer(settled ? otherAccount.id : claimedAccount.id, 50000, settled);
      const caseId = await receiptFor(f, f, claimedAccount.versionId, source.externalId);
      const result = await f.reviewer.rpc('allocate_transfer', allocation(caseId, source.id, f.chargeId));
      expect(result.error?.message).toBe(settled ? 'EVIDENCE_REQUIRED' : 'TRANSFER_UNSETTLED');
      await f.rpc('decide_review_case', { p_case_id: caseId, p_decision: 'needs_information', p_reason: 'Request matching bank evidence from the payer', p_expected_version: 2, p_idempotency_key: randomUUID() }, f.reviewer);
      expect((await f.database.query('select state,resolved_at from app_private.review_cases where id=$1', [caseId])).rows).toEqual([{ state: 'needs_information', resolved_at: null }]);
      expect((await f.database.query('select id from finance_private.payment_allocations where transfer_id=$1', [source.id])).rows).toEqual([]);
      expect(await deniedState(f)).toEqual(before);
    }
  } finally { await f.close(); }
}, 60000);

test('GT-504 GT-1408 two bookings race identical 50000 claims; the loser escalates and only one receives credit', async () => {
  const f = await seat();
  try {
    const seats = [f, await secondSeat(f)], account = await f.receiving(), source = await f.transfer(account.id, 50000);
    const calls = [];
    for (const target of seats) {
      const review = await receiptFor(f, target, account.versionId, source.externalId);
      calls.push({ client: f.reviewer, name: 'allocate_transfer', args: allocation(review, source.id, target.chargeId) });
    }
    const results = await raceBookingCalls(calls);
    expect(results.filter(r => !r.error)).toHaveLength(1);
    const loser = results.findIndex(r => r.error), winner = 1 - loser;
    const conflict = results[loser].error === 'RETRYABLE_CONFLICT' ? (await f.reviewer.rpc('allocate_transfer', calls[loser].args)).error?.message : results[loser].error;
    expect(conflict).toBe('AMOUNT_OUT_OF_RANGE');
    await f.rpc('decide_review_case', { p_case_id: calls[loser].args.p_case_id, p_decision: 'escalated', p_reason: 'Duplicate claim on an already allocated transfer', p_expected_version: 2, p_idempotency_key: randomUUID() }, f.reviewer);
    const ids = calls.map(c => c.args.p_case_id);
    expect((await f.database.query('select state from app_private.review_cases where id=any($1::uuid[]) order by array_position($1::uuid[],id)', [ids])).rows).toEqual(ids.map((_, i) => ({ state: i === winner ? 'resolved' : 'escalated' })));
    expect((await f.database.query('select charge_id,amount_minor::int from finance_private.payment_allocations where transfer_id=$1', [source.id])).rows).toEqual([{ charge_id: seats[winner].chargeId, amount_minor: 50000 }]);
    expect((await f.database.query('select finance_private.finance_transfer_balance($1) b', [source.id])).rows[0].b).toMatchObject({ gross_settled_minor: 50000, net_allocated_minor: 50000, available_minor: 0 });
    for (const [index, target] of seats.entries()) {
      expect((await f.database.query('select finance_private.finance_charge_balance($1) b', [target.chargeId])).rows[0].b).toMatchObject({ allocated_cash_minor: index === winner ? 50000 : 0, receivable_minor: index === winner ? 0 : 50000 });
    }
  } finally { await f.close(); }
}, 60000);

test('GT-1401 GT-505 only the winning CS agent gets workload and simultaneous approvals produce one audited notification', async () => {
  const f = await seat(), second = await authClient('cs_b');
  try {
    await approveFee(f);
    const account = await f.receiving(), source = await f.transfer(account.id, 50000), receipt = await f.receipt(account.versionId, 50000);
    const caseId = String(receipt.case_id), clients = [f.reviewer, second];
    const owners = await Promise.all(clients.map(async client => (await client.auth.getUser()).data.user!.id));
    expect(new Set(owners).size).toBe(2);
    const workload = async () => Promise.all(clients.map(async (client, i) => (await listReviewCases(client, { state: 'claimed', owner_id: owners[i] })).items.filter(row => row.case_id === caseId).length));
    expect(await workload()).toEqual([0, 0]);
    const claims = await raceBookingCalls(clients.map(client => ({ client, name: 'claim_review_case', args: { p_case_id: caseId, p_expected_version: 1, p_idempotency_key: randomUUID() } })));
    const winner = claims.findIndex(r => !r.error);
    expect(claims.filter(r => !r.error)).toHaveLength(1);
    expect(claims[1 - winner].error).toBe('VERSION_CONFLICT');
    expect((await f.database.query('select owner_id,version,claim_expires_at>now() live from app_private.review_cases where id=$1', [caseId])).rows).toEqual([{ owner_id: owners[winner], version: 2, live: true }]);
    expect(await workload()).toEqual(winner === 0 ? [1, 0] : [0, 1]);
    const calls = clients.map(client => ({ client, name: 'allocate_transfer', args: allocation(caseId, source.id, f.chargeId) }));
    const outcomes = await raceBookingCalls(calls);
    expect(outcomes[1 - winner].error).toBe('OWNER_REQUIRED');
    expect(outcomes[winner].error).toBeNull();
    expect(await f.rpc('allocate_transfer', calls[winner].args, clients[winner])).toEqual(outcomes[winner].data);
    expect((await f.database.query(`select r.state, finance_private.finance_charge_balance($2) balance,
      (select count(*)::int from finance_private.payment_allocations where review_case_id=r.id) allocations,
      (select count(*)::int from app_private.audit_events where action='transfer_allocated' and aggregate_id=r.id) audit,
      (select count(*)::int from app_private.outbox_jobs j join app_private.domain_events d on d.id=j.event_id where d.aggregate_id=r.id and d.event_type='transfer_allocated' and j.purpose='notifications.route') notices,
      (select count(*)::int from app_private.booking_commitments b join app_private.enrollments e on e.occurrence_id=b.occurrence_id where e.id=$3 and e.state='confirmed') confirmations
      from app_private.review_cases r where r.id=$1`, [caseId, f.chargeId, f.enrollmentId])).rows[0]).toMatchObject({ state: 'resolved', allocations: 1, audit: 1, notices: 1, confirmations: 1, balance: { allocated_cash_minor: 50000, receivable_minor: 0 } });
  } finally { await second.auth.signOut({ scope: 'local' }); await f.close(); }
}, 60000);

test('GT-1402 an expired claim lease returns no allocation and keeps the owner, proof version and balances', async () => {
  const f = await seat();
  try {
    const { caseId, approval } = await claimedSettledReceipt(f);
    expect((await f.database.query("update app_private.review_cases set claim_expires_at=now()-interval '1 second' where id=$1", [caseId])).rowCount).toBe(1);
    const snapshot = async () => (await f.database.query(`select state,owner_id,version,current_evidence_version,claim_expires_at<=now() expired,
      (select count(*)::int from finance_private.payment_allocations where review_case_id=c.id) allocations,
      finance_private.finance_transfer_balance($2) b from app_private.review_cases c where c.id=$1`, [caseId, approval.p_transfer_id])).rows[0];
    const current = await snapshot(), booking = await deniedState(f);
    expect(current).toMatchObject({ state: 'claimed', owner_id: (await f.reviewer.auth.getUser()).data.user!.id, version: approval.p_expected_version, current_evidence_version: 1, expired: true, allocations: 0, b: { available_minor: 50000, net_allocated_minor: 0 } });
    // An assigned review that timed out is a workflow conflict, not permission to post.
    expect(await postAs(f.reviewer, `review-cases/${caseId}/allocate`, body(approval.p_transfer_id, f.chargeId, Number(approval.p_expected_version)))).toEqual({ status: 409, code: 'STATE_CONFLICT' });
    expect(await snapshot()).toEqual(current);
    expect(await deniedState(f)).toEqual(booking);
  } finally { await f.close(); }
}, 60000);

test('GT-1402 admin authority survives CS expiry but never bypasses the expected version', async () => {
  const f = await seat();
  try {
    const { caseId, approval } = await claimedSettledReceipt(f);
    const renewed = await f.rpc('renew_review_claim', { p_case_id: caseId, p_expected_version: approval.p_expected_version,
      p_idempotency_key: randomUUID() }, f.reviewer);
    await f.database.query("update app_private.review_cases set claim_expires_at=now()-interval '1 second' where id=$1", [caseId]);
    const snapshot = async () => (await f.database.query(`select owner_id,version,current_evidence_version,claim_expires_at<=now() expired,
      (select count(*)::int from finance_private.payment_allocations where review_case_id=c.id) allocations,
      finance_private.finance_transfer_balance($2) b from app_private.review_cases c where c.id=$1`, [caseId, approval.p_transfer_id])).rows[0];
    const before = await snapshot();
    expect(before).toMatchObject({ expired: true, version: renewed.version, allocations: 0, b: { available_minor: 50000 } });
    expect(await postAs(f.admin, `review-cases/${caseId}/allocate`, body(approval.p_transfer_id, f.chargeId, approval.p_expected_version)))
      .toEqual({ status: 409, code: 'VERSION_CONFLICT' });
    expect(await snapshot()).toEqual(before);
    const current = { ...approval, p_expected_version: renewed.version };
    const result = await f.rpc('allocate_transfer', current, f.admin);
    expect(result.allocation_ids).toHaveLength(1);
    expect(await f.rpc('allocate_transfer', current, f.admin)).toEqual(result);
    expect(await snapshot()).toMatchObject({ allocations: 1, b: { available_minor: 0, net_allocated_minor: 50000 } });
  } finally { await f.close(); }
}, 60000);

test('GT-1402 a stale resolver gets HTTP 409 without changing the renewed owner, proof or balances', async () => {
  const f = await seat();
  try {
    const { caseId, approval } = await claimedSettledReceipt(f);
    const renewed = await f.rpc('renew_review_claim', { p_case_id: caseId, p_expected_version: approval.p_expected_version, p_idempotency_key: randomUUID() }, f.reviewer);
    const snapshot = async () => (await f.database.query(`select state,owner_id,version,current_evidence_version,claim_expires_at,finance_private.finance_transfer_balance($2) b from app_private.review_cases where id=$1`, [caseId, approval.p_transfer_id])).rows[0];
    const current = await snapshot(), booking = await deniedState(f);
    expect(current).toMatchObject({ state: 'claimed', owner_id: (await f.reviewer.auth.getUser()).data.user!.id, version: renewed.version, current_evidence_version: 1, b: { available_minor: 50000 } });
    expect(renewed.version).toBe(approval.p_expected_version + 1);
    expect(await postAs(f.reviewer, `review-cases/${caseId}/allocate`, body(approval.p_transfer_id, f.chargeId, approval.p_expected_version))).toEqual({ status: 409, code: 'VERSION_CONFLICT' });
    expect(await snapshot()).toEqual(current);
    expect(await deniedState(f)).toEqual(booking);
  } finally { await f.close(); }
}, 60000);

test('GT-1404 a pending or quarantined rescan blocks CS and Admin approval and download of stored proof', async () => {
  const f = await seat(), config = loadLocalSupabase(), worker = new Pool({ connectionString: config.worker_database_url });
  try {
    const server = parseServerConfig({ APP_ENV: 'test', NEXT_PUBLIC_SUPABASE_URL: config.url, NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: config.publishable_key, SUPABASE_SECRET_KEY: config.secret_key });
    const content = createFileContentService(worker, server, createPrivateObjectStore(server));
    await approveFee(f);
    const account = await f.receiving(), source = await f.transfer(account.id, 50000);
    const checksum = createHash('sha256').update(syntheticPdf).digest('hex');
    const upload = await invokeFileCommandWithStatus(f.learner, 'create_file_upload', { p_purpose: 'receipt', p_parent_id: f.chargeId, p_evidence_action: 'submit_receipt',
      p_filename: 'synthetic.pdf', p_declared_type: 'application/pdf', p_size_bytes: syntheticPdf.length, p_checksum_sha256: checksum, p_idempotency_key: randomUUID() });
    const file = upload.data.file_id;
    await content.upload(f.learner, file, syntheticPdf);
    const finalized = await invokeFileCommandWithStatus(f.learner, 'finalize_file_upload', { p_file_id: file, p_checksum_sha256: checksum, p_idempotency_key: randomUUID() });
    await runFileScan(finalized.data.scan_job_id);
    const receipt = await f.rpc('submit_receipt', { p_enrollment_id: f.enrollmentId, p_charge_id: f.chargeId, p_file_id: file, p_receiving_account_version_id: account.versionId,
      p_channel: 'instapay', p_transferred_amount_minor: 50000, p_currency: 'EGP', p_reference: source.externalId, p_transferred_at: null, p_idempotency_key: randomUUID() }, f.learner);
    const owner = await claim(f, receipt.case_id), before = await deniedState(f);
    expect((await f.learner.rpc('authorize_file_content', { p_file_id: file, p_operation: 'download' })).error).toBeNull();
    // Change only the current safety decision on this stored fixture after the customer submitted it.
    for (const state of ['pending', 'quarantined']) {
      expect((await f.database.query("update app_private.file_access_states set scan_state=$2,integration_state='verification_required' where file_id=$1", [file, state])).rowCount).toBe(1);
      for (const actor of [f.reviewer, f.admin]) {
        expect(await postAs(actor, `review-cases/${receipt.case_id}/allocate`, body(source.id, f.chargeId, Number(owner.version)))).toEqual({ status: 422, code: 'FILE_REJECTED' });
        await expect(content.download(actor, file)).rejects.toThrow('NOT_FOUND');
      }
      await expect(content.download(f.learner, file)).rejects.toThrow('NOT_FOUND');
      expect(await deniedState(f)).toEqual(before);
      expect((await f.database.query('select finance_private.finance_transfer_balance($1) b', [source.id])).rows[0].b).toMatchObject({ available_minor: 50000, net_allocated_minor: 0 });
    }
  } finally { await worker.end(); await f.close(); }
}, 60000);

test('GT-804 queued payment evidence survives unavailable verification and recovers exactly once per seat', async () => {
  const f = await seat();
  try {
    const targets = [f, await secondSeat(f)], account = await f.receiving();
    const queue: { verify: ReturnType<typeof verifyArgs>; request: ReturnType<typeof allocation> }[] = [];
    for (const target of targets) {
      await approveFee(f, target.enrollmentId);
      const incoming = await f.transfer(account.id, 50000, false, true);
      const caseId = await receiptFor(f, target, account.versionId, incoming.externalId);
      const request = allocation(caseId, incoming.id, target.chargeId);
      const verify = verifyArgs(incoming);
      // Manual verification is the provider boundary: its independent statement is unavailable.
      expect((await f.reviewer.rpc('verify_transfer_settlement', { ...verify, p_statement_evidence_id: randomUUID() })).error?.message).toBe('EVIDENCE_REQUIRED');
      expect((await f.reviewer.rpc('allocate_transfer', request)).error?.message).toBe('TRANSFER_UNSETTLED');
      queue.push({ verify, request });
    }
    const snapshot = async () => (await f.database.query(`select t.state transfer, r.state review, e.state seat,
      (select count(*)::int from finance_private.transfer_settlements where transfer_id=t.id) settlements,
      (select count(*)::int from finance_private.payment_allocations where transfer_id=t.id) allocations,
      (select count(*)::int from app_private.booking_commitments where occurrence_id=e.occurrence_id) confirmations,
      (select count(*)::int from app_private.domain_events where aggregate_id=r.id and event_type='transfer_allocated') events
      from unnest($1::uuid[], $2::uuid[]) as x(transfer_id, case_id) join finance_private.incoming_transfers t on t.id=x.transfer_id
      join app_private.review_cases r on r.id=x.case_id join app_private.receipts p on p.id=r.receipt_id join app_private.enrollments e on e.id=p.enrollment_id`,
    [queue.map(x => x.request.p_transfer_id), queue.map(x => x.request.p_case_id)])).rows;
    expect(await snapshot()).toEqual(Array(2).fill({ transfer: 'pending', review: 'claimed', seat: 'held', settlements: 0, allocations: 0, confirmations: 0, events: 0 }));
    const resumed = await authClient('cs_a');
    try {
      for (const { verify, request } of queue) {
        const settled = await f.rpc('verify_transfer_settlement', verify, resumed);
        expect(await f.rpc('verify_transfer_settlement', verify, resumed)).toEqual(settled);
        const allocated = await f.rpc('allocate_transfer', request, resumed);
        expect(await f.rpc('allocate_transfer', request, resumed)).toEqual(allocated);
      }
    } finally { await resumed.auth.signOut({ scope: 'local' }); }
    expect(await snapshot()).toEqual(Array(2).fill({ transfer: 'settled', review: 'resolved', seat: 'confirmed', settlements: 1, allocations: 1, confirmations: 1, events: 1 }));
  } finally { await f.close(); }
}, 60000);
