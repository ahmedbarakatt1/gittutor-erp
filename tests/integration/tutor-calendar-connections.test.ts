import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'vitest';
import { adminDatabase } from '../helpers/supabase';

// The optional rehearsal applies only this migration inside the suite's rollback.
// Never reset/migrate a shared dev database to run these tests.
let db: Client;
type Actor = { sub: string; session_id: string; tutor: string; email: string };
async function fixture(): Promise<Actor> {
  const sub = randomUUID(), session_id = randomUUID(), tutor = randomUUID();
  const email = `${sub}@example.test`;
  await db.query('insert into auth.users(id,email,email_confirmed_at,is_anonymous) values($1,$2,now(),false)', [sub,email]);
  await db.query('insert into auth.sessions(id,user_id) values($1,$2)', [session_id,sub]);
  await db.query("insert into app_private.account_roles(account_id,role,reason) values($1,'tutor','synthetic test')", [sub]);
  await db.query('insert into app_private.tutors(id,account_id) values($1,$2)', [tutor,sub]);
  const profile = randomUUID();
  await db.query(`insert into app_private.tutor_profile_versions(id,tutor_id,display_name,subject_ids,bio,state,created_by,version)
    values($1,$2,'Synthetic tutor','{}','Test','approved',$3,1)`, [profile,tutor,sub]);
  await db.query('update app_private.tutors set approved_profile_version_id=$1 where id=$2',[profile,tutor]);
  return { sub, session_id, tutor, email };
}
async function actor(a: Actor) {
  await db.query('reset role');
  await db.query("select set_config('request.jwt.claims',$1,true)",[JSON.stringify({sub:a.sub, session_id:a.session_id})]);
  await db.query('set local role authenticated');
}
async function denied(fn: () => Promise<unknown>, reason: RegExp) {
  await db.query('savepoint denied');
  try { await expect(fn()).rejects.toThrow(reason); }
  finally { await db.query('rollback to savepoint denied; release savepoint denied'); }
}
const current = async () => (await db.query('select api.get_my_tutor_calendar() r')).rows[0].r;
const mutate = async (action: string, id: string | null, version: number | null, key: string = randomUUID()) =>
  (await db.query('select api.mutate_tutor_calendar($1,$2,$3,$4) r',[action,id,version,key])).rows[0].r;
beforeAll(async () => {
  db = await adminDatabase();
  // The local postgres fixture login administers but cannot SET the worker
  // role by default. Test its actual effective privileges inside rollback;
  // do not grant this role to a browser principal or change any login.
  await db.query("begin; set local lock_timeout='5s'; grant git_tutor_worker to current_user with set true, inherit false");
  if (process.env.REHEARSE_TUTOR_CALENDAR_CONNECTIONS === '1') {
    await db.query(await readFile('supabase/migrations/20261209140000_tutor_calendar_connections.sql','utf8'));
  }
});
afterAll(async () => { if (db) { try { await db.query('rollback'); } finally { await db.end(); } } });
beforeEach(async () => { await db.query('savepoint scenario'); });
afterEach(async () => { await db.query('rollback to savepoint scenario; release savepoint scenario'); });

test('a verified approved tutor reads only their own calendar and mutates it with fenced retries', async () => {
  const a = await fixture(), b = await fixture();
  await actor(a);
  expect(await current()).toEqual({connection_id:null,version:0,state:'not_connected',organizer_email:null,integration_state:'simulated',last_verified_at:null});
  const key = randomUUID();
  const first = await mutate('connect',null,null,key);
  expect(await mutate('connect',null,null,key)).toEqual(first);
  const record = await current();
  expect(record).toMatchObject({version:1,state:'connected',integration_state:'simulated',organizer_email:a.email,last_verified_at:null});
  await actor(b);
  expect((await current()).connection_id).toBeNull();
  await denied(() => mutate('disconnect',record.connection_id,1), /NOT_FOUND/);
  await actor(a);
  await denied(() => mutate('disconnect',record.connection_id,1,key), /IDEMPOTENCY_CONFLICT/);
  await mutate('recheck',record.connection_id,1);
  expect((await current()).last_verified_at).toEqual(expect.any(String));
  await mutate('disconnect',record.connection_id,(await current()).version);
  expect((await current()).state).toBe('revoked');
  await denied(() => mutate('reconnect',record.connection_id,1), /VERSION_CONFLICT/);
  await mutate('reconnect',record.connection_id,(await current()).version);
  expect(await current()).toMatchObject({connection_id:record.connection_id,state:'connected'});
});

type Consent = { request_id: string; connection_id: string; expires_at: string };
const start = async (id: string | null = null, version: number | null = null, key: string = randomUUID()): Promise<Consent> =>
  (await db.query('select api.begin_tutor_calendar_consent($1,$2,$3) r',[id,version,key])).rows[0].r;
const claim = (r: Consent) => db.query('select api.claim_tutor_calendar_consent($1,$2)',[r.request_id,r.connection_id]);
const envelope = {v:1,alg:'A256GCM',kid:'test',nonce:'A'.repeat(16),tag:'A'.repeat(22),ciphertext:'AA'};
const finish = async (r: Consent, subject: string, email: string, verified: boolean, body: unknown = envelope) =>
  (await db.query('select app_private.finish_tutor_calendar_consent($1,$2,$3,$4,$5,$6,$7,$8) r',
    [r.request_id,r.connection_id,randomUUID(),email,body,'test',subject,verified])).rows[0].r;
async function worker() {
  await db.query('reset role');
  // The trusted callback uses its worker login; no browser-supplied claims.
  await db.query("select set_config('request.jwt.claims','',true)");
  await db.query('set local role git_tutor_worker');
  expect((await db.query('select current_user as who')).rows[0].who).toBe('git_tutor_worker');
}

test('consent is session-bound, claimed once before exchange, then reauthorized and fenced on finish', async () => {
  const a = await fixture(), b = await fixture();
  await db.query("update app_private.environment_metadata set environment='production' where singleton");
  await actor(a);
  await denied(() => mutate('connect',null,null), /FORBIDDEN/);
  const key = randomUUID(), r = await start(null,null,key), subject = randomUUID();
  expect(await start(null,null,key)).toEqual(r);
  await denied(() => finish(r,subject,a.email,true), /permission denied/);
  await worker();
  await denied(() => finish(r,subject,a.email,true), /AUTH_REQUIRED|STATE_CONFLICT/);
  await actor(b);
  await denied(() => claim(r), /AUTH_REQUIRED|NOT_FOUND/);
  await db.query('reset role');
  const secondSession = randomUUID();
  await db.query('insert into auth.sessions(id,user_id) values($1,$2)',[secondSession,a.sub]);
  await actor({...a, session_id:secondSession});
  await denied(() => claim(r), /AUTH_REQUIRED|NOT_FOUND/);
  await actor(a);
  await claim(r);
  await denied(() => claim(r), /AUTH_REQUIRED|STATE_CONFLICT|NOT_FOUND/);
  await worker();
  await denied(() => finish(r,subject,a.email,true,{refresh_token:'not-an-envelope'}), /VALIDATION_ERROR/);
  const saved = await finish(r,subject,a.email,true);
  expect(saved).toMatchObject({connection_id:r.connection_id,version:1});
  await denied(() => finish(r,subject,a.email,true), /AUTH_REQUIRED|STATE_CONFLICT/);
  await actor(a);
  const first = await current();
  expect(Object.keys(first).sort()).toEqual(['connection_id','integration_state','last_verified_at','organizer_email','state','version']);
  expect(first).toMatchObject({organizer_email:a.email,integration_state:'verified',state:'connected',last_verified_at:expect.any(String)});
  const stale = await start(r.connection_id,1);
  await claim(stale);
  await mutate('disconnect',r.connection_id,1);
  await worker();
  await denied(() => finish(stale,subject,a.email,true), /VERSION_CONFLICT/);
  await actor(b);
  const second = await start(); await claim(second); await worker();
  // Neither a different email nor revocation relinquishes Google's stable subject.
  await denied(() => finish(second,subject,b.email,true), /STATE_CONFLICT/);
  await actor(a);
  const reconnect = await start(r.connection_id,2); await claim(reconnect); await worker();
  await denied(() => finish(reconnect,randomUUID(),a.email,true), /STATE_CONFLICT/);
  await finish(reconnect,subject,`renamed-${a.email}`,false);
  await actor(a);
  expect(await current()).toMatchObject({connection_id:r.connection_id,version:3,integration_state:'verification_required',last_verified_at:null});
  await db.query('reset role');
  expect((await db.query(`select calendar_id,google_subject,owner_tutor_id from app_private.provider_connections where id=$1`,[r.connection_id])).rows[0])
    .toEqual({calendar_id:'primary',google_subject:subject,owner_tutor_id:a.tutor});
});

test('legacy admin commands cannot list, adopt, recheck, reconnect or revoke instructor grants, even for a dual-role account', async () => {
  const dual = await fixture();
  await db.query("insert into app_private.account_roles(account_id,role,reason) values($1,'admin','synthetic dual role')",[dual.sub]);
  await actor(dual);
  const {connection_id:id} = await mutate('connect',null,null);
  expect((await db.query('select api.list_calendar_connections() r')).rows[0].r.map((c: {connection_id:string}) => c.connection_id)).not.toContain(id);
  expect((await db.query('select api.get_calendar_connection() r')).rows[0].r.connection_id).not.toBe(id);
  await denied(() => db.query('select api.revoke_calendar_connection($1,1,$2)',[id,randomUUID()]), /NOT_FOUND/);
  await denied(() => db.query('select api.reconnect_fake_calendar_organizer($1,1,$2)',[id,randomUUID()]), /NOT_FOUND/);
  await db.query('reset role');
  await denied(() => db.query('select app_private.record_simulated_room_check($1,$2,$3,1,$4)',[dual.sub,dual.session_id,id,randomUUID()]), /NOT_FOUND/);
  await denied(() => db.query('update app_private.provider_connections set owner_tutor_id=null where id=$1',[id]), /IMMUTABLE_RECORD/);
  // Exercise the implicit admin default, not only explicit-ID mutations.
  await db.query("update app_private.provider_connections set state='revoked' where owner_tutor_id is null and mode='fake' and state='connected'");
  await actor(dual);
  const legacy = (await db.query('select api.connect_fake_calendar($1) r',[randomUUID()])).rows[0].r;
  expect(legacy.connection_id).not.toBe(id);
  await denied(() => mutate('disconnect',legacy.connection_id,1), /NOT_FOUND/);
  await db.query('reset role');
  await denied(() => db.query('update app_private.provider_connections set owner_tutor_id=$1 where id=$2',[dual.tutor,legacy.connection_id]), /IMMUTABLE_RECORD/);
});

test('legacy Google consent never adopts a tutor request or an instructor subject', async () => {
  const dual = await fixture();
  await db.query("insert into app_private.account_roles(account_id,role,reason) values($1,'admin','synthetic dual role')",[dual.sub]);
  await actor(dual);
  const r = await start(), subject = randomUUID();
  await denied(() => db.query('select api.get_calendar_connection_request($1)',[r.request_id]), /NOT_FOUND/);
  await claim(r); await worker();
  const adminFinish = (request: Consent) => db.query('select app_private.record_calendar_organizer($1,$2,$3,$4,$5,$6,$7,$8)',
    [request.request_id,request.connection_id,randomUUID(),dual.email,'primary',envelope,'test',subject]);
  await denied(() => adminFinish(r), /AUTH_REQUIRED/);
  await denied(() => finish(r,subject,dual.email,true), /FORBIDDEN/);
  await finish(r,subject,dual.email,false);
  await actor(dual);
  expect(await current()).toMatchObject({state:'preview_connected',last_verified_at:null,integration_state:'verification_required'});
  await denied(() => db.query('select api.create_calendar_reconnection_request($1,1,$2)',[r.connection_id,randomUUID()]), /NOT_FOUND/);
  const legacy = (await db.query('select api.create_calendar_connection_request($1) r',[randomUUID()])).rows[0].r;
  await denied(() => claim(legacy), /AUTH_REQUIRED|NOT_FOUND/);
  await worker();
  await denied(() => adminFinish(legacy), /STATE_CONFLICT/);
});

test('new and restored grants wake only relevant booking jobs, and ordinary wakes do not swallow retirement jobs', async () => {
  const a = await fixture(), b = await fixture();
  async function slot(tutor: string) {
    return (await db.query(`insert into app_private.occurrences(id,offer_id,tutor_id,format,capacity,duration_minutes,start_at,end_at,time_zone,
      policy_version_id,pricing_version_id,availability_version,confirmation_deadline_at,state)
      select gen_random_uuid(),offer_id,$1,'private',1,60,now()+interval '5 days',now()+interval '5 days 1 hour',time_zone,
      policy_version_id,pricing_version_id,availability_version,now()+interval '1 day','confirmed' from app_private.occurrences limit 1 returning id`,[tutor])).rows[0].id;
  }
  const own = await slot(a.tutor), other = await slot(b.tutor), pinned = await slot(a.tutor);
  const legacy = randomUUID();
  await db.query(`insert into app_private.provider_connections(id,provider,mode,state,approved_by,organizer_email,calendar_id)
    values($1,'google','fake','connected',$2,'legacy@example.test','legacy@example.test')`,[legacy,a.sub]);
  await db.query(`insert into app_private.calendar_events(occurrence_id,connection_id,connection_version,provider_event_id)
    values($1,$2,1,'synthetic')`,[pinned,legacy]);
  await db.query(`select app_private.enqueue_event(gen_random_uuid(),'calendar_room_retired',$1,
    jsonb_build_object('occurrence_id',$1::uuid,'retired_generation',1),'calendar.sync')`,[own]);
  const jobs = async () => (await db.query(`select e.aggregate_id from app_private.domain_events e join app_private.outbox_jobs j on j.event_id=e.id
    where e.event_type='calendar_connection_changed' and j.purpose='calendar.sync' and e.aggregate_id=any($1::uuid[])`,[[own,other,pinned]])).rows.map(r => r.aggregate_id);
  await actor(a); const c = await mutate('connect',null,null); await db.query('reset role');
  expect(await jobs()).toEqual([own]);
  await actor(a); await mutate('disconnect',c.connection_id,1); await mutate('reconnect',c.connection_id,2); await db.query('reset role');
  expect(await jobs()).toEqual([own]); // already pending, not duplicated
});

test('all instructor commands including claimed callback and idempotency replay check current eligibility', async () => {
  const a = await fixture(); await actor(a);
  const r = await start(), unspent = await start(); await claim(r);
  const key = randomUUID(); const fake = await mutate('connect',null,null,key);
  async function rejectAll(change: string, args: string[], reason: RegExp) {
    await db.query('reset role; savepoint lost_authority');
    await db.query(change,args); await actor(a);
    await denied(current,reason);
    await denied(() => mutate('connect',null,null,key),reason);
    await denied(() => mutate('disconnect',fake.connection_id,1),reason);
    await denied(() => start(),reason);
    await denied(() => claim(unspent),reason);
    await worker(); await denied(() => finish(r,randomUUID(),a.email,false),reason);
    await db.query('rollback to savepoint lost_authority; release savepoint lost_authority');
  }
  await rejectAll("update app_private.account_roles set revoked_at=now() where account_id=$1 and role='tutor'",[a.sub],/FORBIDDEN/);
  await rejectAll('update app_private.tutors set approved_profile_version_id=null where id=$1',[a.tutor],/FORBIDDEN/);
  await rejectAll('update auth.users set email_confirmed_at=null where id=$1',[a.sub],/VERIFIED_ACCOUNT_REQUIRED/);
  await rejectAll("update auth.sessions set not_after=now()-interval '1 minute' where id=$1",[a.session_id],/AUTH_REQUIRED|SESSION_REVOKED/);
});

test('expired claims, swapped IDs, raw grants and direct table access fail closed', async () => {
  const a = await fixture(); await actor(a);
  const r = await start(), other = await start(); await claim(r);
  await denied(() => claim({...other,connection_id:r.connection_id}),/AUTH_REQUIRED|NOT_FOUND/);
  await db.query('reset role');
  await db.query("update app_private.tutor_calendar_consent_requests set expires_at=now()-interval '1 minute' where id=any($1::uuid[])",[[r.request_id,other.request_id]]);
  await actor(a); await denied(() => claim(other),/AUTH_REQUIRED|NOT_FOUND/);
  await worker(); await denied(() => finish(r,randomUUID(),a.email,false),/AUTH_REQUIRED/);
  await denied(() => db.query('select id from app_private.tutor_calendar_consent_requests limit 1'),/permission denied/);
  await db.query('reset role');
  const acl = (await db.query(`select role,
    has_function_privilege(role,'api.get_my_tutor_calendar()','EXECUTE') as projection,
    has_function_privilege(role,'api.begin_tutor_calendar_consent(uuid,integer,text)','EXECUTE') as begin_consent,
    has_function_privilege(role,'api.claim_tutor_calendar_consent(uuid,uuid)','EXECUTE') as claim,
    has_function_privilege(role,'api.mutate_tutor_calendar(text,uuid,integer,text)','EXECUTE') as mutate,
    has_function_privilege(role,'app_private.finish_tutor_calendar_consent(uuid,uuid,uuid,text,jsonb,text,text,boolean)','EXECUTE') as finish,
    has_table_privilege(role,'app_private.tutor_calendar_consent_requests','SELECT,INSERT,UPDATE,DELETE') as raw,
    has_table_privilege(role,'app_private.provider_credential_versions','SELECT,INSERT,UPDATE,DELETE') as secrets
    from unnest(array['anon','authenticated','service_role','git_tutor_worker']) role`)).rows;
  for (const row of acl) {
    const pub = row.role==='authenticated';
    expect(row).toEqual({role:row.role,projection:pub,begin_consent:pub,claim:pub,mutate:pub,finish:row.role==='git_tutor_worker',raw:false,secrets:false});
  }
});
