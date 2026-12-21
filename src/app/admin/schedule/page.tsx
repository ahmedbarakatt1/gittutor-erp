import { pageMetadata } from '@/server/page-metadata';
import { requireAccount } from '@/server/auth';
import { PortalShell } from '@/components/portal-shell';
import { AdminSchedule } from '@/components/booking/admin-schedule';
import { StaffWeek } from '@/components/booking/staff-week';
import { bookingStaffCopy as copy } from '@/locales/booking-staff';
import { WorkflowOperationsWorkspace } from '@/components/workflow-import/operational-workspaces';
import { bookingStaffCopy as arabicBookingStaffCopy } from '@/locales/ar-transaction/booking-staff';
import { getSiteLanguage } from '@/server/site-language';

const textByLanguage = {
  en: { copy },
  ar: { copy: arabicBookingStaffCopy },
};


export const generateMetadata = pageMetadata({ title: 'Session operations | Git Tutor', robots: { index: false, follow: false } });
export default async function AdminSchedulePage({ searchParams }: { searchParams: Promise<{ occurrence?: string; week?: string; include?: string }> }) {
  const uiLanguage = await getSiteLanguage();
  const { copy } = textByLanguage[uiLanguage];
  const account = await requireAccount('admin');
  const { occurrence, week, include } = await searchParams;
  const id = typeof occurrence === 'string' && /^[0-9a-f-]{36}$/i.test(occurrence) ? occurrence : undefined;
  return <PortalShell kind="admin" account={account} title={copy.adminTitle} description={copy.adminDescription} activePath="/admin/schedule" showAccount={false}>
    {!id && <StaffWeek key={`${week}:${include}`} week={week} include={include === '1'} language={uiLanguage} />}
    <WorkflowOperationsWorkspace workspace="admin" view="sessions" collapsed={Boolean(id)}><AdminSchedule key={id || 'all'} initialOccurrence={id} /></WorkflowOperationsWorkspace>
  </PortalShell>;
}
