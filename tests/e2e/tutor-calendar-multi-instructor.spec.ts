import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { tutorCalendarFixture } from '../helpers/tutor-calendar';

import { expectSignedInAccount } from '../helpers/browser-auth';

const baseURL = 'http://127.0.0.1:3000';


// The site language cookie name is read from the application source so the
// browser check stays aligned with the real cookie instead of hardcoding it.
const languageSource = readFileSync(resolve('src/locales/language.ts'), 'utf8');
const languageCookieName = /languageCookie\s*=\s*['"]([^'"]+)['"]/.exec(languageSource)?.[1] ?? 'git_tutor_language';

async function signIn(page: Page, actor: { id: string; email: string; password: string }) {
  await page.goto('/login');
  await page.getByLabel('Email address', { exact: true }).fill(actor.email);
  await page.getByLabel('Password', { exact: true }).fill(actor.password);
  const response = page.waitForResponse(result => result.url().endsWith('/api/auth/login') && result.request().method() === 'POST');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  expect((await response).status()).toBe(200);
  await expectSignedInAccount(page, actor.id);
}

async function setSiteLanguage(page: Page, language: 'en' | 'ar') {
  await page.context().addCookies([{ name: languageCookieName, value: language, url: baseURL }]);
}

async function calendarRequest(page: Page, method: 'GET' | 'POST', body?: unknown) {
  const headers: Record<string, string> = { Origin: baseURL };
  if (method === 'POST') {
    headers['Content-Type'] = 'application/json';
    headers['Idempotency-Key'] = randomUUID();
  }
  return page.request[method === 'GET' ? 'get' : 'post']('/api/tutor/calendar', {
    headers,
    ...(body ? { data: body } : {}),
  });
}

test.use({trace:'off'});
test('independent tutor calendars and learner joins across reassignment', async ({browser},info)=>{
  test.setTimeout(180000);
  const f=await tutorCalendarFixture(), contexts:BrowserContext[]=[], tutors:Page[]=[], learners:Page[]=[];
  const own=async(p:Page)=>(await (await calendarRequest(p,'GET')).json()).data;
  const access=(p:Page,id:string)=>p.request.get(`/api/v1/occurrences/${id}/meeting/access`);
  try {
    for(const s of f.tutors){
      for(const [actor,pages] of [[s.actor,tutors],[s.learner,learners]] as const){const c=await browser.newContext({baseURL});contexts.push(c);const p=await c.newPage();await signIn(p,actor);pages.push(p);}
      const p=tutors.at(-1)!;await p.goto('/tutor');await p.locator('a[href="/tutor/calendar"]:visible').first().click();
      const connected=p.waitForResponse(r=>r.url().endsWith('/api/tutor/calendar')&&r.request().method()==='POST');
      await p.getByRole('button',{name:/connect google account|connect calendar/i}).first().click();expect((await connected).status()).toBe(200);
      await expect(p.getByText(s.actor.email,{exact:true}).last()).toBeVisible();expect((await own(p)).organizer_email).toBe(s.actor.email);
      expect((await p.request.get('/api/v1/calendar/connections')).status()).toBe(403);
    }
    const [a,b]=f.tutors, ca=await own(tutors[0]),cb=await own(tutors[1]);expect(ca.connection_id).not.toBe(cb.connection_id);
    const action=(p:Page,verb:string,c:{connection_id:string;version:number})=>calendarRequest(p,'POST',{action:verb,connection_id:c.connection_id,expected_version:c.version});
    expect((await action(tutors[0],'disconnect',cb)).status()).toBe(403);
    await f.drainCalendarJobs();const rooms=await f.rooms();expect(new Set(rooms.map(r=>r.providerEventId)).size).toBe(2);expect(new Set(rooms.map(r=>r.joinUrl)).size).toBe(2);
    for(const [i,s] of f.tutors.entries()){const r=rooms.find(r=>r.occurrenceId===s.occurrenceId)!;expect(r.ownerTutorId).toBe(s.tutorId);expect(r.organizerEmail).toBe(s.actor.email);expect(r.joinUrl).toContain('https://meet.example.test/');
      expect((await (await access(learners[i],s.occurrenceId)).json()).data.join_url).toBe(r.joinUrl);expect([403,404]).toContain((await access(learners[1-i],s.occurrenceId)).status());}
    const p=tutors[0];for(const width of [1280,360,390])for(const lang of ['en','ar'] as const){await p.setViewportSize({width,height:800});await setSiteLanguage(p,lang);await p.goto('/tutor/calendar');
      await expect(p.getByText(a.actor.email,{exact:true}).last()).toBeVisible();expect(await p.locator('html').getAttribute('dir')).toBe(lang==='ar'?'rtl':'ltr');expect(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
      await p.screenshot({path:info.outputPath(`calendar-${width}-${lang}.png`)});}
    expect((await action(p,'disconnect',ca)).status()).toBe(200);expect((await access(learners[0],a.occurrenceId)).ok()).toBe(false);
    expect((await action(p,'reconnect',await own(p))).status()).toBe(200);await f.drainCalendarJobs();await f.rescheduleFirstAwayFromOverlap();await f.drainCalendarJobs();
    const old=rooms.find(r=>r.occurrenceId===a.occurrenceId)!;expect((await f.rooms()).find(r=>r.occurrenceId===a.occurrenceId)?.providerEventId).toBe(old.providerEventId);
    await f.reassignFirstToSecond();expect((await access(learners[0],a.occurrenceId)).ok()).toBe(false);await f.drainCalendarJobs();const replacement=(await f.rooms()).find(r=>r.occurrenceId===a.occurrenceId)!;
    expect(replacement.ownerTutorId).toBe(b.tutorId);expect(replacement.joinUrl).not.toBe(old.joinUrl);expect(replacement.joinUrl).toBeTruthy();expect((await f.retiredRooms()).find(r=>r.providerEventId===old.providerEventId)?.status).toBe('deleted');
  }finally{await Promise.all(contexts.map(c=>c.close()));await f.close();}
});
