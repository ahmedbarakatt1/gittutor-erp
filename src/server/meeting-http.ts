import { getMeetingAccess, getOccurrenceMeeting, type meetingCommands } from '@/modules/teaching/meetings';
import type { IdentityRpcClient } from '@/modules/identity/commands';

type MeetingRoute = { family: 'meetings'; pattern: RegExp; rpc: keyof typeof meetingCommands; pathArgument?: string; fields: string[] };
export const meetingCommandRoutes: MeetingRoute[] = [
  { family: 'meetings', pattern: /^occurrences\/([^/]+)\/meeting\/link$/, rpc: 'set_instructor_meet_link', pathArgument: 'occurrence_id', fields: ['meet_url', 'expected_version'] },
];
export function findMeetingReadRoute(path: string): { fields: string[]; run: (client: IdentityRpcClient, options: Record<string, unknown>) => Promise<unknown> } | undefined {
  const access = /^occurrences\/([^/]+)\/meeting\/access$/.exec(path);
  if (access) return { fields: ['view', 'learner_id'], run: (client, options) => getMeetingAccess(client, access[1], options) };
  const meeting = /^occurrences\/([^/]+)\/meeting$/.exec(path);
  if (meeting) return { fields: ['view', 'learner_id'], run: (client, options) => getOccurrenceMeeting(client, meeting[1], options) };
}
