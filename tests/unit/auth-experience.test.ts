import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';
import { AuthPage } from '@/components/auth-page';
import { AuthFeedback, SetPasswordForm } from '@/components/auth-form';
import { SiteLanguageProvider } from '@/components/site-language';
import { publicAuth } from '@/locales/ar-public';
import type { SiteLanguage } from '@/locales/language';
import { getSiteLanguage } from '@/server/site-language';

vi.mock('@/server/auth', () => ({ publicWorkspaceHome: async () => undefined }));
vi.mock('@/server/site-language', () => ({ getSiteLanguage: vi.fn() }));
vi.mock('next/navigation', () => ({ usePathname: () => '/login' }));

async function renderPage(mode: 'login' | 'signup' | 'recover', language: SiteLanguage, issue?: 'unavailable' | 'forbidden') {
  vi.mocked(getSiteLanguage).mockResolvedValue(language);
  const children = await AuthPage({ mode, unavailable: issue === 'unavailable', forbidden: issue === 'forbidden' });
  const props = { language, children };
  return renderToStaticMarkup(createElement(SiteLanguageProvider, props));
}

test.each(['en', 'ar'] as const)('%s: the branded return link is one keyboard stop and the form has a name and instructions', async language => {
  const copy = publicAuth(language);
  const html = await renderPage('login', language);
  const main = html.slice(html.indexOf('<main'));
  expect(main.match(/href="\/"/g)).toHaveLength(1);
  expect(main).toContain('/brand/git-tutor-instagram.jpg');
  expect(main).toContain(copy.home);
  expect(main).toContain(`id="auth-heading">${copy.login.title}`);
  expect(main).toContain(`id="auth-description">${copy.login.description}`);
  expect(main).toMatch(/<form[^>]*aria-labelledby="auth-heading"/);
  expect(main).toMatch(/<form[^>]*aria-describedby="auth-description"/);
});

test.each(['en', 'ar'] as const)('%s: only login offers tutor usernames and first activation', async language => {
  const login = await renderPage('login', language);
  expect(login).toContain(language === 'ar' ? 'الدخول باسم المستخدم' : 'Sign in with a username');
  expect(login).toContain('href="/auth/activate-tutor"');
  for (const mode of ['signup', 'recover'] as const) expect(await renderPage(mode, language)).not.toContain('/auth/activate-tutor');
});

test.each(['en', 'ar'] as const)('%s: a forgotten password can be recovered before submitting credentials', async language => {
  const html = await renderPage('login', language);
  const form = html.split('action="/api/auth/login"')[1].split('</form>')[0];
  expect(form).toMatch(/id="password"[^>]*autoComplete="current-password"/i);
  expect(form).toMatch(/href="\/auth\/recover".*type="submit"/);
  expect(form).toContain(language === 'ar' ? 'نسيت كلمة المرور؟' : 'Forgot your password?');
  expect(html).toContain('href="/signup"');
});

test.each(['en', 'ar'] as const)('%s: signup keeps password guidance and disables spelling tools even when revealing a password', async language => {
  const copy = publicAuth(language);
  const html = await renderPage('signup', language);
  const password = html.match(/<input[^>]*id="password"[^>]*>/)?.[0];
  expect(password).toMatch(/autocomplete="new-password"/i);
  expect(password).toMatch(/spellcheck="false"/i);
  expect(password).toMatch(/autocorrect="off"/i);
  expect(password).toContain('aria-describedby="password-hint"');
  expect(html).toContain(copy.passwordHint);
  expect(html).toContain(`aria-label="${copy.showPassword}"`);
  expect(html).toContain('href="/login"');
});

test.each(['en', 'ar'] as const)('%s: recovery has an email-only form and a pre-mounted live region for the result', async language => {
  const html = await renderPage('recover', language);
  const main = html.slice(html.indexOf('<main'));
  expect(main).toMatch(/<form[^>]*action="\/api\/auth\/recover"/);
  expect(main).toMatch(/<input[^>]*id="email"[^>]*dir="ltr"/);
  expect(main).not.toContain('name="password"');
  expect(main).toMatch(/role="status"[^>]*aria-atomic="true"/);
  expect(main).not.toContain(publicAuth(language).recover.received);
  expect(main).toContain('href="/login"');
});

test.each(['en', 'ar'] as const)('%s: password setup announces progress and ties the confirmation to the password rules', language => {
  const children = createElement(SetPasswordForm);
  const props = { language, children };
  const html = renderToStaticMarkup(createElement(SiteLanguageProvider, props));
  expect(html).toMatch(/id="confirm-password"[^>]*aria-describedby="new-password-hint"/);
  expect(html).toMatch(/role="status"[^>]*aria-atomic="true"/);
  expect(html).toContain(publicAuth(language).passwordSetup.confirm);
  expect(html.match(/autocomplete="new-password"/gi)).toHaveLength(2);
});

test.each(['en', 'ar'] as const)('%s: a recovery receipt replaces the form without revealing account existence', language => {
  const { pending, received } = publicAuth(language).recover;
  const children = createElement('form');
  const waiting = { pending, children };
  const complete = { ...waiting, receipt: received };
  const progress = renderToStaticMarkup(createElement(AuthFeedback, waiting));
  expect(progress).toContain(pending);
  expect(progress).toContain('<form');
  const result = renderToStaticMarkup(createElement(AuthFeedback, complete));
  expect(result).toContain(received);
  expect(result).not.toContain(pending);
  expect(result).not.toContain('<form');
});

test.each(['en', 'ar'] as const)('%s: login problems are announced and referenced by the form', async language => {
  for (const issue of ['unavailable', 'forbidden'] as const) {
    const html = await renderPage('login', language, issue);
    expect(html).toContain(publicAuth(language).error[issue]);
    expect(html).toMatch(/<form[^>]*aria-describedby="auth-description auth-error"/);
    expect(html).toMatch(/id="auth-error"[^>]*role="alert"/);
  }
});
