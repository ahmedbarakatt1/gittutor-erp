import{randomUUID}from'node:crypto';import{expect,test}from'vitest';
import{anonymousClient,authClient,adminDatabase}from'../helpers/supabase';import{raceBookingCalls}from'../helpers/booking';
import{invokeSupportCommand,getConversation,listConversations}from'../../src/modules/support/commands';
test('anonymous website FAQ hands off atomically and keeps private staff notes out of the public transcript',async()=>{
 const visitor=anonymousClient(),peer=anonymousClient(),staff=await authClient('cs_a'),otherStaff=await authClient('admin_a');expect((await visitor.auth.signInAnonymously()).error).toBeNull();expect((await peer.auth.signInAnonymously()).error).toBeNull();
 try{const made=(await invokeSupportCommand(visitor,'start_conversation',{p_channel:'website',p_topic:'Synthetic booking help',p_source_token:'synthetic-website',p_idempotency_key:randomUUID()})).data,id=made.conversation_id;
 await invokeSupportCommand(visitor,'submit_message',{p_conversation_id:id,p_client_message_id:randomUUID(),p_text:'How do I book a session?',p_idempotency_key:randomUUID()});let thread=await getConversation(visitor,id);expect(thread.state).toBe('bot');expect(thread.messages.some(m=>m.author==='bot'&&m.text.includes('quote'))).toBe(true);
 await expect(getConversation(peer,id)).rejects.toThrow('FORBIDDEN');await expect(listConversations(visitor,true)).rejects.toThrow('FORBIDDEN');
 await invokeSupportCommand(visitor,'submit_message',{p_conversation_id:id,p_client_message_id:randomUUID(),p_text:'I need a refund and a human',p_idempotency_key:randomUUID()});thread=await getConversation(visitor,id);expect(thread).toMatchObject({state:'waiting',bot_paused:true});const botCount=thread.messages.filter(m=>m.author==='bot').length;
 const results=await raceBookingCalls([staff,otherStaff].map(client=>({client,name:'claim_conversation',args:{p_conversation_id:id,p_expected_version:thread.version,p_idempotency_key:randomUUID()}})));expect(results.filter(row=>!row.error)).toHaveLength(1);
 const winner=results[0].error?otherStaff:staff,loser=results[0].error?staff:otherStaff;thread=await getConversation(winner,id);
 await invokeSupportCommand(winner,'add_conversation_note',{p_conversation_id:id,p_private_note:'PRIVATE_COMPENSATION_CANARY_25000',p_expected_version:thread.version,p_idempotency_key:randomUUID()});thread=await getConversation(winner,id);expect(thread.private_notes?.[0].text).toBe('PRIVATE_COMPENSATION_CANARY_25000');
 await expect(invokeSupportCommand(loser,'reply_to_conversation',{p_conversation_id:id,p_text:'stale owner reply',p_template_id:null,p_template_parameters:[],p_expected_version:thread.version,p_idempotency_key:randomUUID()})).rejects.toThrow('OWNER_REQUIRED');
 await invokeSupportCommand(visitor,'submit_message',{p_conversation_id:id,p_client_message_id:randomUUID(),p_text:'How do I book?',p_idempotency_key:randomUUID()});const publicView=await getConversation(visitor,id);expect(publicView.messages.filter(m=>m.author==='bot')).toHaveLength(botCount);expect(JSON.stringify(publicView)).not.toMatch(/PRIVATE_COMPENSATION|private_notes|25000/);
 thread=await getConversation(winner,id);await invokeSupportCommand(winner,'reply_to_conversation',{p_conversation_id:id,p_text:'We are reviewing your request securely.',p_template_id:null,p_template_parameters:[],p_expected_version:thread.version,p_idempotency_key:randomUUID()});thread=await getConversation(winner,id);await invokeSupportCommand(winner,'resolve_conversation',{p_conversation_id:id,p_resolution_code:'answered',p_private_note:'Resolved synthetic case',p_expected_version:thread.version,p_idempotency_key:randomUUID()});
 await invokeSupportCommand(visitor,'submit_message',{p_conversation_id:id,p_client_message_id:randomUUID(),p_text:'One further question',p_idempotency_key:randomUUID()});expect(await getConversation(visitor,id)).toMatchObject({state:'waiting',bot_paused:true,owner_id:null});
 const db=await adminDatabase();try{expect((await db.query('select count(*)::int count from app_private.support_ownership_history where conversation_id=$1',[id])).rows[0].count).toBeGreaterThan(0);}finally{await db.end();}
 }finally{await Promise.all([visitor,peer,staff,otherStaff].map(c=>c.auth.signOut({scope:'local'})));}
},60000);

test('GT-1106 two agents claiming one handoff leave one owner, one active case and one workload increment', async () => {
  const visitor = anonymousClient(), agents = [await authClient('cs_a'), await authClient('admin_a')], database = await adminDatabase();
  expect((await visitor.auth.signInAnonymously()).error).toBeNull();
  try {
    const id = (await invokeSupportCommand(visitor, 'start_conversation', { p_channel: 'website', p_topic: 'Synthetic simultaneous claim', p_source_token: 'synthetic-website', p_idempotency_key: randomUUID() })).data.conversation_id;
    await invokeSupportCommand(visitor, 'submit_message', { p_conversation_id: id, p_client_message_id: randomUUID(), p_text: 'I need a human please', p_idempotency_key: randomUUID() });
    const waiting = await getConversation(visitor, id);
    expect(waiting.state).toBe('waiting');
    const accounts = await Promise.all(agents.map(async agent => (await agent.auth.getUser()).data.user!.id));
    const workload = async () => Promise.all(accounts.map(async account => (await database.query(
      "select count(*)::int n from app_private.conversations where owner_account_id=$1 and state in ('assigned','escalated')", [account],
    )).rows[0].n as number));
    const before = await workload();
    const results = await raceBookingCalls(agents.map(client => ({ client, name: 'claim_conversation', args: { p_conversation_id: id, p_expected_version: waiting.version, p_idempotency_key: randomUUID() } })));
    expect(results.filter(result => !result.error)).toHaveLength(1);
    const winner = results.findIndex(result => !result.error);
    expect((await workload()).map((count, index) => count - before[index])).toEqual(accounts.map((_, index) => (index === winner ? 1 : 0)));
    expect((await database.query('select state, owner_account_id from app_private.conversations where id=$1', [id])).rows).toEqual([{ state: 'assigned', owner_account_id: accounts[winner] }]);
    expect((await database.query('select new_owner_id from app_private.support_ownership_history where conversation_id=$1', [id])).rows).toEqual([{ new_owner_id: accounts[winner] }]);
  } finally {
    await Promise.all(agents.map(agent => agent.auth.signOut({ scope: 'local' })));
    await database.end();
  }
}, 60000);
