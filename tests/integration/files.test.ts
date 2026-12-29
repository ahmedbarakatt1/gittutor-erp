import { randomUUID, createHash } from 'node:crypto';
import { expect, test,vi } from 'vitest';
vi.mock('server-only',()=>({}));
import { bookingFixture } from '../helpers/booking';
import { Pool } from 'pg';
import { createClient } from '@supabase/supabase-js';
import { authClient,loadLocalSupabase } from '../helpers/supabase';
import { createFileContentService,createPrivateObjectStore } from '../../src/server/files';
import { parseServerConfig } from '../../src/server/config';
import { getFile,listFiles,listFileScanRetries } from '../../src/modules/files/queries';
import { invokeFileCommandWithStatus } from '../../src/modules/files/commands';
import { claimFileScan,syntheticPdf,runFileScan } from '../helpers/files';
import { fileScanHandler } from '../../src/worker/file-scan';
import { createFakeScanAdapter } from '../../src/server/providers/file-scan';
import { executeLeasedJob } from '../../src/worker/execute';
import { paymentFixture } from '../helpers/payments';
import { settleEnrollment } from '../helpers/financial-booking';
import { groupRemovalFixture } from '../helpers/group-removal';
import { NextRequest } from 'next/server';
import { GET as readFileContent } from '../../src/app/api/v1/files/[id]/content/route';
function infrastructure(cleanupFails=false){const config=loadLocalSupabase(),worker=new Pool({connectionString:config.worker_database_url}),server=parseServerConfig({APP_ENV:'test',NEXT_PUBLIC_SUPABASE_URL:config.url,NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY:config.publishable_key,SUPABASE_SECRET_KEY:config.secret_key}),store=createPrivateObjectStore(server);return{worker,content:createFileContentService(worker,server,cleanupFails?{...store,removeParts:async()=>{throw new Error('Simulated cleanup outage');}}:store),store,config};}
function declaration(purpose:string,parent:string|null,action:string|null=null){return{p_purpose:purpose,p_parent_id:parent,p_evidence_action:action,p_filename:'synthetic.pdf',p_declared_type:'application/pdf',p_size_bytes:syntheticPdf.length,p_checksum_sha256:createHash('sha256').update(syntheticPdf).digest('hex'),p_idempotency_key:randomUUID()};}

test('operators can recover the same quarantined file after scanner restoration', async () => {
  const f = await bookingFixture(), infra = infrastructure();
  try {
    await f.availability();
    const occurrence = await f.occurrence(), enrollment = await f.reserve(occurrence.occurrence_id as string);
    const args = declaration('private_preparation', enrollment.enrollment_id as string);
    const created = await invokeFileCommandWithStatus(f.students[0], 'create_file_upload', args);
    const id = created.data.file_id;
    await infra.content.upload(f.students[0], id, syntheticPdf);
    const complete = await invokeFileCommandWithStatus(f.students[0], 'finalize_file_upload', {
      p_file_id: id, p_checksum_sha256: args.p_checksum_sha256, p_idempotency_key: randomUUID(),
    });
    // Stub the scanner's wire result while exercising the real worker/database and private storage.
    const scanner = (clean: boolean) => () => ({ scan: async () => ({
      adapter_mode: 'clamav' as const, outcome: clean ? 'clean' as const : 'error' as const,
      engine_version: 'test', signature_version: 'test', reference: 'fixture',
      safe_error_code: clean ? null : 'SCANNER_SIGNATURES_STALE',
    }) });
    await runFileScan(complete.data.scan_job_id, scanner(false));
    const file = await getFile(f.students[0], id);
    expect(file).toMatchObject({ scan_state:'quarantined', integration_state:'verification_required', can_download:false });
    await expect(infra.content.download(f.students[0], id)).rejects.toThrow('NOT_FOUND');
    await expect(listFileScanRetries(f.students[0], {})).rejects.toThrow('FORBIDDEN');
    // Include preceding rows on a reused synthetic stack.
    let cursor: string | undefined;
    const listed = [];
    do {
      const page = await listFileScanRetries(f.admin, { cursor, limit: 100 });
      listed.push(...page.items);
      cursor = page.next_cursor ?? undefined;
    } while (cursor && !listed.some(item => item.file_id === id));
    expect(listed).toContainEqual({ file_id:id, filename:'synthetic.pdf', version:file.version, reason:'SCANNER_SIGNATURES_STALE' });
    const retryArgs = { p_file_id:id, p_expected_version:file.version, p_idempotency_key:randomUUID() };
    await expect(invokeFileCommandWithStatus(f.students[0], 'retry_file_scan', retryArgs)).rejects.toThrow('FORBIDDEN');
    const retry = await invokeFileCommandWithStatus(f.admin, 'retry_file_scan', retryArgs);
    expect((await invokeFileCommandWithStatus(f.admin, 'retry_file_scan', retryArgs)).data).toEqual(retry.data);
    expect((await getFile(f.students[0], id)).can_download).toBe(false);
    await runFileScan(retry.data.scan_job_id, scanner(true));
    expect(await getFile(f.students[0], id)).toMatchObject({ file_id:id, scan_state:'clean', integration_state:'verified', can_download:true });
  } finally { await f.close(); }
});

test('GT-406 25 MiB private uploads survive bounded chunk retries and retain scan and current-account boundaries', async () => {
 const f=await bookingFixture(),infra=infrastructure(true);
 try {
  await f.availability(); const occurrence=await f.occurrence(), enrollment=await f.reserve(occurrence.occurrence_id as string);
  const bytes=Buffer.alloc(25*1024*1024,32); bytes.write('%PDF-1.4\n'); bytes.write('\n%%EOF\n',bytes.length-7);
  const checksum=createHash('sha256').update(bytes).digest('hex');
  const args={...declaration('private_preparation',enrollment.enrollment_id as string),p_size_bytes:bytes.length,p_checksum_sha256:checksum};
  const made=await invokeFileCommandWithStatus(f.students[0],'create_file_upload',args),id=made.data.file_id;
  const width=3*1024*1024,first={start:0,end:width-1,total:bytes.length};
  await expect(infra.content.uploadChunk(f.students[1],id,bytes.subarray(0,width),first)).rejects.toThrow('NOT_FOUND');
  await expect(infra.content.uploadChunk(f.students[0],id,bytes.subarray(0,width),{...first,total:bytes.length-1})).rejects.toThrow('FILE_SIZE_MISMATCH');
  const second={start:width,end:2*width-1,total:bytes.length};
  expect(await infra.content.uploadChunk(f.students[0],id,bytes.subarray(width,2*width),second)).toEqual({file_id:id,upload_state:'uploading'});
  const storage=createClient(infra.config.url,infra.config.secret_key).storage.from('git-tutor-private');
  const candidate=await storage.download(`${id}/parts/${checksum}/cleanup.json`);
  expect(candidate.error).toBeNull();
  const manifest=JSON.parse(await candidate.data!.text());
  expect(manifest).toMatchObject({version:1,kind:'file_chunk_cleanup_candidate',file_id:id,checksum_sha256:checksum,size_bytes:bytes.length});
  expect(manifest.part_keys).toEqual(Array.from({length:9},(_,index)=>`${id}/parts/${checksum}/${index}`));
  const firstResult=await infra.content.uploadChunk(f.students[0],id,bytes.subarray(0,width),first);
  expect(firstResult).toEqual({file_id:id,upload_state:'uploading'});
  expect(await infra.content.uploadChunk(f.students[0],id,bytes.subarray(0,width),first)).toEqual(firstResult);
  expect(JSON.stringify(firstResult)).not.toMatch(/object_key|lease_token|authorization_id|tutor_fee/);
  await expect(infra.content.download(f.students[0],id)).rejects.toThrow('NOT_FOUND');
  await expect(invokeFileCommandWithStatus(f.students[0],'finalize_file_upload',{p_file_id:id,p_checksum_sha256:checksum,p_idempotency_key:randomUUID()})).rejects.toThrow('UPLOAD_REQUIRED');
  const corrupted=Buffer.from(bytes.subarray(0,width)); corrupted[100]=0;
  await infra.content.uploadChunk(f.students[0],id,corrupted,first);
  for(let start=2*width;start+width<bytes.length;start+=width){
   const end=Math.min(start+width,bytes.length)-1;
   const result=await infra.content.uploadChunk(f.students[0],id,bytes.subarray(start,end+1),{start,end,total:bytes.length});
   expect(result.upload_state).toBe('uploading');
  }
  const lastStart=Math.floor((bytes.length-1)/width)*width,last={start:lastStart,end:bytes.length-1,total:bytes.length};
  await expect(infra.content.uploadChunk(f.students[0],id,bytes.subarray(lastStart),last)).rejects.toThrow('FILE_CHECKSUM_MISMATCH');
  expect((await f.database.query('select count(*)::int n from app_private.files where id=$1',[id])).rows[0].n).toBe(0);
  await infra.content.uploadChunk(f.students[0],id,bytes.subarray(0,width),first);
  expect((await infra.content.uploadChunk(f.students[0],id,bytes.subarray(lastStart),last)).upload_state).toBe('uploaded');
  expect((await f.database.query('select count(*)::int n from app_private.files where id=$1',[id])).rows[0].n).toBe(1);
  // Only deletion fails; writes/reads/adoption use actual private Storage and SQL.
  expect((await storage.list(`${id}/parts/${checksum}`)).data).toHaveLength(10);
  expect(await (await storage.download(`${id}/parts/${checksum}/cleanup.json`)).data!.text()).toBe(await candidate.data!.text());
  await infra.store.removeParts(manifest.part_keys);
  expect((await storage.list(`${id}/parts/${checksum}`)).data!.map(row=>row.name)).toEqual(['cleanup.json']);
  const replay=await infra.content.uploadChunk(f.students[0],id,bytes.subarray(0,width),first);
  expect(replay).toMatchObject({file_id:id,upload_state:'uploaded',size_bytes:bytes.length,checksum_sha256:checksum});
  const altered=Buffer.from(bytes.subarray(0,width)); altered[100]=0;
  await expect(infra.content.uploadChunk(f.students[0],id,altered,first)).rejects.toThrow('FILE_CHECKSUM_MISMATCH');
  await expect(infra.content.download(f.students[0],id)).rejects.toThrow('NOT_FOUND');
  const complete=await invokeFileCommandWithStatus(f.students[0],'finalize_file_upload',{p_file_id:id,p_checksum_sha256:checksum,p_idempotency_key:randomUUID()});
  expect(await runFileScan(complete.data.scan_job_id)).toBe('completed');
  expect(createHash('sha256').update((await infra.content.download(f.students[0],id)).bytes).digest('hex')).toBe(checksum);
  await expect(infra.content.download(f.students[1],id)).rejects.toThrow('NOT_FOUND');
 } finally { await infra.worker.end(); await f.close(); }
},90000);

test('private preparation intent is scoped, strict and idempotent before any bytes exist',async()=>{
 const f=await bookingFixture();try{await f.availability();const o=await f.occurrence();const e=await f.reserve(o.occurrence_id as string);const bytes=Buffer.from('%PDF-1.4\n% Synthetic preparation\n%%EOF\n');const args={p_purpose:'private_preparation',p_parent_id:e.enrollment_id,p_filename:'preparation.pdf',p_declared_type:'application/pdf',p_size_bytes:bytes.length,p_checksum_sha256:createHash('sha256').update(bytes).digest('hex'),p_evidence_action:null,p_idempotency_key:randomUUID()};const result=await f.students[0].rpc('create_file_upload',args);expect(result.error).toBeNull();expect(result.status).toBe(201);expect(result.data).toMatchObject({file_id:expect.any(String),upload_path:expect.stringMatching(/^\/api\/v1\/files\//)});expect((await f.students[1].rpc('get_file',{p_file_id:result.data.file_id})).error?.message).toBe('NOT_FOUND');expect((await f.students[0].rpc('create_file_upload',args)).data).toEqual(result.data);const view=await f.students[0].rpc('get_file',{p_file_id:result.data.file_id});expect(view.data).toMatchObject({scan_state:'pending',can_download:false,source_provenance:'metadata_only'});expect(JSON.stringify(view.data)).not.toMatch(/object_key|tutor_fee|lease_token/);
 }finally{await f.close();}
});

test('actual private bytes adopt once, remain scan-gated, reconcile lost acknowledgement and recheck current tutor access',async()=>{
 const f=await bookingFixture(),infra=infrastructure(),guardian=await authClient('guardian_a');try{await f.availability();const o=await f.occurrence(),e=await f.reserve(o.occurrence_id as string),args=declaration('private_preparation',e.enrollment_id as string);const made=await invokeFileCommandWithStatus(f.students[0],'create_file_upload',args),id=made.data.file_id;
 await expect(infra.content.upload(f.students[0],id,Buffer.from('wrong'))).rejects.toThrow('FILE_SIZE_MISMATCH');expect((await f.database.query('select count(*)::int n from app_private.files where id=$1',[id])).rows[0].n).toBe(0);
 const copies=await Promise.all([infra.content.upload(f.students[0],id,syntheticPdf),infra.content.upload(f.students[0],id,syntheticPdf)]);expect(copies[0]).toEqual(copies[1]);expect((await f.database.query('select count(*)::int n from app_private.files where id=$1',[id])).rows[0].n).toBe(1);
 await expect(infra.content.download(f.students[0],id)).rejects.toThrow('NOT_FOUND');await expect(getFile(f.tutor,id)).rejects.toThrow('NOT_FOUND');await expect(getFile(f.students[1],id)).rejects.toThrow('NOT_FOUND');
 const completed=await invokeFileCommandWithStatus(f.students[0],'finalize_file_upload',{p_file_id:id,p_checksum_sha256:args.p_checksum_sha256,p_idempotency_key:randomUUID()});expect(completed.status).toBe(202);await f.database.query("insert into app_private.file_scan_scenarios(file_id,scenario)values($1,'timeout_after_result')",[id]);
 const job=await claimFileScan(f.database,infra.worker,completed.data.scan_job_id),handler=fileScanHandler(infra.worker,file=>infra.store.read(file),scenario=>createFakeScanAdapter(scenario,true));await expect(handler.execute(job)).rejects.toThrow('SCANNER_OUTCOME_UNKNOWN');await f.database.query("update app_private.outbox_jobs set lease_expires_at=now()-interval '1 second'where id=$1",[job.id]);expect(await executeLeasedJob(infra.worker,await claimFileScan(f.database,infra.worker,job.id),handler)).toBe('completed');
 expect(await getFile(f.students[0],id)).toMatchObject({scan_state:'clean',integration_state:'simulated',source_provenance:'stored_object',can_download:true});expect(Buffer.from((await infra.content.download(f.tutor,id)).bytes)).toEqual(syntheticPdf);expect((await getFile(guardian,id)).can_download).toBe(true);
 expect((await f.database.query('select count(*)::int n from app_private.file_scan_results where file_id=$1',[id])).rows[0].n).toBe(1);expect((await listFiles(f.tutor,{enrollment_id:e.enrollment_id as string})).items.map(x=>x.file_id)).toContain(id);
 const row=(await f.database.query('select object_key from app_private.files where id=$1',[id])).rows[0];const publicResponse=await fetch(`${infra.config.url}/storage/v1/object/public/git-tutor-private/${row.object_key}`);expect(publicResponse.ok).toBe(false);
 const grant=(await f.database.query("select id,version from app_private.account_roles where account_id=$1 and role='tutor'and revoked_at is null",[f.actor.id])).rows[0];await f.rpc('revoke_staff_role',{p_role_grant_id:grant.id,p_reason:'Private file current assignment authority',p_expected_version:grant.version,p_idempotency_key:randomUUID()});await expect(infra.content.download(f.tutor,id)).rejects.toThrow('NOT_FOUND');expect((await getFile(f.students[0],id)).can_download).toBe(true);
 }finally{await guardian.auth.signOut({scope:'local'});await infra.worker.end();await f.close();}
},60000);

test('clean shared handouts require explicit publication and withdrawal removes learner content access',async()=>{
 const f=await paymentFixture({charge:'enrollment'}),infra=infrastructure();try{const o=(await f.database.query('select o.* from app_private.occurrences o join app_private.enrollments e on e.occurrence_id=o.id where e.id=$1',[f.enrollmentId])).rows[0];await f.rpc('approve_tutor_fee',{p_occurrence_id:o.id,p_tutor_id:f.tutorId,p_fee_minor:25000,p_currency:'EGP',p_duration_minutes:60,p_compensation_policy_version_id:o.pricing_version_id,p_target_tier:null,p_purpose:'initial',p_reason:'Exact file fixture agreement',p_expected_version:o.version,p_idempotency_key:randomUUID()});const receiving=await f.receiving();await settleEnrollment(f,f.enrollmentId!,0,50000,receiving);
 const args=declaration('shared_handout',o.id),created=await invokeFileCommandWithStatus(f.tutor,'create_file_upload',args),id=created.data.file_id;await infra.content.upload(f.tutor,id,syntheticPdf);const done=await invokeFileCommandWithStatus(f.tutor,'finalize_file_upload',{p_file_id:id,p_checksum_sha256:args.p_checksum_sha256,p_idempotency_key:randomUUID()});expect(await runFileScan(done.data.scan_job_id)).toBe('completed');await expect(getFile(f.learner,id)).rejects.toThrow('NOT_FOUND');const ready=await getFile(f.tutor,id);expect(ready.can_publish).toBe(true);await invokeFileCommandWithStatus(f.tutor,'publish_shared_file',{p_file_id:id,p_expected_version:ready.version,p_idempotency_key:randomUUID()});expect(Buffer.from((await infra.content.download(f.learner,id)).bytes)).toEqual(syntheticPdf);await expect(infra.content.download(f.students[1],id)).rejects.toThrow('NOT_FOUND');const published=await getFile(f.tutor,id);expect(published.can_withdraw).toBe(true);await invokeFileCommandWithStatus(f.tutor,'withdraw_shared_file',{p_file_id:id,p_expected_version:published.version,p_reason:'Remove shared access',p_idempotency_key:randomUUID()});await expect(infra.content.download(f.learner,id)).rejects.toThrow('NOT_FOUND');
 }finally{await infra.worker.end();await f.close();}
},60000);

test('actual clean receipt bytes enter existing payment evidence while infected preparation stays quarantined',async()=>{
 const f=await paymentFixture(),infra=infrastructure();try{const receiving=await f.receiving(),args=declaration('receipt',f.chargeId,'submit_receipt'),created=await invokeFileCommandWithStatus(f.learner,'create_file_upload',args),id=created.data.file_id;await infra.content.upload(f.learner,id,syntheticPdf);const complete=await invokeFileCommandWithStatus(f.learner,'finalize_file_upload',{p_file_id:id,p_checksum_sha256:args.p_checksum_sha256,p_idempotency_key:randomUUID()});await runFileScan(complete.data.scan_job_id);
 const selected=await f.learner.rpc('list_receipt_files',{p_charge_id:f.chargeId,p_cursor:null,p_limit:25});expect(selected.error).toBeNull();expect(selected.data.items).toEqual(expect.arrayContaining([expect.objectContaining({file_id:id,scan_state:'clean',can_download:true})]));const receipt=await f.rpc('submit_receipt',{p_enrollment_id:null,p_charge_id:f.chargeId,p_file_id:id,p_receiving_account_version_id:receiving.versionId,p_channel:'instapay',p_transferred_amount_minor:50000,p_currency:'EGP',p_reference:'Synthetic stored proof',p_transferred_at:null,p_idempotency_key:randomUUID()},f.learner);expect(receipt.receipt_id).toBeTruthy();
 const quarantined=await invokeFileCommandWithStatus(f.learner,'create_file_upload',{...args,p_idempotency_key:randomUUID()});await infra.content.upload(f.learner,quarantined.data.file_id,syntheticPdf);await f.database.query("insert into app_private.file_scan_scenarios(file_id,scenario)values($1,'infected')",[quarantined.data.file_id]);const q=await invokeFileCommandWithStatus(f.learner,'finalize_file_upload',{p_file_id:quarantined.data.file_id,p_checksum_sha256:args.p_checksum_sha256,p_idempotency_key:randomUUID()});await runFileScan(q.data.scan_job_id);expect(await getFile(f.learner,quarantined.data.file_id)).toMatchObject({scan_state:'quarantined',can_download:false});await expect(infra.content.download(f.learner,quarantined.data.file_id)).rejects.toThrow('NOT_FOUND');const forbidden=await f.learner.rpc('record_file_object',{p_file_id:id});expect(forbidden.error).not.toBeNull();const storage=createClient(infra.config.url,infra.config.publishable_key);expect((await storage.storage.from('git-tutor-private').list()).data??[]).toEqual([]);
 }finally{await infra.worker.end();await f.close();}
},60000);
test('scanner outage remains quarantined and an explicit new completion key queues a fresh immutable generation',async()=>{
 const f=await bookingFixture(),infra=infrastructure();try{await f.availability();const o=await f.occurrence(),e=await f.reserve(o.occurrence_id as string),args=declaration('private_preparation',e.enrollment_id as string),made=await invokeFileCommandWithStatus(f.students[0],'create_file_upload',args),id=made.data.file_id;await infra.content.upload(f.students[0],id,syntheticPdf);await f.database.query("insert into app_private.file_scan_scenarios(file_id,scenario)values($1,'error')",[id]);const completeArgs={p_file_id:id,p_checksum_sha256:args.p_checksum_sha256,p_idempotency_key:randomUUID()},first=await invokeFileCommandWithStatus(f.students[0],'finalize_file_upload',completeArgs);await runFileScan(first.data.scan_job_id);expect((await getFile(f.students[0],id)).scan_state).toBe('quarantined');const retry=await invokeFileCommandWithStatus(f.students[0],'finalize_file_upload',{...completeArgs,p_idempotency_key:randomUUID()});expect(retry.status).toBe(202);expect(retry.data.scan_job_id).not.toBe(first.data.scan_job_id);expect((await invokeFileCommandWithStatus(f.students[0],'finalize_file_upload',completeArgs)).data).toEqual(first.data);await runFileScan(retry.data.scan_job_id);expect((await getFile(f.students[0],id)).scan_state).toBe('clean');expect((await f.database.query('select count(*)::int n from app_private.file_scan_results where file_id=$1',[id])).rows[0].n).toBe(2);
 }finally{await infra.worker.end();await f.close();}
},60000);

/** Download through the real content route with the caller's own session cookie. */
async function downloadOverHttp(client: { auth: { getSession(): Promise<{ data: { session: unknown } }> } }, fileId: string) {
  const config = loadLocalSupabase(), origin = 'http://localhost:3000';
  vi.stubEnv('APP_ENV', 'test');
  vi.stubEnv('APP_BASE_URL', origin);
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', config.url);
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY', config.publishable_key);
  vi.stubEnv('SUPABASE_SECRET_KEY', config.secret_key);
  vi.stubEnv('WORKER_DATABASE_URL', config.worker_database_url!);
  try {
    const request = new NextRequest(`${origin}/api/v1/files/${fileId}/content`);
    const session = (await client.auth.getSession()).data.session;
    request.cookies.set(`sb-${new URL(config.url).hostname.split('.')[0]}-auth-token`, `base64-${Buffer.from(JSON.stringify(session)).toString('base64url')}`);
    const response = await readFileContent(request, { params: Promise.resolve({ id: fileId }) });
    return { status: response.status, bytes: Buffer.from(await response.arrayBuffer()) };
  } finally {
    vi.unstubAllEnvs();
  }
}

test('GT-407 group classmates download the shared worksheet but never another learner\'s private question', async () => {
  const f = await groupRemovalFixture(3, true, { isolatedLearners: true }), infra = infrastructure();
  try {
    async function add(client: typeof f.tutor, purpose: string, parent: string) {
      const args = declaration(purpose, parent), made = await invokeFileCommandWithStatus(client, 'create_file_upload', args), id = made.data.file_id;
      await infra.content.upload(client, id, syntheticPdf);
      const done = await invokeFileCommandWithStatus(client, 'finalize_file_upload', { p_file_id: id, p_checksum_sha256: args.p_checksum_sha256, p_idempotency_key: randomUUID() });
      expect(await runFileScan(done.data.scan_job_id)).toBe('completed');
      return id as string;
    }
    const question = await add(f.students[0], 'private_preparation', f.seats[0]);
    const worksheet = await add(f.tutor, 'shared_handout', f.occurrenceId);
    const ready = await getFile(f.tutor, worksheet);
    await invokeFileCommandWithStatus(f.tutor, 'publish_shared_file', { p_file_id: worksheet, p_expected_version: ready.version, p_idempotency_key: randomUUID() });

    for (const index of [0, 1, 2]) {
      const shared = await downloadOverHttp(f.students[index], worksheet);
      expect(shared.status).toBe(200);
      expect(shared.bytes).toEqual(syntheticPdf);
    }
    expect((await downloadOverHttp(f.students[0], question)).bytes).toEqual(syntheticPdf);
    for (const index of [1, 2]) {
      const denied = await downloadOverHttp(f.students[index], question);
      expect(denied.status).toBe(404);
      expect(denied.bytes.includes(syntheticPdf)).toBe(false);
      await expect(getFile(f.students[index], question)).rejects.toThrow('NOT_FOUND');
      const visible = (await listFiles(f.students[index], { enrollment_id: f.seats[index] })).items.map(item => item.file_id);
      expect(visible).not.toContain(question);
    }
  } finally {
    await infra.worker.end();
    await f.close();
  }
}, 120_000);
