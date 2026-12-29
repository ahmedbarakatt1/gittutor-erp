import { expectSignedInAccount } from '../helpers/browser-auth';
import {randomUUID} from 'node:crypto';
import {expect,test,type Page} from '@playwright/test';
import {loadLocalSupabase} from '../helpers/supabase';
test.use({trace:'off',screenshot:'off',actionTimeout:10000});
function responseFor(page: Page, method: 'GET' | 'POST', path: string) {
  return page.waitForResponse(r => r.request().method() === method && new URL(r.url()).pathname === path);
}
test('a visitor links their conversation after sign-in and staff escalate, return and transfer it',async({browser},info)=>{
 test.setTimeout(90000);const contexts=await Promise.all([0,1,2,3].map(()=>browser.newContext({viewport:info.project.use.viewport})));const pages=await Promise.all(contexts.map(c=>c.newPage()));const[visitor,learner,staff,admin]=pages,topic=`Link and transfer ${randomUUID().slice(0,8)}`;
 try{await visitor.goto('/support');await visitor.getByRole('button',{name:'Start a conversation',exact:true}).click();await visitor.getByLabel('What can we help with?',{exact:true}).fill(topic);const created=visitor.waitForResponse(r=>new URL(r.url()).pathname==='/api/v1/support'&&r.request().method()==='POST');await visitor.getByRole('button',{name:'Start a conversation',exact:true}).click();const cid=(await(await created).json()).data.conversation_id;await expect(visitor.getByRole('heading',{name:topic,exact:true})).toBeVisible();
  await visitor.getByText('Keep this conversation after signing in',{exact:true}).click();await visitor.getByRole('button',{name:'Generate single-use code',exact:true}).click();const code=await visitor.getByTestId('conversation-link-code').innerText();
  for(const[page,label]of[[learner,'learner_a'],[staff,'cs_a'],[admin,'admin_a']]as const){const actor=loadLocalSupabase().actors[label];await page.goto('/login');await page.getByLabel('Email address',{exact:true}).fill(actor.email);await page.getByLabel('Password',{exact:true}).fill(actor.password);await page.getByRole('button',{name:'Sign in',exact:true}).click();await expectSignedInAccount(page, actor.id);}
  await learner.goto('/support');await learner.getByRole('button',{name:'Start a conversation',exact:true}).click();await learner.getByText('Link a previous conversation',{exact:true}).click();await learner.getByLabel('Original conversation reference',{exact:true}).fill(cid);await learner.getByLabel('Single-use conversation code',{exact:true}).fill(code);await learner.getByLabel('Learner for this conversation',{exact:true}).selectOption({index:1});await learner.getByRole('button',{name:'Link conversation to my account',exact:true}).click();await learner.getByRole('button',{name:new RegExp(topic)}).click();await learner.getByRole('button',{name:'Talk to a person',exact:true}).click();
  await staff.goto('/service/support');await staff.getByRole('button',{name:new RegExp(topic)}).click();await staff.getByRole('button',{name:'Take ownership',exact:true}).click();await staff.getByText('Escalate for specialist review',{exact:true}).click();await staff.getByLabel('Private escalation reason',{exact:true}).fill('Synthetic specialist review');await staff.getByRole('button',{name:'Escalate conversation',exact:true}).click();await expect(staff.getByRole('button',{name:new RegExp(topic)})).toContainText(/escalated/i);
  const threadPath = `/api/v1/support/${cid}`;
  const threadOn = (page: Page) => page.locator('section').filter({has: page.getByRole('heading', {name: topic, exact: true})});
  const staffThread = threadOn(staff);
  const {cs_a, admin_a} = loadLocalSupabase().actors;
  await expect(staffThread.getByText(/^escalated$/i)).toBeVisible();

  await admin.goto('/admin/support');
  await admin.getByRole('button', {name: new RegExp(topic)}).click();
  await admin.getByLabel('Return conversation to', {exact: true}).selectOption(cs_a.id);
  await admin.getByLabel('Private return instruction', {exact: true}).fill('Synthetic review completed; answer customer');
  const [returned] = await Promise.all([
    responseFor(admin, 'POST', `${threadPath}/return`),
    admin.getByRole('button', {name: 'Return conversation', exact: true}).click(),
  ]);
  expect(returned.status()).toBe(200);
  const assignment = (await returned.json()).data;
  expect(assignment).toMatchObject({conversation_id: cid, state: 'assigned', owner_id: cs_a.id});
  expect(assignment.version).toBeGreaterThan(returned.request().postDataJSON().expected_version);

  // Transfer is available even on the old escalated record. Refresh the thread, not just the queue.
  const [refreshed] = await Promise.all([
    responseFor(staff, 'GET', threadPath),
    staffThread.getByRole('button', {name: 'Check for replies', exact: true}).click(),
  ]);
  expect(refreshed.status()).toBe(200);
  expect((await refreshed.json()).data).toMatchObject({conversation_id: cid, state: 'assigned', owner_id: cs_a.id, version: assignment.version});
  await expect(staffThread.getByRole('textbox', {name: 'Reply to customer', exact: true})).toBeVisible();
  await staffThread.getByText('Transfer conversation', {exact: true}).click();
  await staffThread.getByLabel('New conversation owner', {exact: true}).selectOption(admin_a.id);
  await staffThread.getByLabel('Private transfer reason', {exact: true}).fill('Synthetic change of owner');
  const [transferred] = await Promise.all([
    responseFor(staff, 'POST', `${threadPath}/transfer`),
    staffThread.getByRole('button', {name: 'Transfer ownership', exact: true}).click(),
  ]);
  expect(transferred.request().postDataJSON().expected_version).toBe(assignment.version);
  expect(transferred.status()).toBe(200);
  const transfer = (await transferred.json()).data;
  expect(transfer).toMatchObject({conversation_id: cid, state: 'assigned', owner_id: admin_a.id});
  expect(transfer.version).toBeGreaterThan(assignment.version);

  const [learnerRead] = await Promise.all([
    responseFor(learner, 'GET', threadPath),
    threadOn(learner).getByRole('button', {name: 'Check for replies', exact: true}).click(),
  ]);
  expect(learnerRead.status()).toBe(200);
  const publicThread = (await learnerRead.json()).data;
  expect(publicThread).toMatchObject({conversation_id: cid, version: transfer.version});
  expect(publicThread).not.toHaveProperty('private_notes');
  expect(await learner.getByLabel('Conversation transcript').innerText()).not.toMatch(/Synthetic specialist|review completed|change of owner/);expect(await learner.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);await learner.getByText('Link a previous conversation',{exact:true}).click();await learner.screenshot({path:`.local/screenshots/t11-linked-conversation-${info.project.name}.png`,fullPage:true});
 }catch(error){console.error(error instanceof Error?error.message:'Support browser failure');throw error;}finally{for(const context of contexts)await context.close();}
});
