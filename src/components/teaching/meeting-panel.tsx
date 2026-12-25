'use client';
import { sessionFetch } from '@/components/session-fetch';
import { meetingViewSchema } from '@/modules/teaching/meetings';
import { isSessionLink } from '@/modules/teaching/session-link';

import { useEffect, useState } from 'react';
import { meetingCopy as copy } from '@/locales/meetings';
import { IdentityForm, TextField } from '../identity-form';
import { SessionTime } from '../booking/shared';
import styles from './meeting-panel.module.css';
import formStyles from '../auth.module.css';
import { meetingCopy as arabicMeetingCopy } from '@/locales/ar-transaction/meetings';
import { useSiteLanguage } from '@/components/site-language';

const textByLanguage = {
  en: { copy },
  ar: { copy: arabicMeetingCopy },
};

export type SessionMeetingStatus = 'not_requested' | 'ready' | 'revoked';
export type SessionMeetingReason = 'NOT_CONFIRMED' | 'SESSION_ENDED' | 'ACCESS_REVOKED' | 'INSTRUCTOR_LINK_REQUIRED';

export type SessionMeetingView = {
  occurrence_id: string;
  occurrence_version: number;
  meeting_generation: number;
  start_at: string;
  end_at: string;
  server_now: string;
  meeting_status: SessionMeetingStatus;
  integration_state: 'manual';
  can_join: boolean;
  join_path: string | null;
  reason: SessionMeetingReason | null;
};

type SessionAccess = {
  occurrence_id?: string;
  integration_state?: string;
  join_url?: string;
};

export function sessionLinkPayload(raw: string, expectedVersion: number) {
  const meet_url = raw.trim();
  if (!isSessionLink(meet_url)) throw new Error('INVALID_SESSION_LINK');
  return { meet_url, expected_version: expectedVersion };
}

export function clearSessionLinkPayload(expectedVersion: number) {
  return { meet_url: '', expected_version: expectedVersion };
}

export function openSessionLink(joinUrl: string, targetDocument: Document = document) {
  if (!isSessionLink(joinUrl)) throw new Error('INVALID_SESSION_LINK');
  const anchor = targetDocument.createElement('a');
  anchor.href = joinUrl;
  anchor.rel = 'noreferrer';
  anchor.referrerPolicy = 'no-referrer';
  anchor.target = '_self';
  targetDocument.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
  }
}

export function MeetingPanel({ occurrenceId, learnerId, view = 'customer', displayedSchedule, initialData }: { occurrenceId: string; learnerId?: string; view?: 'customer' | 'tutor' | 'admin'; displayedSchedule?: { start: string; end: string }; initialData?: SessionMeetingView }) {
  const uiLanguage = useSiteLanguage();
  const { copy } = textByLanguage[uiLanguage];

  const query = `view=${view}${learnerId ? `&learner_id=${learnerId}` : ''}`, path = `occurrences/${occurrenceId}/meeting?${query}`;
  const [record, setRecord] = useState<{ path: string; data: SessionMeetingView; received: number } | null>(() => initialData ? { path, data: initialData, received: 0 } : null), [failedPath, setFailedPath] = useState(''), [attempt, setAttempt] = useState(0), [clock, setClock] = useState(0), [joining, setJoining] = useState(false), [joinError, setJoinError] = useState('');
  const data = record?.path === path ? record.data : undefined, failed = failedPath === path;
  useEffect(() => { const timer = setInterval(() => setClock(performance.now()), 1000); return () => clearInterval(timer); }, []);
  useEffect(() => {
    if (initialData && attempt === 0) return;
    const controller = new AbortController(); let timer: ReturnType<typeof setTimeout> | undefined;
    async function load() {
      try {
        const response = await sessionFetch(`/api/v1/${path}`, { cache: 'no-store', credentials: 'same-origin', signal: controller.signal });
        if (response.status >= 500) throw new TypeError('MEETING_TEMPORARILY_UNAVAILABLE');
        if (!response.ok) throw new Error('MEETING_UNAVAILABLE');
        const body = await response.json();
        const parsed = meetingViewSchema.safeParse(body?.data);
        if (!parsed.success || parsed.data.occurrence_id !== occurrenceId) throw new Error('MEETING_UNAVAILABLE');
        if (controller.signal.aborted) return;
        const received = performance.now();
        setRecord({ path, data: parsed.data, received }); setClock(received); setFailedPath('');
      } catch (error) {
        if (controller.signal.aborted) return;
        // Network failures reject with TypeError; denials, invalid bodies and session changes do not.
        const transient = error instanceof TypeError;
        setFailedPath(path); setRecord(current => transient && current?.path === path ? current : null);
        if (!transient) return;
      }
      timer = setTimeout(load, 15000);
    }
    void load(); return () => { controller.abort(); if (timer) clearTimeout(timer); };
  }, [path, occurrenceId, attempt, initialData]);
  const now = data && record ? Date.parse(data.server_now) + Math.max(0, clock - record.received) : 0;
  const remaining = data ? Math.max(0, Math.ceil((Date.parse(data.start_at) - now) / 60000)) : 0;
  const ended = Boolean(data && (data.reason === 'SESSION_ENDED' || now >= Date.parse(data.end_at)));
  function refresh() { setJoinError(''); setAttempt(value => value + 1); }
  async function join() {
    if (!data?.can_join || ended || joining) return;
    setJoining(true); setJoinError('');
    try {
      const response = await sessionFetch(`/api/v1/occurrences/${occurrenceId}/meeting/access?${query}`, { cache: 'no-store', credentials: 'same-origin' });
      const body = await response.json();
      const access = body.data as SessionAccess;
      if (!response.ok || access?.occurrence_id !== occurrenceId || access.integration_state !== 'manual' || !isSessionLink(access.join_url ?? '')) throw new Error(copy.failed);
      openSessionLink(access.join_url ?? '');
    } catch (error) { setJoinError(error instanceof Error ? error.message : copy.failed); setAttempt(value => value + 1); }
    finally { setJoining(false); }
  }
  const reasonText = data?.reason ? copy.reasons[data.reason] : '';
  return <section className={styles.room} aria-label={copy.title} data-integration={data?.integration_state}>
    <div className={styles.heading}>
      <h2><svg className={styles.camera} aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round">
        <rect x="3" y="6.5" width="12" height="11" rx="2.5" /><path d="m15 10 6-3v10l-6-3" />
      </svg>{copy.title}</h2>
      <button type="button" className={styles.refresh} aria-label={copy.refresh} onClick={refresh}>{copy.refreshShort}</button>
    </div>
    {!data && !failed && <p role="status">{copy.loading}</p>}
    {failed && <p role="alert" className={formStyles.error}>{copy.failed}</p>}
    {data && <>
      <div className={styles.body}>
        <div className={styles.info}>
          <p className={styles.readiness}><span className={styles.indicator} data-ready={data.can_join && !ended} aria-hidden="true" />{copy.status[data.meeting_status]}</p>
          {(!displayedSchedule || displayedSchedule.start !== data.start_at || displayedSchedule.end !== data.end_at) && <SessionTime start={data.start_at} end={data.end_at} />}
          <p role="timer" aria-live="off">{ended ? copy.ended : remaining > 0
            ? `${copy.starts} ${copy.countdown(Math.floor(remaining / 1440), Math.floor(remaining % 1440 / 60), remaining % 60)}` : copy.scheduledNow}</p>
          {ended ? <p>{copy.reasons.SESSION_ENDED}</p> : reasonText ? <p>{reasonText}</p> : null}
        </div>
        <div className={styles.action}>
          {!ended && data.can_join && <button type="button" className={formStyles.primary} onClick={() => void join()} disabled={joining || failed}>
            {joining ? copy.joining : copy.join}
          </button>}
        </div>
      </div>
      {joinError && <p role="alert" className={formStyles.error}>{joinError}</p>}
      {view === 'tutor' && !ended && <>
        <IdentityForm disabled={failed} action={`occurrences/${occurrenceId}/meeting/link`} submitLabel={copy.saveLink} successMessage={copy.linkSaved} resettable={false} payload={form => sessionLinkPayload(String(form.get('meet_url') ?? ''), data.occurrence_version)} onSaved={refresh}>
          <p>{copy.linkHint}</p>
          <TextField name="meet_url" label={copy.linkLabel} type="url" maxLength={2048} />
        </IdentityForm>
        <IdentityForm disabled={failed} action={`occurrences/${occurrenceId}/meeting/link`} submitLabel={copy.clearLink} successMessage={copy.linkCleared} resettable={false} payload={() => clearSessionLinkPayload(data.occurrence_version)} onSaved={refresh}>
          {null}
        </IdentityForm>
      </>}
    </>}
  </section>;
}
