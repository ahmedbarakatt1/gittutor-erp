'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { documentSession, sessionFetch } from '@/components/session-fetch';
import { StaffMessage } from '@/components/ar-staff-label';
import { useSiteLanguage } from '@/components/site-language';
import { CairoTimestamp } from '@/components/booking/shared';
import { meetingCopy as englishMeetingCopy } from '@/locales/meetings';
import { meetingCopy as arabicMeetingCopy } from '@/locales/ar-transaction/meetings';
import { transactionLabel } from '@/locales/ar-transaction/labels';
import styles from './tutor-calendar-panel.module.css';

const textByLanguage = {
  en: { copy: englishMeetingCopy },
  ar: { copy: arabicMeetingCopy },
};

export type TutorCalendarState =
  | 'not_connected'
  | 'connected'
  | 'preview_connected'
  | 'reauthorization_required'
  | 'revoked';

export type TutorIntegrationState =
  | 'simulated'
  | 'verification_required'
  | 'verified';

export type TutorCalendarRecord = {
  connection_id: string | null;
  version: number;
  state: TutorCalendarState;
  organizer_email: string | null;
  integration_state: TutorIntegrationState;
  last_verified_at: string | null;
};

export type TutorCalendarAction =
  | { action: 'connect' }
  | { action: 'reconnect' | 'recheck' | 'disconnect'; connection_id: string; expected_version: number };

const VALID_STATES = new Set<TutorCalendarState>([
  'not_connected',
  'connected',
  'preview_connected',
  'reauthorization_required',
  'revoked',
]);

const VALID_INTEGRATION_STATES = new Set<TutorIntegrationState>([
  'simulated',
  'verification_required',
  'verified',
]);

function parseTutorCalendarRecord(raw: unknown): TutorCalendarRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Record<string, unknown>;
  if (
    (candidate.connection_id !== null && typeof candidate.connection_id !== 'string') ||
    typeof candidate.version !== 'number' ||
    !Number.isInteger(candidate.version) ||
    typeof candidate.state !== 'string' ||
    !VALID_STATES.has(candidate.state as TutorCalendarState) ||
    (candidate.organizer_email !== null && typeof candidate.organizer_email !== 'string') ||
    typeof candidate.integration_state !== 'string' ||
    !VALID_INTEGRATION_STATES.has(candidate.integration_state as TutorIntegrationState) ||
    (candidate.last_verified_at !== null && typeof candidate.last_verified_at !== 'string')
  ) {
    return null;
  }
  return {
    connection_id: candidate.connection_id,
    version: candidate.version,
    state: candidate.state as TutorCalendarState,
    organizer_email: candidate.organizer_email,
    integration_state: candidate.integration_state as TutorIntegrationState,
    last_verified_at: candidate.last_verified_at,
  };
}

export function showRecheck(
  record: Pick<TutorCalendarRecord, 'connection_id' | 'state' | 'integration_state'>,
): boolean {
  return Boolean(
    record.connection_id &&
    record.integration_state === 'simulated' &&
    record.state !== 'not_connected' &&
    record.state !== 'revoked' &&
    record.state !== 'preview_connected',
  );
}

export function showConnect(record: Pick<TutorCalendarRecord, 'state'>): boolean {
  return record.state === 'not_connected';
}

export function showReconnect(record: Pick<TutorCalendarRecord, 'connection_id' | 'state'>): boolean {
  return Boolean(
    record.connection_id &&
    (record.state === 'connected' ||
      record.state === 'preview_connected' ||
      record.state === 'reauthorization_required' || record.state === 'revoked'),
  );
}

export function showDisconnect(record: Pick<TutorCalendarRecord, 'connection_id' | 'state'>): boolean {
  return Boolean(record.connection_id && record.state !== 'revoked');
}

export function attentionNeeded(
  record: Pick<TutorCalendarRecord, 'state' | 'integration_state'>,
): boolean {
  return (
    record.state === 'not_connected' ||
    record.state === 'reauthorization_required' ||
    record.state === 'revoked' ||
    record.integration_state === 'verification_required'
  );
}

export function authorizationMayNavigate(authorizationUrl: string | null | undefined): boolean {
  if (typeof authorizationUrl !== 'string' || !authorizationUrl) return false;
  try {
    const url = new URL(authorizationUrl);
    return (
      url.protocol === 'https:' &&
      url.origin === 'https://accounts.google.com' &&
      url.pathname === '/o/oauth2/v2/auth' &&
      !url.port &&
      !url.username &&
      !url.password &&
      !url.hash
    );
  } catch {
    return false;
  }
}

export function buildCalendarActionBody(action: TutorCalendarAction) {
  if (action.action === 'connect') {
    return { action: 'connect' as const };
  }
  return {
    action: action.action,
    connection_id: action.connection_id,
    expected_version: action.expected_version,
  };
}

export function calendarIdempotencyStorageKey(sessionId: string, signature: string): string {
  return `git-tutor-calendar:${sessionId}:${signature}`;
}

export async function executeTutorCalendarAction(
  action: TutorCalendarAction,
  options: {
    getKey: (signature: string, storageKey: string) => string;
    clearKey: (storageKey: string) => void;
    onConflict: () => void;
    onNavigate: (href: string) => void;
    connectFailedMessage: string;
    roomCheckedMessage: string;
    disconnectedMessage: string;
    updatedMessage: string;
  },
): Promise<{ navigated: boolean; feedback: string }> {
  const payload = buildCalendarActionBody(action);
  const signature = JSON.stringify(payload);
  const storageKey = calendarIdempotencyStorageKey(documentSession(), signature);
  const idempotencyKey = options.getKey(signature, storageKey);
  const response = await sessionFetch('/api/tutor/calendar', {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      'Idempotency-Key': idempotencyKey,
    },
    body: signature,
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    if (response.status === 409) options.onConflict();
    throw new Error(body?.error?.message || options.connectFailedMessage);
  }
  const authorizationUrl: unknown = body?.data?.authorization_url ?? null;
  if (action.action === 'connect' || action.action === 'reconnect') {
    if (authorizationUrl === null) {
      options.clearKey(storageKey);
      return { navigated: false, feedback: options.updatedMessage };
    }
    if (typeof authorizationUrl !== 'string' || !authorizationMayNavigate(authorizationUrl)) {
      throw new Error(options.connectFailedMessage);
    }
    const safeHref = new URL(authorizationUrl).href;
    options.clearKey(storageKey);
    options.onNavigate(safeHref);
    return { navigated: true, feedback: '' };
  }
  options.clearKey(storageKey);
  if (action.action === 'recheck') {
    return { navigated: false, feedback: options.roomCheckedMessage };
  }
  return { navigated: false, feedback: options.disconnectedMessage };
}

export function TutorCalendarPanel({
  outcome,
  initialRecord,
}: {
  outcome?: string;
  initialRecord?: TutorCalendarRecord;
}) {
  const uiLanguage = useSiteLanguage();
  const { copy } = textByLanguage[uiLanguage];

  const [record, setRecord] = useState<TutorCalendarRecord | null>(initialRecord ?? null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [pending, setPending] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [error, setError] = useState('');
  const inFlight = useRef(false);
  const operation = useRef<{ signature: string; key: string } | null>(null);

  const reload = useCallback(() => {
    setLoadFailed(false);
    setAttempt(value => value + 1);
  }, []);

  useEffect(() => {
    if (initialRecord && attempt === 0) return;
    const controller = new AbortController();
    async function load() {
      try {
        const response = await sessionFetch('/api/tutor/calendar', {
          credentials: 'same-origin',
          cache: 'no-store',
          signal: controller.signal,
        });
        const body = await response.json().catch(() => null);
        if (controller.signal.aborted) return;
        const parsed = response.ok ? parseTutorCalendarRecord(body?.data) : null;
        if (!parsed) {
          setLoadFailed(true);
          return;
        }
        setRecord(parsed);
        setLoadFailed(false);
      } catch {
        if (!controller.signal.aborted) setLoadFailed(true);
      }
    }
    void load();
    return () => controller.abort();
  }, [attempt, initialRecord]);

  async function runAction(action: TutorCalendarAction) {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    setError('');
    setFeedback('');
    try {
      const result = await executeTutorCalendarAction(action, {
        getKey(signature, storageKey) {
          if (operation.current?.signature !== signature) {
            let key: string = crypto.randomUUID();
            try {
              const saved = sessionStorage.getItem(storageKey);
              if (saved && /^[0-9a-f-]{36}$/i.test(saved)) key = saved;
              sessionStorage.setItem(storageKey, key);
            } catch {
              /* Retry within this page when browser storage is disabled. */
            }
            operation.current = { key, signature };
          }
          return operation.current.key;
        },
        clearKey(storageKey) {
          try {
            sessionStorage.removeItem(storageKey);
          } catch {
            /* The request has already completed. */
          }
          operation.current = null;
        },
        onConflict: reload,
        onNavigate(href) {
          window.location.assign(href);
        },
        connectFailedMessage: copy.connectFailed,
        roomCheckedMessage: copy.roomChecked,
        disconnectedMessage: copy.disconnected,
        updatedMessage: copy.calendarUpdated,
      });
      if (!result.navigated) {
        setFeedback(result.feedback);
        reload();
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : copy.connectFailed);
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  const callbackMessage =
    typeof outcome === 'string' && Object.hasOwn(copy.oauthResults, outcome)
      ? copy.oauthResults[outcome]
      : undefined;

  const isSimulated = record?.integration_state === 'simulated';
  const roomStatusDescription = record
    ? isSimulated
      ? `${copy.simulated} · ${copy.states[record.integration_state]}`
      : record.state === 'preview_connected'
        ? `${transactionLabel(uiLanguage, 'Designated test bookings')} · ${copy.states[record.integration_state]}`
        : record.integration_state === 'verified'
          ? `${copy.live} · ${copy.states[record.integration_state]}`
          : `${copy.verification} · ${copy.states[record.integration_state]}`
    : '';

  return (
    <section className={styles.panel} aria-labelledby="tutor-calendar-heading">
      <header className={styles.header}>
        <h2 id="tutor-calendar-heading">{copy.integrationTitle}</h2>
        <button type="button" className={styles.secondary} onClick={reload} disabled={pending}>
          {copy.refreshShort}
        </button>
      </header>
      {callbackMessage && (
        <p
          className={outcome === 'connected' || outcome === 'verified' ? styles.feedback : styles.alert}
          role={outcome === 'connected' || outcome === 'verified' ? 'status' : 'alert'}
        >
          {callbackMessage}
        </p>
      )}
      {feedback && (
        <p className={styles.feedback} role="status">
          {feedback}
        </p>
      )}
      {error && (
        <p className={styles.alert} role="alert">
          {error}
        </p>
      )}
      {loadFailed && (
        <p className={styles.alert} role="alert">
          <span>{copy.dashboardQuiet}</span>
          <button type="button" className={styles.secondary} onClick={reload}>
            {transactionLabel(uiLanguage, 'Try again')}
          </button>
        </p>
      )}
      {!record && !loadFailed && (
        <p className={styles.feedback} role="status">
          {copy.calendarLoading}
        </p>
      )}
      {record && (
        <div
          className={styles.statusCard}
          data-integration={record.integration_state}
          data-state={record.state}
        >
          <p className={styles.integrationNote}>{roomStatusDescription}</p>
          <dl className={styles.facts}>
            <div>
              <dt>{copy.connectionState}</dt>
              <dd>
                <span className={styles.state}>{copy.states[record.state] || record.state}</span>
              </dd>
            </div>
            <div>
              <dt>{copy.organizer}</dt>
              <dd>
                {record.organizer_email ? (
                  <span dir="ltr">{record.organizer_email}</span>
                ) : (
                  transactionLabel(
                    uiLanguage,
                    isSimulated ? 'Practice organizer' : 'Google organizer',
                  )
                )}
              </dd>
            </div>
            <div>
              <dt>{isSimulated ? copy.lastSimulatedCheck : copy.lastVerified}</dt>
              <dd>
                {record.last_verified_at ? (
                  <time dateTime={record.last_verified_at}>
                    <CairoTimestamp value={record.last_verified_at} />
                  </time>
                ) : isSimulated ? (
                  copy.noCheck
                ) : (
                  copy.neverVerified
                )}
              </dd>
            </div>
          </dl>
          <div className={styles.actions}>
            {showConnect(record) && (
              <button
                type="button"
                className={styles.primary}
                disabled={pending}
                onClick={() => void runAction({ action: 'connect' })}
              >
                {copy.connectCalendar}
              </button>
            )}
            {showRecheck(record) && record.connection_id && (
              <button
                type="button"
                className={styles.secondary}
                disabled={pending}
                onClick={() =>
                  void runAction({
                    action: 'recheck',
                    connection_id: record.connection_id!,
                    expected_version: record.version,
                  })
                }
              >
                {copy.recheckRoom}
              </button>
            )}
            {showReconnect(record) && record.connection_id && (
              <button
                type="button"
                className={
                  record.state === 'reauthorization_required' ||
                  record.integration_state === 'verification_required'
                    ? styles.primary
                    : styles.secondary
                }
                disabled={pending}
                onClick={() =>
                  void runAction({
                    action: 'reconnect',
                    connection_id: record.connection_id!,
                    expected_version: record.version,
                  })
                }
              >
                {isSimulated ? copy.reconnectSimulated : copy.reconnect}
              </button>
            )}
            {showDisconnect(record) && record.connection_id && (
              <button
                type="button"
                className={styles.secondary}
                disabled={pending}
                onClick={() =>
                  void runAction({
                    action: 'disconnect',
                    connection_id: record.connection_id!,
                    expected_version: record.version,
                  })
                }
              >
                {copy.disconnectCalendar}
              </button>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

export function TutorCalendarDashboardStatus({
  initialState,
}: {
  initialState?: { record?: TutorCalendarRecord | null; failed?: boolean };
}) {
  const [record, setRecord] = useState<TutorCalendarRecord | null>(initialState?.record ?? null);
  const [failed, setFailed] = useState(Boolean(initialState?.failed));

  useEffect(() => {
    if (initialState) return;
    const controller = new AbortController();
    async function load() {
      try {
        const response = await sessionFetch('/api/tutor/calendar', {
          credentials: 'same-origin',
          cache: 'no-store',
          signal: controller.signal,
        });
        const body = await response.json().catch(() => null);
        if (controller.signal.aborted) return;
        const parsed = response.ok ? parseTutorCalendarRecord(body?.data) : null;
        if (!parsed) {
          setFailed(true);
          return;
        }
        setRecord(parsed);
        setFailed(false);
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      }
    }
    void load();
    return () => controller.abort();
  }, [initialState]);

  const needsAttention = record ? attentionNeeded(record) : false;

  return (
    <div
      className={styles.dashboardStatus}
      data-attention={needsAttention ? 'true' : undefined}
    >
      {needsAttention && (
        <p className={styles.dashboardNote} role="status">
          <StaffMessage text={englishMeetingCopy.dashboardAttention} />
        </p>
      )}
      {!needsAttention && failed && (
        <p className={styles.dashboardQuiet}>
          <StaffMessage text={englishMeetingCopy.dashboardQuiet} />
        </p>
      )}
      <Link href="/tutor/calendar" className={styles.dashboardLink}>
        <StaffMessage text={englishMeetingCopy.dashboardOpen} />
      </Link>
    </div>
  );
}
