import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { MeetingView } from '../../src/modules/teaching/meetings';

const mocks = vi.hoisted(() => ({
  sessionFetch: vi.fn(),
  documentSession: vi.fn(() => 'session-view-1'),
  requireAccount: vi.fn(async () => ({
    account_id: '00000000-0000-4000-8000-000000000001',
    roles: ['tutor'],
    authorized_learner_ids: [],
  })),
}));

vi.mock('server-only', () => ({}));
vi.mock('../../src/components/session-fetch', () => ({
  sessionFetch: mocks.sessionFetch,
  documentSession: mocks.documentSession,
}));
vi.mock('../../src/server/auth', () => ({
  requireAccount: mocks.requireAccount,
}));

import { SiteLanguageProvider } from '../../src/components/site-language';
import {
  TutorCalendarDashboardStatus,
  TutorCalendarPanel,
  attentionNeeded,
  authorizationMayNavigate,
  buildCalendarActionBody,
  calendarIdempotencyStorageKey,
  executeTutorCalendarAction,
  showConnect,
  showDisconnect,
  showRecheck,
  showReconnect,
  type TutorCalendarRecord,
} from '../../src/components/teaching/tutor-calendar-panel';
import {
  MeetingPanel,
  integrationStateLabel,
  needsStaffAttention,
} from '../../src/components/teaching/meeting-panel';
import { meetingCopy } from '../../src/locales/meetings';
import { meetingCopy as arabicMeetingCopy } from '../../src/locales/ar-transaction/meetings';
import TutorCalendarPage from '../../src/app/tutor/calendar/page';

const CONN_ID = '11111111-1111-4111-8111-111111111111';
const OCC_ID = '22222222-2222-4222-8222-222222222222';
const IDEM_KEY = '33333333-3333-4333-8333-333333333333';

function calendarRecord(overrides: Partial<TutorCalendarRecord> = {}): TutorCalendarRecord {
  return {
    connection_id: CONN_ID,
    version: 3,
    state: 'connected',
    organizer_email: 'tutor.host@example.test',
    integration_state: 'simulated',
    last_verified_at: '2026-12-01T10:00:00Z',
    ...overrides,
  };
}

function meetingView(overrides: Partial<MeetingView> = {}): MeetingView {
  return {
    occurrence_id: OCC_ID,
    occurrence_version: 2,
    meeting_generation: 1,
    start_at: '2026-12-10T10:00:00Z',
    end_at: '2026-12-10T11:30:00Z',
    server_now: '2026-12-10T09:30:00Z',
    meeting_status: 'ready',
    integration_state: 'simulated',
    can_join: true,
    join_path: `/api/v1/occurrences/${OCC_ID}/meeting/access`,
    reason: null,
    ...overrides,
  };
}

beforeEach(() => {
  mocks.sessionFetch.mockReset();
  mocks.documentSession.mockReset();
  mocks.documentSession.mockReturnValue('session-view-1');
  mocks.requireAccount.mockClear();
});

describe('tutor calendar pure decision helpers', () => {
  test('showRecheck is true only for active simulated connections', () => {
    expect(showRecheck({ connection_id: CONN_ID, state: 'connected', integration_state: 'simulated' })).toBe(true);
    expect(showRecheck({ connection_id: null, state: 'not_connected', integration_state: 'simulated' })).toBe(false);
    expect(showRecheck({ connection_id: CONN_ID, state: 'revoked', integration_state: 'simulated' })).toBe(false);
    expect(showRecheck({ connection_id: CONN_ID, state: 'connected', integration_state: 'verified' })).toBe(false);
    expect(showRecheck({ connection_id: CONN_ID, state: 'connected', integration_state: 'verification_required' })).toBe(false);
    expect(showRecheck({ connection_id: CONN_ID, state: 'preview_connected', integration_state: 'verification_required' })).toBe(false);
    expect(showRecheck({ connection_id: CONN_ID, state: 'preview_connected', integration_state: 'simulated' })).toBe(false);
  });

  test('showConnect, showReconnect, showDisconnect reflect connection lifecycle', () => {
    expect(showConnect({ state: 'not_connected' })).toBe(true);
    expect(showConnect({ state: 'revoked' })).toBe(false);
    expect(showConnect({ state: 'connected' })).toBe(false);

    expect(showReconnect({ connection_id: CONN_ID, state: 'connected' })).toBe(true);
    expect(showReconnect({ connection_id: CONN_ID, state: 'preview_connected' })).toBe(true);
    expect(showReconnect({ connection_id: CONN_ID, state: 'reauthorization_required' })).toBe(true);
    expect(showReconnect({ connection_id: null, state: 'not_connected' })).toBe(false);
    expect(showReconnect({ connection_id: CONN_ID, state: 'revoked' })).toBe(true);

    expect(showDisconnect({ connection_id: CONN_ID, state: 'connected' })).toBe(true);
    expect(showDisconnect({ connection_id: CONN_ID, state: 'preview_connected' })).toBe(true);
    expect(showDisconnect({ connection_id: CONN_ID, state: 'reauthorization_required' })).toBe(true);
    expect(showDisconnect({ connection_id: null, state: 'not_connected' })).toBe(false);
    expect(showDisconnect({ connection_id: CONN_ID, state: 'revoked' })).toBe(false);
  });

  test('attentionNeeded flags disconnected, reauth, revoked, or verification_required states', () => {
    expect(attentionNeeded({ state: 'not_connected', integration_state: 'simulated' })).toBe(true);
    expect(attentionNeeded({ state: 'reauthorization_required', integration_state: 'verified' })).toBe(true);
    expect(attentionNeeded({ state: 'revoked', integration_state: 'verified' })).toBe(true);
    expect(attentionNeeded({ state: 'connected', integration_state: 'verification_required' })).toBe(true);
    expect(attentionNeeded({ state: 'preview_connected', integration_state: 'verification_required' })).toBe(true);
    expect(attentionNeeded({ state: 'connected', integration_state: 'verified' })).toBe(false);
    expect(attentionNeeded({ state: 'connected', integration_state: 'simulated' })).toBe(false);
  });

  test('authorizationMayNavigate allows only real Google OAuth URLs without credentials or hash', () => {
    expect(authorizationMayNavigate('https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&state=xyz')).toBe(true);
    expect(authorizationMayNavigate(null)).toBe(false);
    expect(authorizationMayNavigate(undefined)).toBe(false);
    expect(authorizationMayNavigate('')).toBe(false);
    expect(authorizationMayNavigate('http://accounts.google.com/o/oauth2/v2/auth?state=1')).toBe(false);
    expect(authorizationMayNavigate('https://evil.example/o/oauth2/v2/auth?state=1')).toBe(false);
    expect(authorizationMayNavigate('https://accounts.google.com/o/oauth2/v2/other')).toBe(false);
    expect(authorizationMayNavigate('https://user@accounts.google.com/o/oauth2/v2/auth')).toBe(false);
    expect(authorizationMayNavigate('https://user:pass@accounts.google.com/o/oauth2/v2/auth')).toBe(false);
    expect(authorizationMayNavigate('https://accounts.google.com:8443/o/oauth2/v2/auth')).toBe(false);
    expect(authorizationMayNavigate('https://accounts.google.com/o/oauth2/v2/auth#fragment')).toBe(false);
    expect(authorizationMayNavigate('/tutor/calendar')).toBe(false);
  });

  test('buildCalendarActionBody sends exact required fields per action', () => {
    expect(buildCalendarActionBody({ action: 'connect' })).toEqual({ action: 'connect' });
    expect(Object.keys(buildCalendarActionBody({ action: 'connect' }))).toEqual(['action']);
    expect(buildCalendarActionBody({ action: 'reconnect', connection_id: CONN_ID, expected_version: 4 })).toEqual({
      action: 'reconnect',
      connection_id: CONN_ID,
      expected_version: 4,
    });
    expect(buildCalendarActionBody({ action: 'recheck', connection_id: CONN_ID, expected_version: 4 })).toEqual({
      action: 'recheck',
      connection_id: CONN_ID,
      expected_version: 4,
    });
    expect(buildCalendarActionBody({ action: 'disconnect', connection_id: CONN_ID, expected_version: 4 })).toEqual({
      action: 'disconnect',
      connection_id: CONN_ID,
      expected_version: 4,
    });
  });

  test('idempotency storage key uses git-tutor-calendar prefix plus session and action signature', () => {
    const key = calendarIdempotencyStorageKey('view-123', '{"action":"connect"}');
    expect(key).toBe('git-tutor-calendar:view-123:{"action":"connect"}');
    expect(key).not.toContain('@');
  });
});

describe('executeTutorCalendarAction API contract', () => {
  test('connect POST sends { action: "connect" } only and navigates on real Google URL', async () => {
    const googleUrl = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=test&state=abc';
    mocks.sessionFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ data: { authorization_url: googleUrl } }),
    });
    const onNavigate = vi.fn();
    const onConflict = vi.fn();
    const clearKey = vi.fn();
    const seenKeys: string[] = [];

    const result = await executeTutorCalendarAction(
      { action: 'connect' },
      {
        getKey: (_sig, storageKey) => {
          seenKeys.push(storageKey);
          return IDEM_KEY;
        },
        clearKey,
        onConflict,
        onNavigate,
        connectFailedMessage: meetingCopy.connectFailed,
        roomCheckedMessage: meetingCopy.roomChecked,
        disconnectedMessage: meetingCopy.disconnected,
        updatedMessage: meetingCopy.calendarUpdated,
      },
    );

    expect(mocks.sessionFetch).toHaveBeenCalledTimes(1);
    const [path, init] = mocks.sessionFetch.mock.calls[0];
    expect(path).toBe('/api/tutor/calendar');
    expect(init.method).toBe('POST');
    expect(init.credentials).toBe('same-origin');
    expect(init.headers).toEqual({
      'Content-Type': 'application/json',
      'Idempotency-Key': IDEM_KEY,
    });
    expect(JSON.parse(init.body)).toEqual({ action: 'connect' });
    expect(Object.keys(JSON.parse(init.body))).toEqual(['action']);
    expect(seenKeys[0]).toBe('git-tutor-calendar:session-view-1:{"action":"connect"}');
    expect(clearKey).toHaveBeenCalledWith(seenKeys[0]);
    expect(onNavigate).toHaveBeenCalledWith(googleUrl);
    expect(onConflict).not.toHaveBeenCalled();
    expect(result.navigated).toBe(true);
  });

  test('connect with null authorization_url does not navigate and returns status feedback', async () => {
    mocks.sessionFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ data: { authorization_url: null } }),
    });
    const onNavigate = vi.fn();

    const result = await executeTutorCalendarAction(
      { action: 'connect' },
      {
        getKey: () => IDEM_KEY,
        clearKey: vi.fn(),
        onConflict: vi.fn(),
        onNavigate,
        connectFailedMessage: meetingCopy.connectFailed,
        roomCheckedMessage: meetingCopy.roomChecked,
        disconnectedMessage: meetingCopy.disconnected,
        updatedMessage: meetingCopy.calendarUpdated,
      },
    );

    expect(onNavigate).not.toHaveBeenCalled();
    expect(result).toEqual({ navigated: false, feedback: meetingCopy.calendarUpdated });
  });

  test('connect rejects non-Google authorization_url with connectFailed and does not navigate', async () => {
    mocks.sessionFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ data: { authorization_url: 'https://evil.example/o/oauth2/v2/auth' } }),
    });
    const onNavigate = vi.fn();

    await expect(
      executeTutorCalendarAction(
        { action: 'connect' },
        {
          getKey: () => IDEM_KEY,
          clearKey: vi.fn(),
          onConflict: vi.fn(),
          onNavigate,
          connectFailedMessage: meetingCopy.connectFailed,
          roomCheckedMessage: meetingCopy.roomChecked,
          disconnectedMessage: meetingCopy.disconnected,
          updatedMessage: meetingCopy.calendarUpdated,
        },
      ),
    ).rejects.toThrow(meetingCopy.connectFailed);
    expect(onNavigate).not.toHaveBeenCalled();
  });

  test('reconnect and disconnect include connection_id and expected_version; disconnect never navigates', async () => {
    mocks.sessionFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ data: { authorization_url: null } }),
    });
    await executeTutorCalendarAction(
      { action: 'reconnect', connection_id: CONN_ID, expected_version: 5 },
      {
        getKey: () => IDEM_KEY,
        clearKey: vi.fn(),
        onConflict: vi.fn(),
        onNavigate: vi.fn(),
        connectFailedMessage: meetingCopy.connectFailed,
        roomCheckedMessage: meetingCopy.roomChecked,
        disconnectedMessage: meetingCopy.disconnected,
        updatedMessage: meetingCopy.calendarUpdated,
      },
    );
    expect(JSON.parse(mocks.sessionFetch.mock.calls[0][1].body)).toEqual({
      action: 'reconnect',
      connection_id: CONN_ID,
      expected_version: 5,
    });

    mocks.sessionFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ data: { authorization_url: 'https://accounts.google.com/o/oauth2/v2/auth?should=ignore' } }),
    });
    const onNavigate = vi.fn();
    const disconnectResult = await executeTutorCalendarAction(
      { action: 'disconnect', connection_id: CONN_ID, expected_version: 6 },
      {
        getKey: () => IDEM_KEY,
        clearKey: vi.fn(),
        onConflict: vi.fn(),
        onNavigate,
        connectFailedMessage: meetingCopy.connectFailed,
        roomCheckedMessage: meetingCopy.roomChecked,
        disconnectedMessage: meetingCopy.disconnected,
        updatedMessage: meetingCopy.calendarUpdated,
      },
    );
    expect(JSON.parse(mocks.sessionFetch.mock.calls[1][1].body)).toEqual({
      action: 'disconnect',
      connection_id: CONN_ID,
      expected_version: 6,
    });
    expect(onNavigate).not.toHaveBeenCalled();
    expect(disconnectResult).toEqual({ navigated: false, feedback: meetingCopy.disconnected });
  });

  test('recheck never navigates and HTTP 409 triggers conflict reload', async () => {
    mocks.sessionFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ data: { authorization_url: 'https://accounts.google.com/o/oauth2/v2/auth?should=ignore' } }),
    });
    const onNavigate = vi.fn();
    const recheckResult = await executeTutorCalendarAction(
      { action: 'recheck', connection_id: CONN_ID, expected_version: 2 },
      {
        getKey: () => IDEM_KEY,
        clearKey: vi.fn(),
        onConflict: vi.fn(),
        onNavigate,
        connectFailedMessage: meetingCopy.connectFailed,
        roomCheckedMessage: meetingCopy.roomChecked,
        disconnectedMessage: meetingCopy.disconnected,
        updatedMessage: meetingCopy.calendarUpdated,
      },
    );
    expect(onNavigate).not.toHaveBeenCalled();
    expect(recheckResult).toEqual({ navigated: false, feedback: meetingCopy.roomChecked });

    mocks.sessionFetch.mockResolvedValueOnce({
      ok: false,
      status: 409,
      json: async () => ({ error: { message: 'Version conflict' } }),
    });
    const onConflict = vi.fn();
    await expect(
      executeTutorCalendarAction(
        { action: 'disconnect', connection_id: CONN_ID, expected_version: 2 },
        {
          getKey: () => IDEM_KEY,
          clearKey: vi.fn(),
          onConflict,
          onNavigate: vi.fn(),
          connectFailedMessage: meetingCopy.connectFailed,
          roomCheckedMessage: meetingCopy.roomChecked,
          disconnectedMessage: meetingCopy.disconnected,
          updatedMessage: meetingCopy.calendarUpdated,
        },
      ),
    ).rejects.toThrow('Version conflict');
    expect(onConflict).toHaveBeenCalledTimes(1);
  });
});

describe('TutorCalendarPanel static rendering', () => {
  test('not_connected panel offers single Connect calendar action and no anchor links', () => {
    const html = renderToStaticMarkup(
      createElement(TutorCalendarPanel, {
        initialRecord: calendarRecord({
          connection_id: null,
          version: 0,
          state: 'not_connected',
          organizer_email: null,
          integration_state: 'verification_required',
          last_verified_at: null,
        }),
      }),
    );
    expect(html).toContain(meetingCopy.connectCalendar);
    expect(html).toContain(meetingCopy.states.not_connected);
    expect(html).toContain(meetingCopy.neverVerified);
    expect(html).not.toContain(meetingCopy.recheckRoom);
    expect(html).not.toContain(meetingCopy.disconnectCalendar);
    expect(html).not.toContain('<a ');
    expect(html).not.toContain('href=');
    expect(html).not.toContain('accounts.google.com');
    expect(html).not.toContain('meet.google.com');
  });

  test('simulated connection shows recheck, plain LTR email, and no Google authorization link', () => {
    const html = renderToStaticMarkup(
      createElement(TutorCalendarPanel, {
        initialRecord: calendarRecord({
          state: 'connected',
          integration_state: 'simulated',
          organizer_email: 'practice.tutor@example.test',
          last_verified_at: null,
        }),
      }),
    );
    expect(html).toContain(meetingCopy.recheckRoom);
    expect(html).toContain(meetingCopy.reconnectSimulated);
    expect(html).toContain(meetingCopy.disconnectCalendar);
    expect(html).toContain(meetingCopy.simulated);
    expect(html).toContain(meetingCopy.noCheck);
    expect(html).toContain('dir="ltr">practice.tutor@example.test<');
    expect(html).not.toContain('mailto:');
    expect(html).not.toContain('Google Meet');
    expect(html).not.toContain('accounts.google.com');
    expect(html).not.toContain('href=');
  });

  test('verified and preview_connected connections do not show recheck and keep preview distinct from verified Google Meet', () => {
    const verifiedHtml = renderToStaticMarkup(
      createElement(TutorCalendarPanel, {
        initialRecord: calendarRecord({
          state: 'connected',
          integration_state: 'verified',
          organizer_email: 'live.tutor@example.test',
        }),
      }),
    );
    expect(verifiedHtml).not.toContain(meetingCopy.recheckRoom);
    expect(verifiedHtml).toContain(meetingCopy.reconnect);
    expect(verifiedHtml).toContain(meetingCopy.disconnectCalendar);
    expect(verifiedHtml).toContain('Google Meet');
    expect(verifiedHtml).toContain('dir="ltr">live.tutor@example.test<');
    expect(verifiedHtml).not.toContain('mailto:');
    expect(verifiedHtml).not.toContain('href=');

    const previewHtml = renderToStaticMarkup(
      createElement(TutorCalendarPanel, {
        initialRecord: calendarRecord({
          state: 'preview_connected',
          integration_state: 'verification_required',
          organizer_email: null,
          last_verified_at: null,
        }),
      }),
    );
    expect(previewHtml).not.toContain(meetingCopy.recheckRoom);
    expect(previewHtml).not.toContain('Google Meet');
    expect(previewHtml).toContain(meetingCopy.states.preview_connected);
    expect(previewHtml).toContain(meetingCopy.states.verification_required);
    expect(previewHtml).toContain('Google organizer');
    expect(previewHtml).not.toContain('href=');
  });

  test('Arabic tutor calendar panel renders Arabic copy without dialect fillers', () => {
    const html = renderToStaticMarkup(
      SiteLanguageProvider({
        language: 'ar',
        children: createElement(TutorCalendarPanel, {
          initialRecord: calendarRecord({
            state: 'revoked',
            integration_state: 'verification_required',
            organizer_email: null,
            last_verified_at: null,
          }),
        }),
      }),
    );
    expect(html).toContain(arabicMeetingCopy.reconnect);
    expect(html).toContain(arabicMeetingCopy.states.revoked);
    expect(html).not.toContain(arabicMeetingCopy.disconnectCalendar);
  });
});

describe('TutorCalendarDashboardStatus and page auth', () => {
  test('dashboard status shows attention or quiet unavailable note without exposing organizer email', () => {
    const attentionHtml = renderToStaticMarkup(
      createElement(TutorCalendarDashboardStatus, {
        initialState: {
          record: calendarRecord({
            state: 'reauthorization_required',
            organizer_email: 'secret.organizer@example.test',
            integration_state: 'verified',
          }),
        },
      }),
    );
    expect(attentionHtml).toContain(meetingCopy.dashboardAttention);
    expect(attentionHtml).toContain('href="/tutor/calendar"');
    expect(attentionHtml).toContain(meetingCopy.dashboardOpen);
    expect(attentionHtml).not.toContain('secret.organizer@example.test');

    const quietHtml = renderToStaticMarkup(
      createElement(TutorCalendarDashboardStatus, {
        initialState: { failed: true },
      }),
    );
    expect(quietHtml).toContain(meetingCopy.dashboardQuiet);
    expect(quietHtml).toContain('href="/tutor/calendar"');
    expect(quietHtml).not.toContain('Error:');
  });

  test('/tutor/calendar page calls requireAccount("tutor") before rendering', async () => {
    const element = await TutorCalendarPage({ searchParams: Promise.resolve({}) });
    expect(mocks.requireAccount).toHaveBeenCalledWith('tutor');
    expect(element.props.kind).toBe('tutor');
    expect(element.props.activePath).toBe('/tutor/calendar');
    expect(element.props.title).toBe(meetingCopy.tutorCalendarTitle);
    expect(element.props.description).toBe(meetingCopy.tutorCalendarDescription);
  });
});

describe('MeetingPanel integration distinctions and staff attention', () => {
  test('keeps e2e strings, distinguishes simulated/verified/verification_required, and omits href before join', () => {
    const simulatedHtml = renderToStaticMarkup(
      createElement(MeetingPanel, {
        occurrenceId: OCC_ID,
        view: 'customer',
        initialData: meetingView({ integration_state: 'simulated' }),
      }),
    );
    expect(simulatedHtml).toContain('aria-label="Session room"');
    expect(simulatedHtml).toContain('data-integration="simulated"');
    expect(simulatedHtml).toContain('Room ready');
    expect(simulatedHtml).toContain('Starts in');
    expect(simulatedHtml).toContain('Preview simulated meeting');
    expect(simulatedHtml).toContain('Practice room · simulated meeting');
    expect(simulatedHtml).not.toContain('Google Meet');
    expect(simulatedHtml).not.toContain('href=');
    expect(simulatedHtml).not.toContain('meet.google.com');
    expect(simulatedHtml).not.toContain('/meeting/access');

    const verifiedHtml = renderToStaticMarkup(
      createElement(MeetingPanel, {
        occurrenceId: OCC_ID,
        view: 'tutor',
        initialData: meetingView({ integration_state: 'verified' }),
      }),
    );
    expect(verifiedHtml).toContain('data-integration="verified"');
    expect(verifiedHtml).toContain('Google Meet');
    expect(verifiedHtml).toContain('Join session');
    expect(verifiedHtml).not.toContain('href=');
    expect(verifiedHtml).not.toContain('meet.google.com');

    const verifyReqHtml = renderToStaticMarkup(
      createElement(MeetingPanel, {
        occurrenceId: OCC_ID,
        view: 'customer',
        initialData: meetingView({
          integration_state: 'verification_required',
          meeting_status: 'pending',
          can_join: false,
          join_path: null,
          reason: 'LIVE_VERIFICATION_REQUIRED',
        }),
      }),
    );
    expect(verifyReqHtml).toContain('data-integration="verification_required"');
    expect(verifyReqHtml).toContain(meetingCopy.verification);
    expect(verifyReqHtml).not.toContain('Google Meet');
    expect(verifyReqHtml).not.toContain('href=');
    expect(integrationStateLabel('verification_required', meetingCopy)).toBe(meetingCopy.verification);
  });

  test('admin view shows Room needs staff attention without href; customer and tutor views omit it', () => {
    const failedData = meetingView({
      meeting_status: 'failed',
      integration_state: 'verification_required',
      can_join: false,
      join_path: null,
      reason: 'PROVIDER_FAILED',
    });

    expect(needsStaffAttention('admin', failedData)).toBe(true);
    expect(needsStaffAttention('admin', { meeting_status: 'revoked', reason: 'ACCESS_REVOKED' })).toBe(true);
    expect(needsStaffAttention('admin', { meeting_status: 'pending', reason: 'LIVE_VERIFICATION_REQUIRED' })).toBe(true);
    expect(needsStaffAttention('admin', { meeting_status: 'pending', reason: 'CALENDAR_ORGANIZER_CAPACITY' })).toBe(true);
    expect(needsStaffAttention('admin', { meeting_status: 'ready', reason: null })).toBe(false);
    expect(needsStaffAttention('customer', failedData)).toBe(false);
    expect(needsStaffAttention('tutor', failedData)).toBe(false);

    const adminHtml = renderToStaticMarkup(
      createElement(MeetingPanel, {
        occurrenceId: OCC_ID,
        view: 'admin',
        initialData: failedData,
      }),
    );
    expect(adminHtml).toContain('aria-label="Room needs staff attention"');
    expect(adminHtml).toContain(meetingCopy.reasons.PROVIDER_FAILED);
    expect(adminHtml).toContain(meetingCopy.attentionNext);
    expect(adminHtml).not.toContain('href=');
    expect(adminHtml).not.toContain('<a ');
    expect(adminHtml).not.toContain('meet.google.com');

    for (const view of ['customer', 'tutor'] as const) {
      const nonAdminHtml = renderToStaticMarkup(
        createElement(MeetingPanel, {
          occurrenceId: OCC_ID,
          view,
          initialData: failedData,
        }),
      );
      expect(nonAdminHtml).not.toContain('Room needs staff attention');
      expect(nonAdminHtml).not.toContain('href=');
    }

    const meetingPanelSource = readFileSync(
      resolve(process.cwd(), 'src/components/teaching/meeting-panel.tsx'),
      'utf8',
    );
    expect(meetingPanelSource).not.toMatch(/<a\b/);
    expect(meetingPanelSource).not.toMatch(/\bhref\s*=/);
  });

  test('ar-staff-messages.json stays valid JSON and includes all new StaffMessage keys', () => {
    const parsed = JSON.parse(
      readFileSync(resolve(process.cwd(), 'src/locales/ar-staff-messages.json'), 'utf8'),
    ) as Record<string, string>;
    expect(parsed['Meet calendar']).toBe('تقويم الاجتماعات');
    expect(parsed[meetingCopy.tutorCalendarDescription]).toBeTruthy();
    expect(parsed[meetingCopy.dashboardAttention]).toBeTruthy();
    expect(parsed[meetingCopy.dashboardQuiet]).toBeTruthy();
    expect(parsed[meetingCopy.dashboardOpen]).toBeTruthy();
  });
});
