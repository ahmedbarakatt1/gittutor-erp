import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  sessionFetch: vi.fn(),
  documentSession: vi.fn(() => 'session-view-1'),
  requireAccount: vi.fn(async () => ({
    account_id: '00000000-0000-4000-8000-000000000001',
    roles: ['tutor'],
    authorized_learner_ids: [],
  })),
  isSessionLink: vi.fn((value: string) => value === 'https://rooms.example/session'),
}));

vi.mock('server-only', () => ({}));
vi.mock('../../src/components/session-fetch', () => ({
  sessionFetch: mocks.sessionFetch,
  documentSession: mocks.documentSession,
}));
vi.mock('../../src/server/auth', () => ({
  requireAccount: mocks.requireAccount,
}));
vi.mock('@/modules/teaching/session-link', () => ({
  isSessionLink: mocks.isSessionLink,
}));

import { SiteLanguageProvider } from '../../src/components/site-language';
import {
  MeetingPanel,
  clearSessionLinkPayload,
  openSessionLink,
  sessionLinkPayload,
  type SessionMeetingView,
} from '../../src/components/teaching/meeting-panel';
import { meetingCopy } from '../../src/locales/meetings';
import { meetingCopy as arabicMeetingCopy } from '../../src/locales/ar-transaction/meetings';
const OCC_ID = '22222222-2222-4222-8222-222222222222';
function meetingView(overrides: Partial<SessionMeetingView> = {}): SessionMeetingView {
  return {
    occurrence_id: OCC_ID,
    occurrence_version: 2,
    meeting_generation: 1,
    start_at: '2026-12-10T10:00:00Z',
    end_at: '2026-12-10T11:30:00Z',
    server_now: '2026-12-10T09:30:00Z',
    meeting_status: 'ready',
    integration_state: 'manual',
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
  mocks.isSessionLink.mockReset();
  mocks.isSessionLink.mockImplementation((value: string) => value === 'https://rooms.example/session');
});

describe('MeetingPanel session link', () => {
  test('shows the session meeting, keeps the local schedule, and puts no link on status', () => {
    const readyHtml = renderToStaticMarkup(
      createElement(MeetingPanel, {
        occurrenceId: OCC_ID,
        view: 'customer',
        initialData: meetingView(),
      }),
    );
    expect(readyHtml).toContain('aria-label="Session meeting"');
    expect(readyHtml).toContain('Session meeting</h2>');
    expect(readyHtml).toContain('data-integration="manual"');
    expect(readyHtml).toContain(meetingCopy.status.ready);
    expect(readyHtml).toContain('Starts in');
    expect(readyHtml).toContain('Cairo time');
    expect(readyHtml).toContain('Join session');
    expect(readyHtml).not.toContain('href=');
    expect(readyHtml).not.toContain('<a');
    expect(readyHtml).not.toContain('https://');
    expect(readyHtml).not.toContain('meet.google.com');
    expect(readyHtml).not.toContain('Google');
    expect(readyHtml).not.toContain('/meeting/access');
    expect(readyHtml).not.toContain('Preview simulated meeting');

    const scheduledHtml = renderToStaticMarkup(
      createElement(MeetingPanel, {
        occurrenceId: OCC_ID,
        view: 'customer',
        displayedSchedule: { start: '2026-12-10T10:00:00Z', end: '2026-12-10T11:30:00Z' },
        initialData: meetingView(),
      }),
    );
    expect(scheduledHtml).toContain('Starts in');
    expect(scheduledHtml).not.toContain('Cairo time');
    expect(scheduledHtml).not.toContain('<time');
    expect(scheduledHtml).not.toContain('href=');

    const blockedHtml = renderToStaticMarkup(
      createElement(MeetingPanel, {
        occurrenceId: OCC_ID,
        view: 'customer',
        initialData: meetingView({
          meeting_status: 'not_requested',
          can_join: false,
          join_path: null,
          reason: 'INSTRUCTOR_LINK_REQUIRED',
        }),
      }),
    );
    expect(blockedHtml).toContain(meetingCopy.status.not_requested);
    expect(blockedHtml).toContain(meetingCopy.reasons.INSTRUCTOR_LINK_REQUIRED);
    expect(blockedHtml).not.toContain('Join session');
    expect(blockedHtml).not.toContain('<a');
    expect(blockedHtml).not.toContain('href=');

    const endedHtml = renderToStaticMarkup(
      createElement(MeetingPanel, {
        occurrenceId: OCC_ID,
        view: 'customer',
        initialData: meetingView({
          meeting_status: 'revoked',
          can_join: false,
          join_path: null,
          reason: 'SESSION_ENDED',
        }),
      }),
    );
    expect(endedHtml).toContain(meetingCopy.ended);
    expect(endedHtml).toContain(meetingCopy.reasons.SESSION_ENDED);
    expect(endedHtml).not.toContain('Join session');
    expect(endedHtml).not.toContain('Save session link');
  });

  test('tutor saves and clears only meet_url; admin has no retry, replace, or preview', () => {
    const tutorHtml = renderToStaticMarkup(
      createElement(MeetingPanel, {
        occurrenceId: OCC_ID,
        view: 'tutor',
        initialData: meetingView(),
      }),
    );
    expect(tutorHtml).toContain('Session link');
    expect(tutorHtml).toContain('Save session link');
    expect(tutorHtml).toContain('name="meet_url"');
    expect(tutorHtml).toMatch(/maxlength="2048"/i);
    expect(tutorHtml).toContain(meetingCopy.clearLink);
    expect(tutorHtml).toContain('Join session');
    expect(tutorHtml).not.toContain('href=');
    expect(tutorHtml).not.toContain('Google Meet');

    const adminHtml = renderToStaticMarkup(
      createElement(MeetingPanel, {
        occurrenceId: OCC_ID,
        view: 'admin',
        initialData: meetingView({
          meeting_status: 'revoked',
          can_join: false,
          join_path: null,
          reason: 'ACCESS_REVOKED',
        }),
      }),
    );
    expect(adminHtml).toContain('aria-label="Session meeting"');
    expect(adminHtml).toContain(meetingCopy.status.revoked);
    expect(adminHtml).toContain(meetingCopy.reasons.ACCESS_REVOKED);
    expect(adminHtml).not.toContain('Save session link');
    expect(adminHtml).not.toContain('Manage room access');
    expect(adminHtml).not.toContain('Recheck room provisioning');
    expect(adminHtml).not.toContain('Replace meeting access');
    expect(adminHtml).not.toContain('Room needs staff attention');
    expect(adminHtml).not.toContain('<a');
    expect(adminHtml).not.toContain('href=');

    const arabicHtml = renderToStaticMarkup(
      SiteLanguageProvider({
        language: 'ar',
        children: createElement(MeetingPanel, {
          occurrenceId: OCC_ID,
          view: 'tutor',
          initialData: meetingView({ can_join: false, join_path: null, reason: 'NOT_CONFIRMED', meeting_status: 'not_requested' }),
        }),
      }),
    );
    expect(arabicHtml).toContain(arabicMeetingCopy.title);
    expect(arabicHtml).toContain(arabicMeetingCopy.linkLabel);
    expect(arabicHtml).toContain(arabicMeetingCopy.saveLink);
    expect(arabicHtml).toContain(arabicMeetingCopy.reasons.NOT_CONFIRMED);
    expect(arabicHtml).not.toContain('Google');
  });

  test('authorized join fetches a fresh manual link and navigates once in this tab', () => {
    mocks.isSessionLink.mockImplementation((value: string) => value === 'https://rooms.example/session');
    expect(sessionLinkPayload('  https://rooms.example/session  ', 4)).toEqual({
      meet_url: 'https://rooms.example/session',
      expected_version: 4,
    });
    expect(() => sessionLinkPayload('https://rooms.example/other', 4)).toThrow('INVALID_SESSION_LINK');
    const callsBeforeClear = mocks.isSessionLink.mock.calls.length;
    expect(clearSessionLinkPayload(9)).toEqual({ meet_url: '', expected_version: 9 });
    expect(mocks.isSessionLink.mock.calls.length).toBe(callsBeforeClear);
    expect(mocks.isSessionLink).toHaveBeenCalledWith('https://rooms.example/session');
    expect(mocks.isSessionLink).toHaveBeenCalledWith('https://rooms.example/other');

    const clicks: string[] = [];
    let created = 0;
    const anchor = {
      href: '',
      rel: '',
      referrerPolicy: '',
      target: '',
      click() { clicks.push(this.href); },
      remove() { /* The click already started navigation. */ },
    };
    const targetDocument = {
      createElement(tag: string) {
        expect(tag).toBe('a');
        created += 1;
        return anchor;
      },
      body: { appendChild() { /* Attached only long enough to click. */ } },
    };
    openSessionLink('https://rooms.example/session', targetDocument as unknown as Document);
    expect(created).toBe(1);
    expect(clicks).toEqual(['https://rooms.example/session']);
    expect(anchor.rel).toBe('noreferrer');
    expect(anchor.referrerPolicy).toBe('no-referrer');
    expect(anchor.target).toBe('_self');
    expect(() => openSessionLink('https://evil.example/nope', targetDocument as unknown as Document)).toThrow('INVALID_SESSION_LINK');
    expect(created).toBe(1);

    const meetingPanelSource = readFileSync(
      resolve(process.cwd(), 'src/components/teaching/meeting-panel.tsx'),
      'utf8',
    );
    expect(meetingPanelSource).toContain("from '@/modules/teaching/session-link'");
    expect(meetingPanelSource).toContain('isSessionLink');
    expect(meetingPanelSource).toContain('cache: \'no-store\'');
    expect(meetingPanelSource).toContain('/meeting/access?');
    expect(meetingPanelSource).toContain("integration_state !== 'manual'");
    expect(meetingPanelSource).toContain("createElement('a')");
    expect(meetingPanelSource).toContain("referrerPolicy = 'no-referrer'");
    expect(meetingPanelSource).toContain("rel = 'noreferrer'");
    expect(meetingPanelSource).toContain("target = '_self'");
    expect(meetingPanelSource).toContain('meet_url');
    expect(meetingPanelSource).toContain('2048');
    expect(meetingPanelSource).not.toMatch(/<a\b/);
    expect(meetingPanelSource).not.toMatch(/window\.open/);
    expect(meetingPanelSource).not.toMatch(/_blank/);
    expect(meetingPanelSource).not.toMatch(/meet\.google\.com/);
    expect(meetingPanelSource).not.toMatch(/oauth/i);
    expect(meetingPanelSource).not.toContain('meeting/retry');
    expect(meetingPanelSource).not.toContain('meeting/replace');
  });

  test('no staff copy routes users to retired calendar controls', () => {
    const parsed = JSON.parse(readFileSync(resolve(process.cwd(), 'src/locales/ar-staff-messages.json'), 'utf8'));
    expect(parsed).not.toHaveProperty('Meet calendar');
    expect(parsed).not.toHaveProperty('Open meeting calendar');
  });
});
