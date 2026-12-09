import { pageMetadata } from '@/server/page-metadata';
import { requireAccount } from '@/server/auth';
import { PortalShell } from '@/components/portal-shell';
import { TutorCalendarPanel } from '@/components/teaching/tutor-calendar-panel';
import { meetingCopy } from '@/locales/meetings';

export const generateMetadata = pageMetadata({
  title: 'Meet calendar | Git Tutor',
  robots: { index: false, follow: false },
});

export default async function TutorCalendarPage({
  searchParams,
}: {
  searchParams: Promise<{ calendar?: string }>;
}) {
  const account = await requireAccount('tutor');
  const { calendar } = await searchParams;
  const outcome = typeof calendar === 'string' ? calendar : undefined;
  return (
    <PortalShell
      kind="tutor"
      account={account}
      title={meetingCopy.tutorCalendarTitle}
      description={meetingCopy.tutorCalendarDescription}
      activePath="/tutor/calendar"
      showAccount={false}
    >
      <TutorCalendarPanel outcome={outcome} />
    </PortalShell>
  );
}
