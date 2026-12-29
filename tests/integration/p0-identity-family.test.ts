import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { paymentFixture } from '../helpers/payments';
import { groupCompletionFixture } from '../helpers/group-completion';
import { exportInfrastructure, renderExport } from '../helpers/exports';
import { runFileScan, syntheticPdf } from '../helpers/files';
import { loadLocalSupabase } from '../helpers/supabase';
import { catalogFixtureIds } from '../../tools/catalog-seed';
import { listMyBookingLearners } from '../../src/modules/booking/queries';
import { listFiles } from '../../src/modules/files/queries';
import { invokeFileCommandWithStatus } from '../../src/modules/files/commands';
import { exportSchemas } from '../../src/modules/crm/exports';
import { parseServerConfig } from '../../src/server/config';
import { createFileContentService } from '../../src/server/files';
import { createLocalEmailAdapter } from '../../src/server/providers/email';
import { createFakeWhatsAppAdapter } from '../../src/server/providers/whatsapp';
import { claimJobs } from '../../src/worker/claims';
import { executeLeasedJob } from '../../src/worker/execute';
import { whatsappSendHandler } from '../../src/worker/whatsapp';
import { notificationRouteHandler, notificationSendHandler } from '../../src/worker/notifications';
import { payrollTools } from '../helpers/payroll';
import scenarios from '../../fixtures/domain-scenarios.json';

vi.mock('server-only', () => ({}));
type Fixture = Awaited<ReturnType<typeof paymentFixture>>;
type Client = Fixture['learner'];

async function link(f: Fixture, student: number, guardian: number) {
  const contact = (await f.database.query('select id from app_private.verified_contacts where account_id=$1 and revoked_at is null', [f.learnerActors[guardian].id])).rows[0].id;
  const invitation = await f.rpc('create_guardian_invitation', { p_contact_id: contact,
    p_scopes: ['profile', 'booking', 'materials', 'payments', 'notifications'],
    p_expires_at: new Date(Date.now() + 3600000).toISOString(), p_idempotency_key: randomUUID() }, f.students[student]);
  const event = await f.database.query("select payload from app_private.domain_events where aggregate_id=$1 and event_type='guardian_invitation_created'", [invitation.invitation_id]);
  const args = { p_invitation_id: invitation.invitation_id, p_single_use_token: event.rows[0].payload.single_use_token, p_expected_version: 1, p_idempotency_key: randomUUID() };
  const accepted = await f.rpc('accept_guardian_invitation', args, f.students[guardian]);
  return { id: accepted.guardian_link_id, args };
}

function declaration(parent: string, purpose: 'receipt' | 'private_preparation') {
  return { p_purpose: purpose, p_parent_id: parent, p_filename: `${purpose}.pdf`, p_declared_type: 'application/pdf',
    p_size_bytes: syntheticPdf.length, p_checksum_sha256: createHash('sha256').update(syntheticPdf).digest('hex'),
    p_evidence_action: purpose === 'receipt' ? 'submit_receipt' : null, p_idempotency_key: randomUUID() };
}

function infrastructure() {
  const infra = exportInfrastructure(), local = loadLocalSupabase();
  const server = parseServerConfig({ APP_ENV: 'test', NEXT_PUBLIC_SUPABASE_URL: local.url,
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: local.publishable_key, SUPABASE_SECRET_KEY: local.secret_key });
  const content = createFileContentService(infra.worker, server, infra.store);
  async function upload(client: Client, input: ReturnType<typeof declaration>) {
    const file = await invokeFileCommandWithStatus(client, 'create_file_upload', input);
    const id = file.data.file_id;
    await content.upload(client, id, syntheticPdf);
    const done = await invokeFileCommandWithStatus(client, 'finalize_file_upload', { p_file_id: id, p_checksum_sha256: input.p_checksum_sha256, p_idempotency_key: randomUUID() });
    expect(await runFileScan(done.data.scan_job_id)).toBe('completed');
    return id;
  }
  return { ...infra, content, upload };
}

test('GT-101 GT-102 GT-103 GT-104 guardian searches, direct links, payments and private files respect each sibling consent', async () => {
  const f = await paymentFixture({ isolatedLearners: true }), infra = infrastructure();
  try {
    const [a, b, guardian, other] = f.students;
    const first = await link(f, 0, 2);
    const forwarded = await other.rpc('accept_guardian_invitation', { ...first.args, p_idempotency_key: randomUUID() });
    expect(forwarded.error?.message).toMatch(/NOT_FOUND|VERSION_CONFLICT|STATE_CONFLICT/);
    expect((await f.rpc('get_my_account', {}, other)).roles).toEqual(['student']);
    await link(f, 1, 2);
    await link(f, 1, 3);
    const search = await listMyBookingLearners(other);
    expect(search.next_cursor).toBeNull();
    expect(search.items.map(row => row.learner_id)).toContain(f.learners[1]);
    expect(search.items.map(row => row.learner_id)).not.toContain(f.learners[0]);
    const target = await f.rpc('get_learner_summary', { p_learner_id: f.learners[0] }, a);
    expect((await other.rpc('list_booking_learners', { p_q: target.display_name })).error?.message).toBe('FORBIDDEN');
    const group = await f.occurrence('group');
    const seats: string[] = [], charges: string[] = [];
    for (const learner of f.learners.slice(0, 2)) {
      const seat = await f.rpc('reserve_enrollment', { p_occurrence_id: group.occurrence_id, p_learner_id: learner, p_idempotency_key: randomUUID() }, guardian);
      const quote = await f.rpc('get_quote', { p_quote_id: seat.quote_id }, guardian);
      await f.rpc('accept_quote', { p_quote_id: seat.quote_id, p_quote_hash: quote.quote_hash, p_expected_version: quote.version, p_idempotency_key: randomUUID() }, guardian);
      const charge = await f.database.query(`select e.learner_id, e.booker_account_id, c.id, c.responsible_account_id
        from app_private.enrollments e join finance_private.charges c on c.enrollment_id=e.id where e.id=$1`, [seat.enrollment_id]);
      expect(charge.rows).toEqual([{ learner_id: learner, booker_account_id: f.learnerActors[2].id, id: expect.any(String), responsible_account_id: f.learnerActors[2].id }]);
      seats.push(String(seat.enrollment_id));
      charges.push(charge.rows[0].id);
    }
    expect(seats[0]).not.toBe(seats[1]);
    expect(charges[0]).not.toBe(charges[1]);
    const material = await infra.upload(guardian, declaration(seats[0], 'private_preparation'));
    const receipt = await infra.upload(guardian, declaration(charges[0], 'receipt'));
    for (const client of [guardian, a]) expect((await listFiles(client, { enrollment_id: seats[0] })).items.map(row => row.file_id)).toEqual([material]);
    for (const client of [guardian, b]) expect((await listFiles(client, { enrollment_id: seats[1] })).items).toEqual([]);
    expect((await f.rpc('list_receipt_files', { p_charge_id: charges[0] }, guardian)).items).toEqual([expect.objectContaining({ file_id: receipt })]);
    expect((await f.rpc('list_receipt_files', { p_charge_id: charges[1] }, guardian)).items).toEqual([]);
    for (const [method, args] of [
      ['get_learner_summary', { p_learner_id: f.learners[0] }], ['get_enrollment', { p_enrollment_id: seats[0] }],
      ['get_file', { p_file_id: material }], ['get_file', { p_file_id: receipt }], ['create_file_upload', declaration(charges[0], 'receipt')],
    ] as const) {
      const denied = await other.rpc(method, args);
      expect(denied.data).toBeNull();
      expect(denied.error?.message).toBe('NOT_FOUND');
    }
    const made = await f.rpc('request_export', { p_kind: 'own_account', p_filters: { learner_ids: [f.learners[0]] }, p_columns: [...exportSchemas.own_account], p_as_of: new Date().toISOString(), p_idempotency_key: randomUUID() }, guardian);
    expect(await renderExport(f.database, String(made.job_id))).toBe('completed');
    expect(Buffer.from(await infra.download.download(guardian, String(made.export_id))).toString()).toContain(seats[0]);
    const booking = (await f.database.query(`select j.id, e.id as event_id from app_private.outbox_jobs j
      join app_private.domain_events e on e.id=j.event_id
      where e.aggregate_id=$1 and e.event_type='booking_reserve_enrollment' and j.purpose='notifications.route'`, [seats[0]])).rows[0];
    expect(booking?.id).toEqual(expect.any(String));
    async function claim(purpose: string, id: string) {
      await f.database.query('begin');
      try {
        await f.database.query('select id from app_private.outbox_jobs where purpose=$1 and id<>$2 for update', [purpose, id]);
        const [job] = await claimJobs(infra.worker, purpose, 1, 60);
        expect(job.id).toBe(id);
        return job;
      } finally { await f.database.query('rollback'); }
    }
    expect(await executeLeasedJob(infra.worker, await claim('notifications.route', booking.id), notificationRouteHandler(infra.worker))).toBe('completed');
    const queued = (await f.database.query(`select d.id, j.id as job_id from app_private.notification_deliveries d
      join app_private.domain_events e on e.aggregate_id=d.id and e.event_type='notification_dispatch'
      join app_private.outbox_jobs j on j.event_id=e.id and j.purpose='notifications.send' and j.state='pending'
      where d.event_id=$1 and d.recipient_account_id=$2 and d.channel='email' and d.state='queued'`, [booking.event_id, f.learnerActors[2].id])).rows;
    expect(queued).toHaveLength(1);
    await f.rpc('revoke_guardian_link', { p_guardian_link_id: first.id, p_expected_version: 1, p_reason: 'Withdraw family access', p_idempotency_key: randomUUID() }, a);
    const inbox = await mkdtemp(join(tmpdir(), 'git-tutor-revoke-'));
    try {
      const handler = notificationSendHandler(infra.worker, () => createLocalEmailAdapter(inbox, true), 'http://127.0.0.1:3000');
      expect(await executeLeasedJob(infra.worker, await claim('notifications.send', queued[0].job_id), handler)).toBe('completed');
      expect((await f.database.query('select state, safe_error_code from app_private.notification_deliveries where id=$1', [queued[0].id])).rows).toEqual([{ state: 'suppressed', safe_error_code: 'CURRENT_AUTHORITY_REQUIRED' }]);
      expect(await readdir(inbox)).toEqual([]);
    } finally { await rm(inbox, { recursive: true, force: true }); }
    expect(JSON.stringify(await f.rpc('list_my_notifications', { p_limit: 100 }, guardian))).not.toContain(booking.event_id);
    await expect(infra.download.download(guardian, String(made.export_id))).rejects.toThrow('NOT_FOUND');
    for (const file of [material, receipt]) await expect(infra.content.download(guardian, file)).rejects.toThrow('NOT_FOUND');
    expect((await guardian.rpc('create_file_upload', declaration(charges[0], 'receipt'))).error?.message).toBe('NOT_FOUND');
    expect((await f.rpc('get_enrollment', { p_enrollment_id: seats[1] }, guardian)).enrollment_id).toBe(seats[1]);
    expect((await f.rpc('create_file_upload', declaration(charges[1], 'receipt'), guardian)).file_id).toBeTruthy();
  } finally { await infra.close(); await f.close(); }
}, 120000);

test('GT-104 expired and replayed invitations confer no second guardian relationship', async () => {
  const f = await paymentFixture({ isolatedLearners: true });
  try {
    const [student, guardian] = f.students;
    const contact = (await f.database.query('select id from app_private.verified_contacts where account_id=$1 and revoked_at is null', [f.learnerActors[1].id])).rows[0].id;
    const invite = async () => {
      const invitation = await f.rpc('create_guardian_invitation', { p_contact_id: contact,
        p_scopes: ['profile', 'booking', 'materials', 'payments', 'notifications'],
        p_expires_at: new Date(Date.now() + 3600000).toISOString(), p_idempotency_key: randomUUID() }, student);
      const event = await f.database.query("select payload from app_private.domain_events where aggregate_id=$1 and event_type='guardian_invitation_created'", [invitation.invitation_id]);
      return { id: String(invitation.invitation_id), token: String(event.rows[0].payload.single_use_token) };
    };
    const expired = await invite();
    await f.database.query("update app_private.guardian_invitations set expires_at=now()-interval '1 second' where id=$1", [expired.id]);
    const late = await guardian.rpc('accept_guardian_invitation', { p_invitation_id: expired.id, p_single_use_token: expired.token, p_expected_version: 1, p_idempotency_key: randomUUID() });
    expect(late.data).toBeNull();
    expect(late.error?.message).toBe('NOT_FOUND');
    expect((await f.database.query('select count(*)::int as links from app_private.guardian_links where invitation_id=$1', [expired.id])).rows[0].links).toBe(0);
    expect((await f.rpc('get_my_account', {}, guardian)).roles).toEqual(['student']);
    expect((await guardian.rpc('get_learner_summary', { p_learner_id: f.learners[0] })).error?.message).toBe('NOT_FOUND');
    const current = await invite();
    const args = { p_invitation_id: current.id, p_single_use_token: current.token, p_expected_version: 1, p_idempotency_key: randomUUID() };
    const accepted = await f.rpc('accept_guardian_invitation', args, guardian);
    expect(accepted.guardian_link_id).toEqual(expect.any(String));
    const replay = await guardian.rpc('accept_guardian_invitation', { ...args, p_idempotency_key: randomUUID() });
    expect(replay.data).toBeNull();
    expect(replay.error?.message).toMatch(/VERSION_CONFLICT|STATE_CONFLICT/);
    const links = await f.database.query('select id from app_private.guardian_links where invitation_id=$1 and revoked_at is null', [current.id]);
    expect(links.rows).toHaveLength(1);
    const account = await f.rpc('get_my_account', {}, guardian);
    expect(account.roles).toContain('guardian');
    // Own learner union the one accepted link, ordered by id. Expired and replayed invitations add no third id.
    expect(account.authorized_learner_ids).toEqual([f.learners[0], f.learners[1]].sort());
  } finally { await f.close(); }
}, 60000);

test('GT-105 a confirmed group member cannot read a peer receipt, attachment, seat or attendance note', async () => {
  const f = await groupCompletionFixture({ isolatedLearners: true }), infra = infrastructure();
  try {
    const [owner, peer] = f.students;
    const receipts = await f.database.query(`select r.id, c.enrollment_id from app_private.receipts r
      join finance_private.charges c on c.id=r.charge_id where c.enrollment_id=any($1::uuid[])`, [f.seats.slice(0, 2)]);
    expect(receipts.rows).toHaveLength(2);
    const receipt = receipts.rows.find(row => row.enrollment_id === f.seats[0]).id;
    expect((await f.rpc('get_my_payment', { p_payment_id: receipt }, owner)).receipt).toMatchObject({ receipt_id: receipt });
    const file = await infra.upload(owner, declaration(f.seats[0], 'private_preparation'));
    expect(Buffer.from((await infra.content.download(owner, file)).bytes)).toEqual(syntheticPdf);
    const start = await f.rpc('start_occurrence', { p_occurrence_id: f.occurrenceId, p_actual_start_at: f.actualStart, p_expected_version: 2, p_idempotency_key: randomUUID() }, f.tutor);
    const note = 'Synthetic private attendance note for seat A';
    await f.rpc('record_attendance', { p_occurrence_id: f.occurrenceId, p_actual_start_at: f.actualStart, p_actual_end_at: f.actualEnd,
      p_entries: f.seats.map((enrollment_id, index) => ({ enrollment_id, attendance: 'present', attended_seconds: 3600, reason: index === 0 ? note : null })),
      p_expected_version: start.version, p_idempotency_key: randomUUID() }, f.tutor);
    const delivery = { p_occurrence_id: f.occurrenceId, p_view: 'tutor' };
    expect((await f.rpc('get_occurrence_delivery', delivery, f.tutor)).roster).toContainEqual(expect.objectContaining({ enrollment_id: f.seats[0], reason: note }));
    for (const [name, args] of [['get_my_payment', { p_payment_id: receipt }], ['get_file', { p_file_id: file }],
      ['get_enrollment', { p_enrollment_id: f.seats[0] }], ['get_occurrence_delivery', delivery]] as const) {
      const denied = await peer.rpc(name, args);
      expect(denied.data).toBeNull();
      expect(denied.error?.message).toMatch(/NOT_FOUND|FORBIDDEN/);
    }
    await expect(infra.content.download(peer, file)).rejects.toThrow('NOT_FOUND');
    const own = await f.rpc('get_enrollment', { p_enrollment_id: f.seats[1] }, peer);
    expect(own.enrollment_id).toBe(f.seats[1]);
    for (const value of [note, receipt, file, f.seats[0]]) expect(JSON.stringify(own)).not.toContain(value);
  } finally { await infra.close(); await f.close(); }
}, 120000);

test('GT-1213 learner and guardian cannot expand or mutate private financial records or impersonate an administrator', async () => {
  const f = await paymentFixture({ isolatedLearners: true });
  try {
    await link(f, 0, 2);
    const seat = await f.hold();
    const privateTables = ['pricing_compensation', 'charges', 'tutor_fee_agreements', 'ledger_lines', 'payout_destinations'];
    const grants = await f.database.query(`select relname from pg_class where relnamespace='finance_private'::regnamespace and relname=any($1::text[])
      and not has_table_privilege('authenticated',oid,'select,insert,update,delete')`, [privateTables]);
    expect(grants.rows.map(row => row.relname).sort()).toEqual(privateTables.sort());
    for (const index of [0, 2]) {
      const client = f.students[index];
      const me = await f.rpc('get_my_account', {}, client);
      expect(me.account_id).toBe(f.learnerActors[index].id);
      expect(me.roles).toContain(index === 0 ? 'student' : 'guardian');
      expect((await f.rpc('get_quote', { p_quote_id: seat.quoteId }, client)).learner_id).toBe(f.learnerId);
      for (const table of privateTables) {
        const read = await client.schema('finance_private').from(table).select('*');
        expect(read.data).toBeNull();
        expect(read.error?.code).toMatch(/PGRST106|42501/);
      }
      const expansion = await client.from('offers').select('*,pricing_compensation(*)');
      expect(expansion.data).toBeNull();
      expect(expansion.error?.code).toMatch(/PGRST200|PGRST205|42501|42P01/);
      for (const [name, args] of [['list_pricing_versions', {}], ['list_admin_fee_agreements', { p_occurrence_id: seat.occurrenceId }],
        ['grant_staff_role', { p_account_id: me.account_id, p_role: 'admin', p_reason: 'Untrusted role request', p_idempotency_key: randomUUID() }]] as const) {
        const denied = await client.rpc(name, args);
        expect(denied.data).toBeNull();
        expect(denied.error?.message).toBe('FORBIDDEN');
      }
      for (const extra of [{ p_actor_id: f.adminId }, { p_fee_minor: 62500 }, { p_settlement_status: 'settled' }]) {
        const forged = await client.rpc('reserve_enrollment', { p_occurrence_id: seat.occurrenceId, p_learner_id: f.learnerId, p_idempotency_key: randomUUID(), ...extra });
        expect(forged.data).toBeNull();
        expect(forged.error?.code).toBe('PGRST202');
      }
      expect(await f.rpc('get_my_account', {}, client)).toEqual(me);
    }
  } finally { await f.close(); }
}, 60000);

const privacy = scenarios.scenarios.find(row => row.id === 'SCN-CUSTOMER-PRIVACY')!;
const markers = privacy.private_record!;
const forbidden = new RegExp([...privacy.forbidden_key_patterns!, 'fee_minor', 'encrypted_identifier', 'private_fee_rule', 'object_key', 'lease_token', 'internal_compensation'].join('|'), 'i');
function customerText(value: string) {
  // Layout CSS uses margin; a fee or field named margin anywhere else still matches.
  return value.replace(/style\s*=\s*(["'])[\s\S]*?\1/gi, attrs => attrs.replace(/margin(?:-(?:top|right|bottom|left))?\s*:[^;"']*/gi, ''));
}
function checkCustomer(value: unknown, surface: string) {
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      expect(key, surface).not.toMatch(forbidden);
      checkCustomer(child, `${surface}.${key}`);
    }
  } else if (typeof value === 'string') {
    expect(customerText(value), surface).not.toMatch(forbidden);
    for (const marker of [markers.internal_note, markers.payout_destination, markers.provider_credential]) expect(value, surface).not.toContain(marker);
  }
}

test('GT-1212 authenticated family projections, documents, metadata and dispatched messages exclude private canaries', async () => {
  const f = await paymentFixture({ isolatedLearners: true, groupTargetSize: 3 }), infra = infrastructure();
  const directory = await mkdtemp(join(tmpdir(), 'git-tutor-privacy-'));
  const payroll = await payrollTools(f);
  const { worker } = infra;
  async function claim(purpose: string, id: string) {
    await f.database.query('begin');
    try {
      await f.database.query('select id from app_private.outbox_jobs where purpose=$1 and id<>$2 for update', [purpose, id]);
      const [job] = await claimJobs(worker, purpose, 1, 60);
      expect(job.id).toBe(id);
      return job;
    } finally { await f.database.query('rollback'); }
  }
  try {
    await link(f, 0, 2);
    const hold = await f.hold();
    const version = (await f.database.query('select version from app_private.occurrences where id=$1', [hold.occurrenceId])).rows[0].version;
    const fee = await f.rpc('approve_tutor_fee', { p_occurrence_id: hold.occurrenceId, p_tutor_id: f.tutorId, p_fee_minor: 62500,
      p_currency: 'EGP', p_duration_minutes: 60, p_compensation_policy_version_id: catalogFixtureIds.group_pricing, p_target_tier: 3,
      p_purpose: 'initial', p_reason: markers.internal_note, p_expected_version: version, p_idempotency_key: randomUUID() });
    await f.rpc('set_tutor_payout_methods', { p_tutor_id: f.tutorId, p_channels: ['instapay'], p_expected_version: 1, p_idempotency_key: randomUUID() });
    const privateDestination = await payroll.transport(f.tutor).submit(await payroll.actor(f.tutor), { p_channel: 'instapay',
      p_identifier: `synthetic-${randomUUID()}@instapay`, p_payee_name: markers.payout_destination, p_idempotency_key: randomUUID() });
    const privateId = (privateDestination.data as { destination_id: string }).destination_id;
    const receiving = await f.receiving();
    const receiptFile = await infra.upload(f.learner, declaration(f.chargeId, 'receipt'));
    const receipt = await f.rpc('submit_receipt', { p_enrollment_id: null, p_charge_id: f.chargeId, p_file_id: receiptFile,
      p_receiving_account_version_id: receiving.versionId, p_channel: 'instapay', p_transferred_amount_minor: 50000,
      p_currency: 'EGP', p_reference: 'Synthetic family receipt', p_transferred_at: null, p_idempotency_key: randomUUID() }, f.learner);
    const booking = (await f.database.query(`select j.id,e.id event_id from app_private.outbox_jobs j join app_private.domain_events e on e.id=j.event_id
      where e.aggregate_id=$1 and e.event_type='booking_reserve_enrollment' and j.purpose='notifications.route'`, [hold.enrollmentId])).rows[0];
    // Deliberately adjacent private records; the token is the synthetic scenario marker, not a credential.
    const marked = await f.database.query(`insert into app_private.audit_events(actor_account_id,command_id,action,aggregate_id,details)
      select $1,gen_random_uuid(),'synthetic_privacy_canary',id,$2 from unnest($3::uuid[]) as rows(id) returning details`,
      [f.adminId, markers, [f.tutorId, f.offerId, f.purchaseId, hold.quoteId, hold.occurrenceId, hold.enrollmentId, receipt.receipt_id, receiptFile, booking.event_id]]);
    expect(marked.rows).toHaveLength(9);
    expect(marked.rows[0].details).toEqual(markers);
    const controls = await f.database.query(`select a.fee_minor::int, d.payee_name from finance_private.tutor_fee_agreements a
      join finance_private.payout_destinations d on d.tutor_id=a.tutor_id where a.id=$1 and d.id=$2`, [fee.fee_agreement_id, privateId]);
    expect(controls.rows).toEqual([{ fee_minor: 62500, payee_name: markers.payout_destination }]);
    expect(await executeLeasedJob(worker, await claim('notifications.route', booking.id), notificationRouteHandler(worker))).toBe('completed');
    const inbox = join(directory, 'email');
    const handler = notificationSendHandler(worker, () => createLocalEmailAdapter(inbox, true), 'http://localhost:3000');
    for (const index of [0, 2]) {
      const client = f.students[index];
      const account = f.learnerActors[index];
      const responses = {
        catalog: await f.rpc('list_public_offers', { p_offer_id: f.offerId }, client),
        profile: await f.rpc('get_public_tutor', { p_tutor_id: f.tutorId }, client),
        dashboard: await f.rpc('get_workspace_operations', { p_workspace: 'learn' }, client),
        account: await f.rpc('get_my_account', {}, client),
        booking: await f.rpc('get_quote', { p_quote_id: hold.quoteId }, client),
        session: await f.rpc('get_enrollment', { p_enrollment_id: hold.enrollmentId }, client),
        package: await f.rpc('get_my_package', { p_package_id: f.purchaseId }, client),
        payment: await f.rpc('get_my_payment', { p_payment_id: receipt.receipt_id }, client),
        notices: await f.rpc('list_my_notifications', { p_limit: 100 }, client),
      };
      expect(responses.catalog.items).toEqual([expect.objectContaining({ offer_id: f.offerId })]);
      expect(responses.account.authorized_learner_ids).toContain(f.learnerId);
      expect(responses.profile.tutor_id).toBe(f.tutorId);
      expect(responses.booking.customer_price_minor).toBe(55000);
      expect(responses.session.enrollment_id).toBe(hold.enrollmentId);
      expect(responses.package.package).toMatchObject({ package_purchase_id: f.purchaseId, title: 'Calculus package', learner: { learner_id: f.learnerId } });
      expect(responses.payment.receipt).toMatchObject({ receipt_id: receipt.receipt_id });
      expect(responses.notices.items).toContainEqual(expect.objectContaining({ event_id: booking.event_id }));
      checkCustomer(responses, `account-${index}`);
      for (const privateValue of [privateId, fee.fee_agreement_id, f.actor.email]) expect(JSON.stringify(responses)).not.toContain(String(privateValue));
      const analytics = await client.rpc('list_analytics_inquiries', { p_learner_id: f.learnerId });
      expect(analytics.data).toBeNull();
      expect(analytics.error?.message).toBe('FORBIDDEN');
      checkCustomer(analytics.error, 'analytics denial');
      const exported = await f.rpc('request_export', { p_kind: 'own_account', p_filters: { learner_ids: [f.learnerId] },
        p_columns: [...exportSchemas.own_account], p_as_of: new Date().toISOString(), p_idempotency_key: randomUUID() }, client);
      expect(await renderExport(f.database, String(exported.job_id))).toBe('completed');
      checkCustomer(await f.rpc('get_export', { p_export_id: exported.export_id }, client), 'download metadata');
      const csv = Buffer.from(await infra.download.download(client, String(exported.export_id))).toString('utf8');
      expect(csv).toContain(hold.enrollmentId);
      checkCustomer(csv, 'customer CSV');
      const delivery = await f.database.query(`select j.id from app_private.notification_deliveries d
        join app_private.domain_events e on e.aggregate_id=d.id and e.event_type='notification_dispatch'
        join app_private.outbox_jobs j on j.event_id=e.id where d.event_id=$1 and d.recipient_account_id=$2 and d.channel='email'`, [booking.event_id, account.id]);
      expect(delivery.rows).toHaveLength(1);
      expect(await executeLeasedJob(worker, await claim('notifications.send', delivery.rows[0].id), handler)).toBe('completed');
    }
    const captures = await Promise.all((await readdir(inbox)).map(async name => JSON.parse(await readFile(join(inbox, name), 'utf8')).message));
    expect(captures.map(message => message.to).sort()).toEqual([f.learnerActors[0].email, f.learnerActors[2].email].sort());
    for (const message of captures) {
      expect(message.text).toContain('/learn/bookings');
      checkCustomer(message, 'rendered email');
    }
    const receiptView = await f.rpc('get_file', { p_file_id: receiptFile }, f.learner);
    expect(receiptView.can_download).toBe(true);
    const file = await infra.content.download(f.learner, receiptFile);
    expect(Buffer.from(file.bytes)).toEqual(syntheticPdf);
    checkCustomer([receiptView, file.filename, file.detected_type, Buffer.from(file.bytes).toString()], 'receipt bytes and metadata');
    await expect(infra.content.download(f.students[2], receiptFile)).rejects.toThrow('NOT_FOUND');

    const phone = `synthetic-${randomUUID()}`, wa = '201' + String(BigInt('0x' + randomUUID().replaceAll('-', '').slice(0, 10))).padStart(12, '0');
    const inbound = { kind: 'message', provider_message_id: randomUUID(), wa_id: wa, observed_at: new Date().toISOString(), text: 'How do I book?', event_hash: createHash('sha256').update(randomUUID()).digest('hex') };
    const conversation = (await worker.query("select app_private.record_whatsapp_event($1,'fake',$2::jsonb) result", [phone, inbound])).rows[0].result.conversation_id;
    const thread = await f.rpc('get_conversation', { p_conversation_id: conversation });
    const reply = (thread.messages as { author: string; message_id: string }[]).find(row => row.author === 'bot')!;
    const queued = (await f.database.query(`select j.id from app_private.outbox_jobs j join app_private.domain_events e on e.id=j.event_id
      where e.aggregate_id=$1 and j.purpose='support.whatsapp_send' and j.state='pending'`, [reply.message_id])).rows[0];
    const send = whatsappSendHandler(worker, () => createFakeWhatsAppAdapter(directory, true), 'fake');
    expect(await executeLeasedJob(worker, await claim('support.whatsapp_send', queued.id), send)).toBe('completed');
    const payload = JSON.parse(await readFile(join(directory, `${reply.message_id}.json`), 'utf8')).message;
    expect(payload).toMatchObject({ message_id: reply.message_id, destination: wa, text: expect.any(String) });
    checkCustomer(payload, 'WhatsApp provider payload');
  } finally {
    await payroll.close(); await infra.close(); await f.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 150000);
