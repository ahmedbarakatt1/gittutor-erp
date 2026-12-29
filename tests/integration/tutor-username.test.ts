import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, test } from 'vitest';
import { adminDatabase, authClient, loadLocalSupabase } from '../helpers/supabase';

const handle = () => `tutor.${randomBytes(6).toString('hex')}`;
const digest = () => randomBytes(32).toString('hex');

test('only admins can issue tutor names; one concurrent claim commits one invitation, cancellation blocks acceptance', async () => {
  const config = loadLocalSupabase();
  if (!config.worker_database_url) throw new Error('LOCAL_WORKER_REQUIRED');
  const admin = await authClient('admin_a');
  const tutor = await authClient('tutor_a');
  const db = await adminDatabase();
  const worker = new Pool({ connectionString: config.worker_database_url });
  try {
    const name = handle();
    const args = { p_username: name, p_digest: digest(), p_key: randomUUID() };
    const issue = await admin.rpc('issue_tutor_username', args);
    expect(issue.error?.message).toBeUndefined();
    expect(issue.data.id).toBeTruthy();
    expect((await tutor.rpc('issue_tutor_username', { ...args, p_username: handle() })).error?.message).toBe('FORBIDDEN');
    expect((await tutor.rpc('tutor_username_status', { p_username: name })).error?.message).toBe('FORBIDDEN');
    expect((await admin.rpc('issue_tutor_username', args)).data).toEqual(issue.data);
    expect((await admin.rpc('issue_tutor_username', { ...args, p_username: handle() })).error?.message).toBe('IDEMPOTENCY_CONFLICT');
    expect((await admin.rpc('issue_tutor_username', { ...args, p_digest: digest(), p_key: randomUUID() })).error?.message).toBe('STATE_CONFLICT');
    const claim = async (hash: string, email: string) => (await worker.query('select app_private.claim_tutor_username($1,$2,$3) as ok', [name, hash, email])).rows[0].ok;
    const email = `${name}@example.test`;
    expect(await claim(digest(), email)).toBe(false);
    expect(await claim(args.p_digest, config.actors.admin_a.email)).toBe(false);
    expect((await Promise.all([claim(args.p_digest, email), claim(args.p_digest, `second.${email}`)])).sort()).toEqual([false, true]);
    const status = await admin.rpc('tutor_username_status', { p_username: name });
    expect(status.data.state).toBe('pending');
    expect(JSON.stringify(status.data)).not.toContain('@');
    const jobs = await db.query(`select i.id,i.role,e.payload from app_private.staff_invitations i join app_private.domain_events e on e.aggregate_id=i.id
      join app_private.outbox_jobs j on j.event_id=e.id where i.email=any($1) and j.purpose='identity.staff_invitation'`, [[email, `second.${email}`]]);
    expect(jobs.rows).toHaveLength(1);
    expect(jobs.rows[0].role).toBe('tutor');
    expect(JSON.stringify(jobs.rows)).not.toContain(args.p_digest);
    expect((await worker.query('select * from app_private.resolve_tutor_username($1)', [name])).rows).toEqual([]);
    const cancel = { p_id: issue.data.id };
    expect((await tutor.rpc('cancel_tutor_username', cancel)).error?.message).toBe('FORBIDDEN');
    expect((await admin.rpc('cancel_tutor_username', cancel)).error).toBeNull();
    expect((await worker.query('select app_private.get_staff_invitation_delivery($1) as delivery', [jobs.rows[0].id])).rows[0].delivery).toBeNull();
    const replacement = digest();
    const next = await admin.rpc('issue_tutor_username', { ...args, p_digest: replacement, p_key: randomUUID() });
    expect(next.error).toBeNull();
    expect((await admin.rpc('cancel_tutor_username', cancel)).error).toBeNull();
    expect((await admin.rpc('tutor_username_status', { p_username: name })).data.id).toBe(next.data.id);
    expect(await claim(args.p_digest, email)).toBe(false);
    await db.query("update app_private.tutor_usernames set expires_at=now()-interval '1 hour' where id=$1", [next.data.id]);
    expect((await admin.rpc('tutor_username_status', { p_username: name })).data.state).toBe('expired');
    expect(await claim(replacement, email)).toBe(false);
  } finally {
    await Promise.all([worker.end(), db.end(), admin.auth.signOut(), tutor.auth.signOut()]);
  }
});
