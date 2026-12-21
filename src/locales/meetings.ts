export const meetingCopy = {
  title: 'Session meeting', starts: 'Starts in', scheduledNow: 'The scheduled session has started.', ended: 'The scheduled session has ended.', refresh: 'Refresh meeting status', refreshShort: 'Refresh', loading: 'Checking the session meeting…', failed: 'Session meeting details are unavailable. Refresh to check again.',
  join: 'Join session', joining: 'Checking access…', saveLink: 'Save session link', linkLabel: 'Session link', linkHint: 'Paste an https link for this session. You and the learner open it from Join session.', linkSaved: 'Session link saved.', clearLink: 'Remove link', linkCleared: 'Session link removed.',
  status: { not_requested: 'No session link yet', ready: 'Ready to join', revoked: 'Access revoked' } as Record<string, string>,
  reasons: { NOT_CONFIRMED: 'You can join after this booking is confirmed.', INSTRUCTOR_LINK_REQUIRED: 'The instructor has not saved the session link yet.', ACCESS_REVOKED: 'Access to this session has been revoked.', SESSION_ENDED: 'This session is no longer open for joining.' } as Record<string, string>,
  integrations: 'Integrations', integrationDescription: 'Manage file access, scanning and contact channels.',
  countdown: (days: number, hours: number, minutes: number) => `${days ? `${days}d ` : ''}${hours}h ${minutes}m`,
};
