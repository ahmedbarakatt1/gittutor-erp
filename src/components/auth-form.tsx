'use client';
import { notifySessionChange, sessionFetch } from '@/components/session-fetch';

import { useRef, useState, type FormEvent, type ReactNode } from 'react';
import Link from 'next/link';
import { publicAuth } from '@/locales/ar-public';
import { useSiteLanguage } from '@/components/site-language';

import { useHydrated } from './use-hydrated';
import { customerReturnPath } from '@/modules/identity/return-path';
import { tutorUsername } from '@/modules/identity/tutor-username';
import styles from './auth.module.css';
import entry from './auth-entry.module.css';

function arabicAuthError(code?: string) {
  switch (code) {
    case 'AUTH_FAILED': return 'تحقّق من بريدك الإلكتروني وكلمة المرور ثم حاول مرة أخرى.';
    case 'VERIFIED_ACCOUNT_REQUIRED': return 'أكّد عنوان بريدك الإلكتروني قبل تسجيل الدخول.';
    case 'SIGNUP_CLOSED': return 'التسجيل متاح بدعوة فقط. استخدم الدعوة التي أرسلها لك Git Tutor لتفعيل حسابك.';
    case 'RATE_LIMITED': return 'حاول مرة أخرى بعد قليل.';
    case 'VALIDATION_ERROR': return 'تحقّق من البيانات المدخلة ثم حاول مرة أخرى.';
    case 'AUTH_REQUIRED': return 'سجّل الدخول من جديد ثم أعد المحاولة.';
    case 'PASSWORD_UPDATED_REVOCATION_UNCONFIRMED': return 'تم تغيير كلمة المرور. استخدم أمان الحساب لتسجيل الخروج من جميع الأجهزة.';
    default: return publicAuth('ar').error.generic;
  }
}
type ApiResult = { data?: { redirect_to?: string; verification_required?: boolean }; code?: string; message?: string; request_id?: string };

function navigateAfterAuthentication(path: string) {
  // Authentication changes invalidate every cached account view. Start a fresh document
  // at the caller's fixed same-origin destination after the cookie response has committed.
  notifySessionChange();
  window.location.replace(new URL(path, window.location.origin).href);
}

// Stay mounted outside the busy form so pending updates and the final recovery
// message are announced even when the form itself goes away.
export function AuthFeedback({ pending, receipt, children }: { pending: string; receipt?: string; children: ReactNode }) {
  return <>
    <p role="status" aria-atomic="true" className={receipt ? entry.receipt : entry.announcement}>
      {receipt && <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
        <rect x="2" y="4" width="20" height="16" rx="3" /><path d="m3 6 9 7 9-7" />
      </svg>}
      {receipt || pending}
    </p>
    {!receipt && children}
  </>;
}

export function AuthForm({ mode, unavailable = false, forbidden = false, returnTo }: { mode: 'login' | 'signup' | 'recover'; unavailable?: boolean; forbidden?: boolean; returnTo?: string }) {
  const language = useSiteLanguage();
  const copy = publicAuth(language);
  const hydrated = useHydrated();
  const [pending, setPending] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [useUsername, setUseUsername] = useState(false);
  const [requestError, setError] = useState<string>();
  const error = requestError ?? (unavailable ? copy.error.unavailable : forbidden ? copy.error.forbidden : '');
  const [reference, setReference] = useState('');
  const [fieldErrors, setFieldErrors] = useState<{ email?: string; password?: string }>({});
  const emailRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const text = copy[mode];
  const [recoveryRequested, setRecoveryRequested] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!hydrated || pending) return;
    const data = new FormData(event.currentTarget);
    const email = String(data.get(useUsername ? 'username' : 'email') ?? '').trim();
    const password = String(data.get('password') ?? '');
    const invalid = {
      email: useUsername ? (tutorUsername.safeParse(email).success ? undefined : language === 'ar' ? 'اكتب اسم المستخدم اللي استلمته من الإدارة.' : 'Enter the username provided by your admin.')
        : !email || !emailRef.current?.validity.valid ? copy.error.invalidEmail : undefined,
      password: !password && mode !== 'recover' ? copy.error.requiredPassword : mode === 'signup' && password.length < 12 ? copy.error.shortPassword : undefined,
    };
    setFieldErrors(invalid);
    setError('');
    setReference('');
    if (invalid.email || invalid.password) {
      (invalid.email ? emailRef : passwordRef).current?.focus();
      return;
    }
    setPending(true);
    try {
      const response = await sessionFetch(`/api/auth/${mode}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(mode === 'recover' ? { email } : useUsername ? { username: email, password } : { email, password }),
      });
      const result = await response.json() as ApiResult;
      if (!response.ok) {
        setError(useUsername && result.code === 'AUTH_FAILED'
          ? language === 'ar' ? 'راجع اسم المستخدم وكلمة المرور.' : 'Check your username and password.'
          : language === 'ar' ? arabicAuthError(result.code) : result.message || copy.error.generic);
        setReference(result.request_id || '');
        return;
      }
      if (mode === 'recover') {
        setRecoveryRequested(true);
        return;
      }
      if (mode === 'signup' && result.data?.verification_required) {
        navigateAfterAuthentication('/auth/verify');
        return;
      }
      const destination = result.data?.redirect_to;
      if (destination && ['/learn', '/learn/payments', '/tutor', '/service', '/admin'].includes(destination)) {
        navigateAfterAuthentication(mode === 'login' ? customerReturnPath(returnTo) || destination : destination);
        return;
      }
      setError(copy.error.generic);
    } catch {
      setError(copy.error.network);
    } finally {
      setPending(false);
    }
  }

  return <AuthFeedback pending={pending ? text.pending : ''} receipt={recoveryRequested ? copy.recover.received : undefined}>
    <form className={styles.form} method="post" action={`/api/auth/${mode}`} onSubmit={submit} noValidate
      aria-labelledby="auth-heading" aria-describedby={error ? 'auth-description auth-error' : 'auth-description'} aria-busy={!hydrated || pending}>
      <fieldset className={styles.formFields} disabled={!hydrated || pending}>
        <div className={styles.field}>
          <label htmlFor="email">{useUsername ? language === 'ar' ? 'اسم المستخدم للمدرس' : 'Tutor username' : copy.email}</label>
          <input key={String(useUsername)} ref={emailRef} id="email" dir="ltr" name={useUsername ? 'username' : 'email'} type={useUsername ? 'text' : 'email'} inputMode={useUsername ? 'text' : 'email'} autoComplete={mode === 'login' ? 'username' : 'email'} autoCapitalize="none" spellCheck={false} required aria-invalid={Boolean(fieldErrors.email)} aria-describedby={fieldErrors.email ? 'email-error' : undefined} />
          {fieldErrors.email && <p className={styles.fieldError} id="email-error" role="alert">{fieldErrors.email}</p>}
          {mode === 'login' && <button type="button" className={entry.switchLogin} onClick={() => {
            setUseUsername(!useUsername); setFieldErrors({}); setError(''); setReference('');
            if (passwordRef.current) passwordRef.current.value = '';
            setShowPassword(false);
            requestAnimationFrame(() => emailRef.current?.focus());
          }}>{useUsername ? language === 'ar' ? 'الدخول بالإيميل' : 'Sign in with email' : language === 'ar' ? 'الدخول باسم المستخدم' : 'Sign in with a username'}</button>}
        </div>
        {mode !== 'recover' && <div className={styles.field}>
          <label htmlFor="password">{copy.password}</label>
          <div className={entry.password}>
            <input ref={passwordRef} id="password" name="password" type={showPassword ? 'text' : 'password'}
              autoComplete={mode === 'signup' ? 'new-password' : 'current-password'} autoCorrect="off" autoCapitalize="none" spellCheck={false}
              required minLength={mode === 'signup' ? 12 : undefined} maxLength={256} aria-invalid={Boolean(fieldErrors.password)}
              aria-describedby={fieldErrors.password ? 'password-error' : mode === 'signup' ? 'password-hint' : undefined} />
            <button type="button" onClick={() => setShowPassword(!showPassword)} aria-controls="password" aria-label={showPassword ? copy.hidePassword : copy.showPassword}>{showPassword ? copy.hide : copy.show}</button>
          </div>
          {fieldErrors.password ? <p className={styles.fieldError} id="password-error" role="alert">{fieldErrors.password}</p> : mode === 'signup' && <p className={styles.hint} id="password-hint">{copy.passwordHint}</p>}
          {mode === 'login' && <Link className={entry.recover} href="/auth/recover">{language === 'ar' ? 'نسيت كلمة المرور؟' : 'Forgot your password?'}</Link>}
        </div>}
        {error && <div className={styles.error} id="auth-error" role="alert">
          <p>{error}</p>
          {reference && <p className={styles.hint}>{copy.error.reference}: <bdi dir="ltr" className={styles.reference}>{reference}</bdi></p>}
        </div>}
        <button className={styles.primary} disabled={!hydrated || pending} type="submit">{pending ? text.pending : text.submit}</button>
        {mode === 'login' && <Link className={entry.recover} href="/auth/activate-tutor">{language === 'ar' ? 'تفعيل حساب مدرس' : 'Activate tutor account'}</Link>}
      </fieldset>
    </form>
  </AuthFeedback>;
}

export function SignOutButton() {
  const language = useSiteLanguage();
  const copy = publicAuth(language);
  const hydrated = useHydrated();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  async function signOut(allDevices = false) {
    if (!hydrated || pending) return;
    setPending(true);
    setError(false);
    try {
      const response = await sessionFetch(allDevices ? '/api/auth/logout-all' : '/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
      if (!response.ok) throw new Error('Sign-out failed');
      navigateAfterAuthentication('/login');
    } catch {
      setError(true);
      setPending(false);
    }
  }
  return <div><button type="button" className={styles.signout} disabled={!hydrated || pending} onClick={() => signOut()}>{pending ? copy.portal.signingOut : copy.portal.signout}</button>
    <details><summary>{language === 'ar' ? 'أمان الحساب' : 'Account security'}</summary>
      <button type="button" className={styles.signout} disabled={!hydrated || pending} onClick={() => signOut(true)}>
        {language === 'ar' ? 'تسجيل الخروج من جميع أجهزتي' : 'Sign out on all my devices'}
      </button>
    </details>
    {error && <p className={styles.fieldError} role="alert">{copy.portal.signoutError}</p>}</div>;
}

export function SetPasswordForm({ staffInvitationId }: { staffInvitationId?: string }) {
  const language = useSiteLanguage();
  const copy = publicAuth(language);
  const hydrated = useHydrated();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [mismatch, setMismatch] = useState(false);
  const confirmation = useRef<HTMLInputElement>(null);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!hydrated || pending) return;
    const data = new FormData(event.currentTarget);
    const password = String(data.get('password') || '');
    if (password !== data.get('confirmation')) { setMismatch(true); confirmation.current?.focus(); return; }
    setMismatch(false); setError(''); setPending(true);
    try {
      const response = await sessionFetch('/api/auth/password', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
      if (!response.ok) { const body = await response.json() as ApiResult; setError(language === 'ar' ? arabicAuthError(body.code) : body.message || copy.error.generic); return; }
      navigateAfterAuthentication(staffInvitationId ? `/learn?staff_invitation_id=${encodeURIComponent(staffInvitationId)}` : '/learn');
    } catch { setError(copy.error.network); }
    finally { setPending(false); }
  }
  return <AuthFeedback pending={pending ? copy.passwordSetup.pending : ''}>
    <form className={styles.form} method="post" action="/api/auth/password" onSubmit={submit} aria-busy={!hydrated || pending}>
      <fieldset className={styles.formFields} disabled={!hydrated || pending}>
        <div className={styles.field}>
          <label htmlFor="new-password">{copy.password}</label>
          <input id="new-password" name="password" type="password" autoComplete="new-password" minLength={12} maxLength={256} required aria-describedby="new-password-hint" />
          <p id="new-password-hint" className={styles.hint}>{copy.passwordHint}</p>
        </div>
        <div className={styles.field}>
          <label htmlFor="confirm-password">{copy.passwordSetup.confirm}</label>
          <input ref={confirmation} id="confirm-password" name="confirmation" type="password" autoComplete="new-password" minLength={12} maxLength={256} required
            aria-invalid={mismatch} aria-describedby={mismatch ? 'confirmation-error' : 'new-password-hint'} />
          {mismatch && <p id="confirmation-error" className={styles.fieldError} role="alert">{copy.passwordSetup.mismatch}</p>}
        </div>
        {error && <p className={styles.error} role="alert">{error}</p>}
        <button type="submit" className={styles.primary} disabled={!hydrated || pending}>{pending ? copy.passwordSetup.pending : copy.passwordSetup.submit}</button>
      </fieldset>
    </form>
  </AuthFeedback>;
}
