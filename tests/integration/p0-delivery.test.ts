import { createHash, randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { Pool, type Client } from 'pg';
import { expect, test, vi } from 'vitest';
import { GET } from '../../src/app/api/v1/[...path]/route';
import { GET as readFileContent } from '../../src/app/api/v1/files/[id]/content/route';
import { getGroupAmendment } from '../../src/modules/booking/queries';
import { invokeFileCommandWithStatus } from '../../src/modules/files/commands';
import { getFile, listFiles } from '../../src/modules/files/queries';
import { getMeetingAccess, getOccurrenceMeeting } from '../../src/modules/teaching/meetings';
import { getTutorReassignment } from '../../src/modules/teaching/operations';
import { parseServerConfig } from '../../src/server/config';
import { createFileContentService } from '../../src/server/files';
import { bookingFixture } from '../helpers/booking';
import { calendarFixture } from '../helpers/calendar';
import { runFileScan, syntheticPdf } from '../helpers/files';
import { groupRemovalFixture } from '../helpers/group-removal';
import { loadLocalSupabase } from '../helpers/supabase';

vi.mock('server-only', () => ({}));

type SessionClient = { auth: { getSession(): Promise<{ data: { session: object | null } }> } };
type ApiBody = {
  code?: string;
  data?: {
    join_url?: string;
    integration_state?: string;
    meeting_generation?: number;
    occurrence_version?: number;
    can_join?: boolean;
    join_path?: string | null;
    reason?: string | null;
    meeting_status?: string;
    items?: { file_id: string; can_download: boolean; content_path: string | null }[];
  };
};

function authCookie(url: string) {
  return `sb-${new URL(url).hostname.split('.')[0]}-auth-token`;
}

async function withApiEnv<T>(run: (origin: string, supabaseUrl: string) => Promise<T>) {
  const config = loadLocalSupabase();
  const origin = 'http://localhost:3000';
  // The file-content route builds its worker pool and private object store from process env.
  // Public URL stubs alone make that store throw DEPENDENCY_UNAVAILABLE (HTTP 503 JSON).
  vi.stubEnv('APP_ENV', 'test');
  vi.stubEnv('APP_BASE_URL', origin);
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', config.url);
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY', config.publishable_key);
  vi.stubEnv('SUPABASE_SECRET_KEY', config.secret_key);
  if (!config.worker_database_url) throw new Error('LOCAL_SUPABASE_REQUIRED');
  vi.stubEnv('WORKER_DATABASE_URL', config.worker_database_url);
  try { return await run(origin, config.url); }
  finally { vi.unstubAllEnvs(); }
}

async function bindSession(request: NextRequest, supabaseUrl: string, client: SessionClient) {
  const session = (await client.auth.getSession()).data.session;
  expect(session).toBeTruthy();
  request.cookies.set(authCookie(supabaseUrl), `base64-${Buffer.from(JSON.stringify(session)).toString('base64url')}`);
}

async function readApi(client: SessionClient | null, path: string) {
  return withApiEnv(async (origin, supabaseUrl) => {
    const request = new NextRequest(`${origin}/api/v1/${path}`);
    if (client) await bindSession(request, supabaseUrl, client);
    const response = await GET(request, { params: Promise.resolve({ path: path.split('?')[0].split('/') }) });
    return { status: response.status, body: await response.json() as ApiBody };
  });
}

async function readContent(client: SessionClient | null, fileId: string) {
  return withApiEnv(async (origin, supabaseUrl) => {
    const request = new NextRequest(`${origin}/api/v1/files/${fileId}/content`);
    if (client) await bindSession(request, supabaseUrl, client);
    const response = await readFileContent(request, { params: Promise.resolve({ id: fileId }) });
    return { status: response.status, contentType: response.headers.get('content-type'), bytes: Buffer.from(await response.arrayBuffer()) };
  });
}

function deniedDownload(status: number, contentType: string | null, bytes: Buffer) {
  expect(status).toBe(404);
  expect(contentType).toContain('application/json');
  expect(JSON.parse(bytes.toString('utf8'))).toMatchObject({ code: 'NOT_FOUND', message: 'This record is not available.' });
  expect(bytes.includes(Buffer.from('%PDF-'))).toBe(false);
}

async function expectNoCalendarDelivery(database: Client, occurrenceId: string) {
  const count = async (sql: string) => (await database.query<{ n: number }>(sql, [occurrenceId])).rows[0].n;
  expect(await count(`select count(*)::int n from app_private.domain_events e
    join app_private.outbox_jobs j on j.event_id = e.id
    where e.aggregate_id = $1 and j.purpose = 'calendar.sync'`)).toBe(0);
  expect(await count('select count(*)::int n from app_private.calendar_events where occurrence_id = $1')).toBe(0);
  expect(await count(`select count(*)::int n from app_private.provider_connections c
    join app_private.occurrences o on o.tutor_id = c.owner_tutor_id
    where o.id = $1`)).toBe(0);
}

test('GT-401 a manual session link set replays idempotently and enqueues no calendar.sync job', async () => {
  const f = await calendarFixture({ isolatedLearners: true });
  const link = 'https://Rooms.Example.TEST/AbC/Session?Pwd=Keep#Frag';
  try {
    const before = await getOccurrenceMeeting(f.tutor, f.occurrenceId, { view: 'tutor' });
    expect(before).toMatchObject({
      can_join: false, join_path: null, reason: 'INSTRUCTOR_LINK_REQUIRED', meeting_status: 'not_requested', integration_state: 'manual',
    });
    expect(before).not.toHaveProperty('join_url');
    const key = randomUUID();
    const args = {
      p_occurrence_id: f.occurrenceId, p_meet_url: `  ${link}  `, p_expected_version: before.occurrence_version, p_idempotency_key: key,
    };
    const saved = await f.rpc('set_instructor_meet_link', args, f.tutor);
    expect(await f.rpc('set_instructor_meet_link', args, f.tutor)).toEqual(saved);
    expect(Number(saved.version)).toBe(before.occurrence_version + 1);
    expect((await f.database.query('select version, instructor_meet_url from app_private.occurrences where id=$1', [f.occurrenceId])).rows[0])
      .toEqual({ version: Number(saved.version), instructor_meet_url: link });
    const learner = await getMeetingAccess(f.learner, f.occurrenceId);
    expect(learner).toEqual(await getMeetingAccess(f.tutor, f.occurrenceId, { view: 'tutor' }));
    expect(learner).toMatchObject({
      join_url: link, integration_state: 'manual', occurrence_version: Number(saved.version), meeting_generation: Number(saved.version),
    });
    const learnerRoom = await getOccurrenceMeeting(f.learner, f.occurrenceId);
    const tutorRoom = await getOccurrenceMeeting(f.tutor, f.occurrenceId, { view: 'tutor' });
    expect(learnerRoom).toMatchObject({
      can_join: true, meeting_status: 'ready', reason: null, occurrence_id: f.occurrenceId,
      start_at: tutorRoom.start_at, end_at: tutorRoom.end_at, integration_state: 'manual',
      meeting_generation: Number(saved.version), occurrence_version: Number(saved.version), join_path: tutorRoom.join_path,
    });
    expect(learnerRoom).not.toHaveProperty('join_url');
    expect(JSON.stringify(learnerRoom)).not.toContain(link);
    const statusHttp = await readApi(f.learner, `occurrences/${f.occurrenceId}/meeting`);
    expect(statusHttp.status).toBe(200);
    expect(statusHttp.body.data).not.toHaveProperty('join_url');
    expect(JSON.stringify(statusHttp.body)).not.toContain(link);
    expect(JSON.stringify(statusHttp.body)).not.toContain('Pwd=Keep');
    const accessHttp = await readApi(f.learner, `occurrences/${f.occurrenceId}/meeting/access`);
    expect(accessHttp.status).toBe(200);
    expect(accessHttp.body.data).toMatchObject({
      join_url: link, integration_state: 'manual', meeting_generation: Number(saved.version), occurrence_version: Number(saved.version),
    });
    await expectNoCalendarDelivery(f.database, f.occurrenceId);
  } finally { await f.close(); }
}, 90_000);

test('GT-403 a learner who opened a session link cannot retrieve it after removal while others still can', async () => {
  const f = await groupRemovalFixture(4, true, { isolatedLearners: true });
  const roomUrl = 'https://Rooms.Example.TEST/Group/AbC?Pwd=Keep#Frag';
  try {
    const before = await getOccurrenceMeeting(f.tutor, f.occurrenceId, { view: 'tutor' });
    expect(before).toMatchObject({
      can_join: false, join_path: null, reason: 'INSTRUCTOR_LINK_REQUIRED', integration_state: 'manual',
    });
    expect(before).not.toHaveProperty('join_url');
    const saved = await f.rpc('set_instructor_meet_link', {
      p_occurrence_id: f.occurrenceId, p_meet_url: roomUrl, p_expected_version: before.occurrence_version, p_idempotency_key: randomUUID(),
    }, f.tutor);
    const removed = f.students[3];
    const opened = await getMeetingAccess(removed, f.occurrenceId, { learner_id: f.learners[3] });
    expect(opened).toMatchObject({
      join_url: roomUrl, integration_state: 'manual', occurrence_version: Number(saved.version), meeting_generation: Number(saved.version),
    });
    expect(opened).toEqual(await getMeetingAccess(f.students[0], f.occurrenceId, { learner_id: f.learners[0] }));
    expect(opened).toEqual(await getMeetingAccess(f.tutor, f.occurrenceId, { view: 'tutor' }));
    const proposal = await f.rpc('propose_group_amendment', {
      p_occurrence_id: f.occurrenceId, p_expected_version: Number(saved.version), p_idempotency_key: randomUUID(),
      p_add_learner_ids: [], p_remove_enrollment_ids: [f.seats[3]], p_target_tier: 3, p_fee_agreement_id: f.feeId,
      p_replacement_policy_version_id: f.replacementPolicyId, p_expires_at: new Date(Date.now() + 600_000).toISOString(),
      p_reason: 'Remove the fourth learner from this class',
    });
    const id = String(proposal.amendment_id);
    for (const client of [...f.students, f.tutor]) {
      const terms = await getGroupAmendment(client, id, { view: client === f.tutor ? 'tutor' : 'customer' });
      await f.rpc('accept_group_amendment', { p_amendment_id: id, p_expected_version: terms.version, p_terms_hash: terms.terms_hash, p_idempotency_key: randomUUID() }, client);
    }
    const accepted = await getGroupAmendment(f.tutor, id, { view: 'tutor' });
    await f.rpc('commit_group_amendment', { p_amendment_id: id, p_expected_version: accepted.version, p_idempotency_key: randomUUID() });
    const denied = await getOccurrenceMeeting(removed, f.occurrenceId, { learner_id: f.learners[3] });
    expect(denied).toMatchObject({
      can_join: false, reason: 'ACCESS_REVOKED', join_path: null, meeting_status: 'revoked', integration_state: 'manual',
    });
    expect(denied).not.toHaveProperty('join_url');
    expect(JSON.stringify(denied)).not.toContain(roomUrl);
    expect(JSON.stringify(denied)).not.toContain('Pwd=Keep');
    const removedAccess = await removed.rpc('get_meeting_access', {
      p_occurrence_id: f.occurrenceId, p_view: 'customer', p_learner_id: f.learners[3],
    });
    expect(removedAccess.error?.message).toBe('STATE_CONFLICT');
    expect(removedAccess.data).toBeNull();
    expect(JSON.stringify(removedAccess)).not.toContain(roomUrl);
    expect(JSON.stringify(removedAccess)).not.toContain('Pwd=Keep');
    await expect(getMeetingAccess(removed, f.occurrenceId, { learner_id: f.learners[3] })).rejects.toThrow('STATE_CONFLICT');
    await expect(getMeetingAccess(removed, f.occurrenceId, { learner_id: f.learners[0] })).rejects.toThrow('NOT_FOUND');
    const deniedHttp = await readApi(removed, `occurrences/${f.occurrenceId}/meeting/access?learner_id=${f.learners[3]}`);
    expect(deniedHttp.status).toBe(409);
    expect(deniedHttp.body.code).toBe('STATE_CONFLICT');
    expect(JSON.stringify(deniedHttp.body)).not.toContain(roomUrl);
    expect(JSON.stringify(deniedHttp.body)).not.toContain('Pwd=Keep');
    expect(JSON.stringify(deniedHttp.body)).not.toMatch(/join_url/);
    const deniedStatus = await readApi(removed, `occurrences/${f.occurrenceId}/meeting?learner_id=${f.learners[3]}`);
    expect(deniedStatus.status).toBe(200);
    expect(deniedStatus.body.data).toMatchObject({ can_join: false, reason: 'ACCESS_REVOKED', join_path: null, meeting_status: 'revoked' });
    expect(deniedStatus.body.data).not.toHaveProperty('join_url');
    expect(JSON.stringify(deniedStatus.body)).not.toContain(roomUrl);
    const current = await getMeetingAccess(f.students[0], f.occurrenceId, { learner_id: f.learners[0] });
    expect(current.join_url).toBe(roomUrl);
    expect(current.integration_state).toBe('manual');
    expect(current.meeting_generation).toBe(current.occurrence_version);
    expect(current).toEqual(await getMeetingAccess(f.tutor, f.occurrenceId, { view: 'tutor' }));
    const survivorHttp = await readApi(f.students[0], `occurrences/${f.occurrenceId}/meeting/access?learner_id=${f.learners[0]}`);
    expect(survivorHttp.status).toBe(200);
    expect(survivorHttp.body.data?.join_url).toBe(roomUrl);
    const tutorHttp = await readApi(f.tutor, `occurrences/${f.occurrenceId}/meeting/access?view=tutor`);
    expect(tutorHttp.status).toBe(200);
    expect(tutorHttp.body.data?.join_url).toBe(roomUrl);
    const crossed = await readApi(removed, `occurrences/${f.occurrenceId}/meeting/access?learner_id=${f.learners[0]}`);
    expect(crossed).toMatchObject({ status: 404, body: { code: 'NOT_FOUND' } });
    expect(JSON.stringify(crossed.body)).not.toContain(roomUrl);
    const anonymous = await readApi(null, `occurrences/${f.occurrenceId}/meeting/access?learner_id=${f.learners[0]}`);
    expect(anonymous).toMatchObject({ status: 401, body: { code: 'AUTH_REQUIRED' } });
    expect(JSON.stringify(anonymous.body)).not.toContain(roomUrl);
    await expectNoCalendarDelivery(f.database, f.occurrenceId);
  } finally { await f.close(); }
}, 120_000);

function privateFiles() {
  const local = loadLocalSupabase();
  const worker = new Pool({ connectionString: local.worker_database_url });
  const content = createFileContentService(worker, parseServerConfig({
    APP_ENV: 'test', NEXT_PUBLIC_SUPABASE_URL: local.url, NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: local.publishable_key,
    SUPABASE_SECRET_KEY: local.secret_key,
  }));
  return { worker, content };
}

test('GT-404 renamed executable, oversized intent and quarantined preparation expose no tutor download', async () => {
  const f = await bookingFixture({ isolatedLearners: true });
  const { worker, content } = privateFiles();
  try {
    await f.availability();
    const enrollment = String((await f.reserve(String((await f.occurrence()).occurrence_id))).enrollment_id);
    const student = f.students[0];
    const declare = (filename: string, bytes: Buffer) => ({
      p_purpose: 'private_preparation', p_parent_id: enrollment, p_evidence_action: null,
      p_filename: filename, p_declared_type: 'application/pdf', p_size_bytes: bytes.length,
      p_checksum_sha256: createHash('sha256').update(bytes).digest('hex'), p_idempotency_key: randomUUID(),
    });
    const tooLarge = await student.rpc('create_file_upload', { ...declare('oversize.pdf', syntheticPdf), p_size_bytes: 26_214_401 });
    expect(tooLarge.error?.message).toBe('VALIDATION_ERROR');
    const disguised = Buffer.from('MZ\x00\x00Synthetic invalid file signature');
    const rejected = (await invokeFileCommandWithStatus(student, 'create_file_upload', declare('renamed.pdf', disguised))).data.file_id;
    await expect(content.upload(student, rejected, disguised)).rejects.toThrow('FILE_TYPE_INVALID');
    expect((await f.database.query('select id from app_private.files where id=$1', [rejected])).rows).toEqual([]);
    const ids: string[] = [];
    for (const scenario of ['infected', 'clean']) {
      const args = declare(`${scenario}.pdf`, syntheticPdf);
      const id = (await invokeFileCommandWithStatus(student, 'create_file_upload', args)).data.file_id;
      ids.push(id);
      await content.upload(student, id, syntheticPdf);
      if (scenario === 'infected') await f.database.query("insert into app_private.file_scan_scenarios(file_id,scenario) values($1,'infected')", [id]);
      const scan = await invokeFileCommandWithStatus(student, 'finalize_file_upload', {
        p_file_id: id, p_checksum_sha256: args.p_checksum_sha256, p_idempotency_key: randomUUID(),
      });
      expect(await runFileScan(scan.data.scan_job_id)).toBe('completed');
    }
    const [infected, clean] = ids;
    expect(await getFile(student, infected)).toMatchObject({ scan_state: 'quarantined', can_download: false, content_path: null });
    const visible = await listFiles(f.tutor, { enrollment_id: enrollment, purpose: 'private_preparation' });
    expect(visible.items).toEqual([expect.objectContaining({ file_id: clean, can_download: true, content_path: `/api/v1/files/${clean}/content` })]);
    const listed = await readApi(f.tutor, `files?enrollment_id=${enrollment}&purpose=private_preparation`);
    expect(listed.status).toBe(200);
    expect(listed.body.data?.items).toEqual([expect.objectContaining({ file_id: clean, can_download: true, content_path: `/api/v1/files/${clean}/content` })]);
    const downloaded = await readContent(f.tutor, clean);
    expect(downloaded.status).toBe(200);
    expect(downloaded.contentType).toBe('application/pdf');
    expect(downloaded.bytes).toEqual(syntheticPdf);
    expect(Buffer.from((await content.download(f.tutor, clean)).bytes)).toEqual(syntheticPdf);
    for (const id of [rejected, infected]) {
      await expect(getFile(f.tutor, id)).rejects.toThrow('NOT_FOUND');
      await expect(content.download(f.tutor, id)).rejects.toThrow('NOT_FOUND');
      const hidden = await readContent(f.tutor, id);
      deniedDownload(hidden.status, hidden.contentType, hidden.bytes);
      expect(hidden.bytes.toString('utf8')).not.toMatch(/renamed\.pdf|infected\.pdf/);
    }
  } finally { await worker.end(); await f.close(); }
}, 90_000);

test('GT-405 reassignment also invalidates a still-unexpired instructor download authorization', async () => {
  const f = await calendarFixture({ isolatedLearners: true });
  const replacement = await bookingFixture({ isolatedLearners: true });
  const { worker, content } = privateFiles();
  try {
    await replacement.availability();
    const checksum = createHash('sha256').update(syntheticPdf).digest('hex');
    const upload = await invokeFileCommandWithStatus(f.learner, 'create_file_upload', {
      p_purpose: 'private_preparation', p_parent_id: f.enrollmentId, p_filename: 'learner-questions.pdf',
      p_declared_type: 'application/pdf', p_size_bytes: syntheticPdf.length,
      p_checksum_sha256: checksum, p_idempotency_key: randomUUID(),
    });
    const id = upload.data.file_id;
    await content.upload(f.learner, id, syntheticPdf);
    const scan = await invokeFileCommandWithStatus(f.learner, 'finalize_file_upload', {
      p_file_id: id, p_checksum_sha256: checksum, p_idempotency_key: randomUUID(),
    });
    expect(await runFileScan(scan.data.scan_job_id)).toBe('completed');
    const saved = (await getFile(f.tutor, id)).content_path;
    expect(saved).toBe(`/api/v1/files/${id}/content`);
    const ticket = await f.rpc('authorize_file_content', { p_file_id: id, p_operation: 'download' }, f.tutor);
    const resume = () => worker.query("select app_private.prepare_file_download($1,$2)->>'file_id' file_id", [id, ticket.authorization_id]);
    expect((await resume()).rows).toEqual([{ file_id: id }]);
    await expect(getFile(replacement.tutor, id)).rejects.toThrow('NOT_FOUND');
    const meeting = await getOccurrenceMeeting(f.admin, f.occurrenceId, { view: 'admin' });
    const proposal = await f.rpc('propose_tutor_reassignment', {
      p_occurrence_id: f.occurrenceId, p_new_tutor_id: replacement.tutorId, p_new_fee_minor: 25000,
      p_old_tutor_compensation_minor: 10000, p_expires_at: new Date(Date.now() + 600_000).toISOString(),
      p_expected_version: meeting.occurrence_version, p_reason: 'Approved teacher handover', p_idempotency_key: randomUUID(),
    });
    const proposalId = String(proposal.proposal_id);
    for (const client of [f.learner, f.tutor, replacement.tutor]) {
      const terms = await getTutorReassignment(client, proposalId, { view: client === f.learner ? 'customer' : 'tutor' });
      await f.rpc('accept_tutor_reassignment', { p_proposal_id: proposalId, p_terms_hash: terms.terms_hash, p_expected_version: terms.version, p_idempotency_key: randomUUID() }, client);
    }
    const review = await getTutorReassignment(f.admin, proposalId, { view: 'admin' });
    const approved = await f.rpc('approve_tutor_reassignment', { p_proposal_id: proposalId, p_terms_hash: review.terms_hash, p_expected_version: review.version, p_idempotency_key: randomUUID() });
    await f.rpc('commit_tutor_reassignment', { p_proposal_id: proposalId, p_expected_version: approved.version, p_idempotency_key: randomUUID() });
    await expect(resume()).rejects.toThrow('NOT_FOUND');
    await expect(content.download(f.tutor, id)).rejects.toThrow('NOT_FOUND');
    const reopened = await readContent(f.tutor, id);
    deniedDownload(reopened.status, reopened.contentType, reopened.bytes);
    const anonymous = await readContent(null, id);
    expect(anonymous.status).toBe(401);
    expect(anonymous.contentType).toContain('application/json');
    expect(JSON.parse(anonymous.bytes.toString('utf8'))).toMatchObject({ code: 'AUTH_REQUIRED', message: 'Sign in to continue.' });
    expect(anonymous.bytes.includes(Buffer.from('%PDF-'))).toBe(false);
    expect((await getFile(replacement.tutor, id)).content_path).toBe(saved);
    const replacementDownload = await readContent(replacement.tutor, id);
    expect(replacementDownload.status).toBe(200);
    expect(replacementDownload.contentType).toBe('application/pdf');
    expect(replacementDownload.bytes).toEqual(syntheticPdf);
    expect(Buffer.from((await content.download(replacement.tutor, id)).bytes)).toEqual(syntheticPdf);
  } finally { await worker.end(); await replacement.close(); await f.close(); }
}, 120_000);
