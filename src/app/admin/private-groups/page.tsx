import { PortalShell } from '@/components/portal-shell';
import { PrivateGroupFollowUp } from '@/components/private-groups/follow-up';
import { staffText } from '@/locales/ar-staff';
import { requireAccount } from '@/server/auth';
import { pageMetadata } from '@/server/page-metadata';
import { getSiteLanguage } from '@/server/site-language';

export const generateMetadata = pageMetadata({ title: 'Private groups | Git Tutor admin', robots: { index: false, follow: false } });
export default async function PrivateGroupsPage() {
  const account = await requireAccount('admin');
  const language = await getSiteLanguage();
  return <PortalShell kind="admin" account={account} title={staffText(language, 'Private groups')} description={staffText(language, 'Friends who study together: who has accepted, who has paid and who needs a follow-up.')} showAccount={false} activePath="/admin/private-groups"><PrivateGroupFollowUp view="admin" /></PortalShell>;
}
