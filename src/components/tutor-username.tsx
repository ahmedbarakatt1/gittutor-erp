'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { sessionFetch } from './session-fetch';
import { useSiteLanguage } from './site-language';
import { useHydrated } from './use-hydrated';
import styles from './auth.module.css';

function UsernameField({ onChange }: { onChange?: () => void }) {
  const ar = useSiteLanguage() === 'ar';
  return <div className={styles.field}>
    <label htmlFor="tutor-username">{ar ? 'اسم المستخدم للمدرس' : 'Tutor username'}</label>
    <input id="tutor-username" name="username" dir="ltr" required maxLength={32} placeholder="tutor.first.last"
      autoComplete="off" spellCheck={false} autoCapitalize="none" onChange={onChange} />
  </div>;
}

export function TutorActivationForm() {
  const ar = useSiteLanguage() === 'ar';
  const ready = useHydrated();
  const [state, setState] = useState<'idle' | 'pending' | 'error' | 'received' | 'limited'>('idle');
  async function activate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!ready || state === 'pending') return;
    const data = new FormData(event.currentTarget);
    setState('pending');
    try {
      const response = await sessionFetch('/api/auth/activate-tutor', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(Object.fromEntries(data)) });
      setState(response.status === 202 ? 'received' : response.status === 429 ? 'limited' : 'error');
    } catch { setState('error'); }
  }
  if (state === 'received') return <p role="status">{ar
    ? 'راجع بريدك. لو الكود والإيميل صالحين، هتوصلك دعوة. افتحها واختار كلمة المرور واقبل الدعوة. لو ما وصلتش، تواصل مع الإدارة.'
    : 'Check your inbox. If the details are eligible, open the invitation, choose a password and accept the invitation. Contact your admin if it does not arrive.'}</p>;
  return <form className={styles.form} onSubmit={activate} method="post" action="/api/auth/activate-tutor">
    <fieldset className={styles.formFields} disabled={!ready || state === 'pending'}>
      <UsernameField />
      <div className={styles.field}>
        <label htmlFor="tutor-code">{ar ? 'كود التفعيل' : 'Activation code'}</label>
        <input id="tutor-code" name="code" type="password" dir="ltr" autoComplete="one-time-code" required autoCapitalize="none" spellCheck={false} />
      </div>
      <div className={styles.field}>
        <label htmlFor="tutor-contact">{ar ? 'إيميلك الشخصي' : 'Private email address'}</label>
        <input id="tutor-contact" name="email" type="email" dir="ltr" autoComplete="email" required maxLength={254} />
      </div>
      {state === 'error' && <p role="alert">{ar ? 'راجع البيانات وحاول تاني.' : 'Check your details and try again.'}</p>}
      {state === 'limited' && <p role="alert">{ar ? 'استنى دقيقة وحاول تاني.' : 'Wait a minute and try again.'}</p>}
      <button className={styles.primary} type="submit">{ar ? 'اطلب دعوة التفعيل' : 'Request invitation'}</button>
    </fieldset>
  </form>;
}

type Status = { id?: string; state: 'available' | 'issued' | 'pending' | 'assigned' | 'expired'; code?: string };

export function TutorUsernameAdmin() {
  const ar = useSiteLanguage() === 'ar';
  const ready = useHydrated();
  const [status, setStatus] = useState<Status>();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const labels = {
    issued: ar ? 'صدر كود صالح لمدة ٢٤ ساعة من وقت الإصدار.' : 'Code issued. Valid for 24 hours from issue.',
    pending: ar ? 'في انتظار قبول الدعوة.' : 'Invitation pending acceptance.',
    assigned: ar ? 'الاسم مرتبط بحساب. استخدم إدارة الصلاحيات لتعديل الوصول.' : 'Name assigned. Manage the account through staff roles.',
    expired: ar ? 'انتهت الصلاحية. الغِ الإصدار السابق قبل إصدار كود جديد.' : 'Expired. Cancel this issuance before issuing a new code.',
    available: ar ? 'الاسم متاح.' : 'Username available.',
  };
  useEffect(() => {
    if (!status?.code) return;
    const hide = () => setStatus(undefined);
    const timer = window.setTimeout(hide, 120000);
    window.addEventListener('pagehide', hide);
    return () => { window.clearTimeout(timer); window.removeEventListener('pagehide', hide); };
  }, [status]);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!ready || pending) return;
    const action = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') || 'check';
    const username = new FormData(event.currentTarget).get('username');
    if (action === 'cancel' && !window.confirm(ar ? 'تلغي الكود وأي دعوة معلقة مرتبطة بيه؟' : 'Cancel the code and any pending invitation?')) return;
    setPending(true); setFailed(false);
    try {
      const response = await sessionFetch('/api/auth/tutor-username', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(action === 'cancel' ? { action, id: status?.id } : { action, username }) });
      if (!response.ok) throw new Error('REQUEST_FAILED');
      const { data } = await response.json();
      setStatus(action === 'issue' ? { state: 'issued', id: data.id, code: data.code } : action === 'cancel' ? { state: 'available' } : data);
    } catch { setStatus(undefined); setFailed(true); }
    finally { setPending(false); }
  }
  return <section className={styles.workflow}>
    <h2>{ar ? 'تفعيل حساب مدرس باسم المستخدم' : 'Tutor activation by username'}</h2>
    <p>{ar ? 'اكتب اسم الدخول اللي بيبدأ بـ tutor. وبعدها سلّم الكود للمدرس نفسه في رسالة خاصة. الكود بيتعرض مرة واحدة.' : 'Use a name starting with tutor. Give the code privately to the intended tutor only. It is shown once.'}</p>
    <form className={styles.form} method="post" action="/api/auth/tutor-username" onSubmit={submit}>
      <fieldset className={styles.formFields} disabled={!ready || pending}>
        <UsernameField onChange={() => { setStatus(undefined); setFailed(false); }} />
        <button type="submit" value="check" className={styles.signout}>{ar ? 'راجع اسم المستخدم' : 'Check username'}</button>
        {failed && <p role="alert">{ar ? 'راجع اسم المستخدم وحالته قبل المحاولة تاني.' : 'Check the username and its status before trying again.'}</p>}
        {status && <p role="status">{labels[status.state]}</p>}
        {status?.state === 'available' && <button className={styles.primary} type="submit" value="issue">{ar ? 'إصدار كود التفعيل' : 'Issue activation code'}</button>}
        {status?.code && <div><p>{ar ? 'انسخ الكود دلوقتي. هيختفي بعد دقيقتين.' : 'Copy now. This code disappears in two minutes.'}</p>
          <code dir="ltr" className={styles.reference} id="tutor-issued-code">{status.code}</code></div>}
        {status?.id && status.state !== 'assigned' && <button type="submit" value="cancel" className={styles.signout}>{ar ? 'إلغاء التفعيل المعلّق' : 'Cancel pending activation'}</button>}
      </fieldset>
    </form>
  </section>;
}
