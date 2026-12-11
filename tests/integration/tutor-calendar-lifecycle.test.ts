import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect,test } from 'vitest';
import { adminDatabase } from '../helpers/supabase';
import type { CalendarDesired } from '../../src/server/providers/calendar';

// A rehearsal can apply the two additive migrations without committing either.
// Fixture queries and provider observations are synthetic; no provider network is used.
test('retired legacy and tutor rooms stay inaccessible across A → B → A, including delayed outcomes', async()=>{
  const db=await adminDatabase(); await db.query('begin');
  try {
    if(process.env.REHEARSE_TUTOR_CALENDAR_LIFECYCLE==='1') {
      for(const migration of ['20261209140000_tutor_calendar_connections','20261209150000_tutor_calendar_lifecycle'])
        await db.query(await readFile(`supabase/migrations/${migration}.sql`,'utf8'));
    }
    const tutors=(await db.query(`select t.id,t.account_id from app_private.tutors t where app_private.has_role(t.account_id,'tutor')
      and app_private.payment_verified_account(t.account_id) and t.approved_profile_version_id is not null and not exists
      (select 1 from app_private.provider_connections c where c.owner_tutor_id=t.id) limit 2`)).rows;
    expect(tutors).toHaveLength(2);
    const occurrence=randomUUID(),legacy=randomUUID();
    await db.query(`insert into app_private.occurrences(id,offer_id,tutor_id,format,capacity,duration_minutes,start_at,end_at,time_zone,
      policy_version_id,pricing_version_id,availability_version,confirmation_deadline_at,state)
      select $1,offer_id,$2,'private',1,60,'2081-06-01 10:00Z','2081-06-01 11:00Z',time_zone,policy_version_id,pricing_version_id,
      availability_version,'2081-05-31 10:00Z','confirmed' from app_private.occurrences limit 1`,[occurrence,tutors[0].id]);
    await db.query(`insert into app_private.provider_connections(id,provider,mode,state,calendar_id,organizer_email,approved_by)
      select $1,'google','fake','connected','legacy@example.test','legacy@example.test',account_id from app_private.account_roles
      where role='admin' and revoked_at is null and app_private.payment_verified_account(account_id) limit 1`,[legacy]);
    const lease=async(retired?:number)=>{
      const {rows:[{id}]}=await db.query(`select app_private.enqueue_event(gen_random_uuid(),$2,$1,
        jsonb_strip_nulls(jsonb_build_object('occurrence_id',$1::uuid,'retired_generation',$3::int)),'calendar.sync') id`,
        [occurrence,retired?'calendar_room_retired':'calendar_sync_requested',retired]);
      const token=randomUUID();await db.query("update app_private.outbox_jobs set state='leased',lease_token=$2,lease_expires_at=now()+interval '5 minutes' where id=$1",[id,token]);return {id,token};
    };
    type Lease=Awaited<ReturnType<typeof lease>>;
    const worker=async(sql:string,params:unknown[])=>(await db.query(sql,params)).rows[0].r;
    const prepare=async(j:Lease)=>worker('select app_private.prepare_calendar_sync($1,$2,$3) r',[occurrence,j.id,j.token]);
    const observe=async(j:Lease,d:CalendarDesired,outcome:string,code?:string)=>worker('select app_private.finalize_calendar_sync($1,$2,$3,$4,$5,$6,$7,$8) r',
      [occurrence,d.occurrence_version,d.connection_id,d.connection_version,d.meeting_generation,j.id,j.token,{outcome,provider_event_id:d.provider_event_id,
        safe_error_code:code,join_url:outcome==='ready'?`https://meet.example.test/${occurrence}/${d.meeting_generation}`:null}]);
    const change=async(index:number)=>{await db.query('update app_private.occurrences set tutor_id=$2,version=version+1 where id=$1',[occurrence,tutors[index].id]);};
    expect(await prepare(await lease())).toEqual({state:'suppressed',reason:'CALENDAR_CONNECTION_REQUIRED'});
    const grants=[randomUUID(),randomUUID()];
    for(const [i,t] of tutors.entries()) await db.query(`insert into app_private.provider_connections(id,owner_tutor_id,provider,mode,state,calendar_id,organizer_email,approved_by)
      values($1,$2,'google','fake','connected','primary',$3,$4)`,[grants[i],t.id,`primary-${i}@example.test`,t.account_id]);
    // Imported legacy pin exists before the new assignment policy. Never infer it from an email.
    await db.query(`insert into app_private.calendar_events(occurrence_id,connection_id,connection_version,provider_event_id)
      values($1,$2,1,'gt'||replace($1::uuid::text,'-',''))`,[occurrence,legacy]);
    const a=await lease(),old=(await prepare(a)).desired;
    expect(old.connection_id).toBe(legacy);expect((await observe(a,old,'ready')).applied).toBe(true);
    const delayed=await lease();await prepare(delayed);
    const expired=await lease();await prepare(expired);
    await db.query("update app_private.outbox_jobs set lease_expires_at=now()-interval '1 second' where id=$1",[expired.id]);
    await change(1);
    const active=async()=> (await db.query('select provider_event_id,join_url from app_private.calendar_events where occurrence_id=$1',[occurrence])).rows;
    expect(await active()).toEqual([]);
    const b=await lease(), now=(await prepare(b)).desired;
    expect(now.connection_id).toBe(grants[1]);expect(now.provider_event_id).not.toBe(old.provider_event_id);
    expect(now.meeting_generation).toBeGreaterThan(old.meeting_generation);
    expect((await observe(delayed,old,'unknown')).applied).toBe(false);
    expect((await observe(expired,old,'ready')).applied).toBe(false);
    expect((await db.query('select observation from app_private.calendar_observations where job_id=$1',[expired.id])).rows[0].observation)
      .toMatchObject({outcome:'ready',join_url:null});
    expect((await observe(b,now,'ready')).applied).toBe(true);
    const cleanup=await lease(old.meeting_generation),retired=(await prepare(cleanup)).desired;
    expect(retired).toMatchObject({action:'cancel',connection_id:legacy,provider_event_id:old.provider_event_id});
    await observe(cleanup,retired,'unknown');
    const recheck=await lease(old.meeting_generation);await observe(recheck,(await prepare(recheck)).desired,'absent');
    expect((await db.query(`select count(*)::int n from app_private.outbox_jobs j join app_private.domain_events e on e.id=j.event_id
      where e.aggregate_id=$1 and e.event_type='calendar_room_retired' and j.available_at>now()`,[occurrence])).rows[0].n).toBeGreaterThan(0);
    await change(0);expect(await active()).toEqual([]);
    const next=(await prepare(await lease())).desired;
    expect(next.connection_id).toBe(grants[0]);expect(new Set([old.provider_event_id,now.provider_event_id,next.provider_event_id]).size).toBe(3);
    expect(next.meeting_generation).toBeGreaterThan(now.meeting_generation);
    const retry=await lease(old.meeting_generation), target=(await prepare(retry)).desired;
    expect(target.provider_event_id).toBe(old.provider_event_id);await observe(retry,target,'revoked');
    expect(await active()).toEqual([{provider_event_id:next.provider_event_id,join_url:null}]);
    const before=await lease(), synced=(await prepare(before)).desired;
    await observe(before,synced,'ready');
    // Re-consent changes the grant version. Merely preparing the next sync
    // must not turn the old verified room back on before the provider answers.
    await db.query('update app_private.provider_connections set version=version+1 where id=$1',[grants[0]]);
    const final=await lease(), current=(await prepare(final)).desired;
    expect(current.provider_event_id).toBe(next.provider_event_id);
    expect((await active())[0].join_url).toBeNull();
    await observe(final,current,'failed','CALENDAR_AUTHORIZATION_REQUIRED');
    expect((await db.query('select state from app_private.provider_connections where id=$1',[grants[0]])).rows[0].state).toBe('reauthorization_required');
    expect(await prepare(await lease())).toMatchObject({state:'suppressed'});
    // A retired grant that was revoked is not replaced with the new tutor's credentials.
    await db.query("update app_private.provider_connections set state='revoked',version=version+1 where id=$1",[grants[1]]);
    expect(await prepare(await lease(now.meeting_generation))).toMatchObject({state:'suppressed',reason:'CALENDAR_CONNECTION_REQUIRED'});
    await db.query("update app_private.provider_connections set state='connected',version=version+1 where id=$1",[grants[1]]);
    expect((await prepare(await lease(now.meeting_generation))).desired).toMatchObject({action:'cancel',connection_id:grants[1],provider_event_id:now.provider_event_id});
    expect((await db.query(`select has_table_privilege('git_tutor_worker','app_private.calendar_retired_rooms','select') as worker_read,
      has_function_privilege('git_tutor_worker','app_private.calendar_prepare_retired(uuid,integer,uuid,uuid)','execute') as arbitrary_cleanup`)).rows[0])
      .toEqual({worker_read:false,arbitrary_cleanup:false});
  } finally {await db.query('rollback');await db.end();}
},60000);
