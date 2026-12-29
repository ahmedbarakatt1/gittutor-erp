import { expect,test,vi } from 'vitest';
vi.mock('server-only',()=>({}));
import { createHash,randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { calendarFixture } from '../helpers/calendar';
import { bookingFixture } from '../helpers/booking';
import { loadLocalSupabase } from '../helpers/supabase';
import { syntheticPdf,runFileScan } from '../helpers/files';
import { createFileContentService } from '../../src/server/files';
import { parseServerConfig } from '../../src/server/config';
import { getTutorReassignment,invokeTeachingCommandWithStatus } from '../../src/modules/teaching/operations';
import { invokeFileCommandWithStatus } from '../../src/modules/files/commands';
import {getTutorStatement,invokePayrollCommandWithStatus,listTutorAwards} from '../../src/modules/tutor_pay/payroll';
test('reviewed all-party reassignment preserves source charges and assignment history while moving private material access',async()=>{
 // This scenario creates a lasting guardian link. Never make the shared
 // learner C a guardian of learner A in unrelated booking and finance tests.
 const f=await calendarFixture({ isolatedLearners: true }),replacement=await bookingFixture();const config=loadLocalSupabase(),worker=new Pool({connectionString:config.worker_database_url});
 try{await replacement.availability();const source=(await f.database.query('select * from app_private.occurrences where id=$1',[f.occurrenceId])).rows[0];const beforeCharges=(await f.database.query('select * from finance_private.charges where enrollment_id=$1',[f.enrollmentId])).rows;
 const before=await f.rpc('get_occurrence_meeting',{p_occurrence_id:f.occurrenceId,p_view:'tutor',p_learner_id:null},f.tutor);
 expect(before).toMatchObject({can_join:false,join_path:null,reason:'INSTRUCTOR_LINK_REQUIRED',meeting_status:'not_requested',integration_state:'manual',occurrence_version:source.version,meeting_generation:source.version});
 const prefix='https://session.example.test/Room/AbC?Code=KeepCase&n=',suffix='#Section';
 const roomUrl=prefix+'Z'.repeat(2048-prefix.length-suffix.length)+suffix;
 expect(roomUrl).toHaveLength(2048);expect(new URL(roomUrl).username).toBe('');expect(new URL(roomUrl).password).toBe('');expect(new URL(roomUrl).search).toContain('Code=KeepCase');expect(new URL(roomUrl).hash).toBe('#Section');
 for (const p_meet_url of ['https://user:secret@session.example.test/Room/AbC','https://user@session.example.test/Room/AbC','http://session.example.test/Room/AbC',roomUrl+'Z']) await expect(f.rpc('set_instructor_meet_link',{p_occurrence_id:f.occurrenceId,p_meet_url,p_expected_version:source.version,p_idempotency_key:randomUUID()},f.tutor)).rejects.toThrow('VALIDATION_ERROR');
 const originalLink = {p_occurrence_id:f.occurrenceId,p_meet_url:roomUrl,p_expected_version:source.version,p_idempotency_key:randomUUID()};
 const saved = await f.rpc('set_instructor_meet_link',originalLink,f.tutor);
 expect(await f.rpc('set_instructor_meet_link',originalLink,f.tutor)).toEqual(saved);
 expect(await f.rpc('get_meeting_access',{p_occurrence_id:f.occurrenceId,p_view:'customer',p_learner_id:null},f.learner)).toMatchObject({join_url:roomUrl,integration_state:'manual',occurrence_version:saved.version,meeting_generation:saved.version});
 expect(await f.rpc('get_meeting_access',{p_occurrence_id:f.occurrenceId,p_view:'tutor',p_learner_id:null},f.tutor)).toMatchObject({join_url:roomUrl,integration_state:'manual',meeting_generation:saved.version});
 expect(JSON.stringify(await f.rpc('get_occurrence_meeting',{p_occurrence_id:f.occurrenceId,p_view:'admin',p_learner_id:null},f.admin))).not.toContain(roomUrl);
 await expect(f.rpc('get_meeting_access',{p_occurrence_id:f.occurrenceId,p_view:'admin',p_learner_id:null},f.admin)).rejects.toThrow(/STATE_CONFLICT|FORBIDDEN/);
 await expect(f.rpc('get_meeting_access',{p_occurrence_id:f.occurrenceId,p_view:'customer',p_learner_id:null},f.students[1])).rejects.toThrow('NOT_FOUND');
 const guardian=f.students[2];
 const {items}=await f.rpc('get_my_verified_contacts',{},guardian);
 const invitation=await f.rpc('create_guardian_invitation',{p_contact_id:(items as {contact_id:string}[])[0].contact_id,p_scopes:['booking'],p_expires_at:new Date(Date.now()+60 * 60 * 1000).toISOString(),p_idempotency_key:randomUUID()},f.learner);
 const {rows:[event]}=await f.database.query("select payload->>'single_use_token' token from app_private.domain_events where event_type='guardian_invitation_created' and aggregate_id=$1",[invitation.invitation_id]);
 await f.rpc('accept_guardian_invitation',{p_invitation_id:invitation.invitation_id,p_single_use_token:event.token,p_expected_version:1,p_idempotency_key:randomUUID()},guardian);
 await expect(f.rpc('get_meeting_access',{p_occurrence_id:f.occurrenceId,p_view:'customer',p_learner_id:f.learnerId},guardian)).rejects.toThrow(/NOT_FOUND|FORBIDDEN|STATE_CONFLICT/);
 expect((await f.database.query("select count(*)::int n from app_private.domain_events e join app_private.outbox_jobs j on j.event_id=e.id where e.aggregate_id=$1 and j.purpose='calendar.sync'",[f.occurrenceId])).rows[0].n).toBe(0);
 const created=await f.rpc('propose_tutor_reassignment',{p_occurrence_id:f.occurrenceId,p_new_tutor_id:replacement.tutorId,p_new_fee_minor:25000,p_old_tutor_compensation_minor:10000,p_expires_at:new Date(Date.now()+600000).toISOString(),p_reason:'Reviewed cover with exact separate tutor terms',p_expected_version:saved.version,p_idempotency_key:randomUUID()});const proposalId=created.proposal_id as string;
 const content=createFileContentService(worker,parseServerConfig({APP_ENV:'test',NEXT_PUBLIC_SUPABASE_URL:config.url,NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY:config.publishable_key,SUPABASE_SECRET_KEY:config.secret_key}));const checksum=createHash('sha256').update(syntheticPdf).digest('hex');const uploaded=await invokeFileCommandWithStatus(f.learner,'create_file_upload',{p_purpose:'private_preparation',p_parent_id:f.enrollmentId,p_evidence_action:null,p_filename:'private-question.pdf',p_declared_type:'application/pdf',p_size_bytes:syntheticPdf.length,p_checksum_sha256:checksum,p_idempotency_key:randomUUID()});await content.upload(f.learner,uploaded.data.file_id,syntheticPdf);const scan=await invokeFileCommandWithStatus(f.learner,'finalize_file_upload',{p_file_id:uploaded.data.file_id,p_checksum_sha256:checksum,p_idempotency_key:randomUUID()});await runFileScan(scan.data.scan_job_id);expect(Buffer.from((await content.download(f.tutor,uploaded.data.file_id)).bytes)).toEqual(syntheticPdf);await expect(content.download(replacement.tutor,uploaded.data.file_id)).rejects.toThrow('NOT_FOUND');
 for(const [client,view] of [[f.learner,'customer'],[f.tutor,'tutor'],[replacement.tutor,'tutor']] as const){const terms=await getTutorReassignment(client,proposalId,{view});if(view==='customer'){
  expect(terms.view).toBe('customer');if(terms.view!=='customer')throw new Error('WRONG_CUSTOMER_PROJECTION');
  expect(Object.keys(terms.terms).sort()).toEqual(['kind','learner_id','enrollment_id','source_quote_id','policy_version_id','customer_price_minor','currency','charges_unchanged'].sort());
  expect(terms.terms.customer_price_minor).toBe(50000);
  // Match private JSON fields, not random hexadecimal IDs/hashes containing "fee".
  expect(JSON.stringify(terms)).not.toMatch(/"(?:amount_minor|fee|fee_minor|compensation|old_tutor_compensation_minor|new_fee_minor)"\s*:/);
 }else if(terms.view==='tutor')expect(terms.terms.amount_minor).toBe(client===f.tutor?10000:25000);await invokeTeachingCommandWithStatus(client,'accept_tutor_reassignment',{p_proposal_id:proposalId,p_terms_hash:terms.terms_hash,p_expected_version:terms.version,p_idempotency_key:randomUUID()});}
 const admin=await getTutorReassignment(f.admin,proposalId,{view:'admin'});expect(admin.can_approve).toBe(true);await invokeTeachingCommandWithStatus(f.admin,'approve_tutor_reassignment',{p_proposal_id:proposalId,p_terms_hash:admin.terms_hash,p_expected_version:admin.version,p_idempotency_key:randomUUID()});const approved=await getTutorReassignment(f.admin,proposalId,{view:'admin'});const args={p_proposal_id:proposalId,p_expected_version:approved.version,p_idempotency_key:randomUUID()};const committed=await invokeTeachingCommandWithStatus(f.admin,'commit_tutor_reassignment',args);expect(await invokeTeachingCommandWithStatus(f.admin,'commit_tutor_reassignment',args)).toEqual(committed);
 const assignments=(await f.database.query('select tutor_id,active from app_private.tutor_assignments where occurrence_id=$1 order by version',[f.occurrenceId])).rows;expect(assignments).toEqual([{tutor_id:f.tutorId,active:false},{tutor_id:replacement.tutorId,active:true}]);expect((await f.database.query('select * from finance_private.charges where enrollment_id=$1',[f.enrollmentId])).rows).toEqual(beforeCharges);expect((await f.database.query('select amount_minor,state from finance_private.tutor_reassignment_obligations where proposal_id=$1',[proposalId])).rows).toEqual([{amount_minor:'10000',state:'approved_pending_T08_posting'}]);await expect(content.download(f.tutor,uploaded.data.file_id)).rejects.toThrow('NOT_FOUND');expect(Buffer.from((await content.download(replacement.tutor,uploaded.data.file_id)).bytes)).toEqual(syntheticPdf);
 expect((await f.database.query('select instructor_meet_url from app_private.occurrences where id=$1',[f.occurrenceId])).rows[0].instructor_meet_url).toBeNull();
 const cleared=await f.rpc('get_occurrence_meeting',{p_occurrence_id:f.occurrenceId,p_view:'tutor',p_learner_id:null},replacement.tutor);
 expect(cleared).toMatchObject({can_join:false,join_path:null,reason:'INSTRUCTOR_LINK_REQUIRED',meeting_status:'not_requested',integration_state:'manual'});
 expect(cleared.meeting_generation).toBe(cleared.occurrence_version);
 expect(JSON.stringify(cleared)).not.toContain(roomUrl);
 await expect(f.rpc('get_meeting_access',{p_occurrence_id:f.occurrenceId,p_view:'customer',p_learner_id:null},f.learner)).rejects.toThrow('STATE_CONFLICT');
 await expect(f.rpc('get_meeting_access',{p_occurrence_id:f.occurrenceId,p_view:'tutor',p_learner_id:null},f.tutor)).rejects.toThrow('NOT_FOUND');
 await expect(f.rpc('set_instructor_meet_link',originalLink,f.tutor)).rejects.toThrow('FORBIDDEN');
 const awardArgs={p_occurrence_id:f.occurrenceId,p_reassignment_id:proposalId,p_amount_minor:10000,p_reason:'Post accepted outgoing tutor obligation',p_expected_version:(await f.database.query('select version from app_private.occurrences where id=$1',[f.occurrenceId])).rows[0].version,p_idempotency_key:randomUUID()};
 const award=await invokePayrollCommandWithStatus(f.admin,'approve_reassignment_award',awardArgs);expect(await invokePayrollCommandWithStatus(f.admin,'approve_reassignment_award',awardArgs)).toEqual(award);
 expect(await getTutorStatement(f.tutor)).toMatchObject({earned_minor:10000,owed_minor:10000});expect(await getTutorStatement(replacement.tutor)).toMatchObject({earned_minor:0,owed_minor:0});
 expect((await listTutorAwards(f.tutor)).items).toContainEqual(expect.objectContaining({reassignment_id:proposalId,earning_id:(award.data as {earning_id:string}).earning_id,amount_minor:10000}));
 expect((await f.learner.rpc('list_tutor_awards',{})).error?.message).toBe('FORBIDDEN');
 }finally{await worker.end();await replacement.close();await f.close();}
},90000);
