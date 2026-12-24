import { PortalShell } from '@/components/portal-shell';
import { PrivateGroupFollowUp } from '@/components/private-groups/follow-up';
import { staffText } from '@/locales/ar-staff';
import { requireAccount } from '@/server/auth';
import { pageMetadata } from '@/server/page-metadata';
import { getSiteLanguage } from '@/server/site-language';

export const generateMetadata = pageMetadata({ title: 'Private groups | Git Tutor service', robots: { index: false, follow: false } });
export default async function PrivateGroupsPage() {
  const account = await requireAccount('customer_service');
  const language = await getSiteLanguage();
  return <PortalShell kind="service" account={account} title={staffText(language, 'Private groups')} description={staffText(language, 'Friends who study together: who has accepted, who has paid and who needs a follow-up.')} showAccount={false} activePath="/service/private-groups"><PrivateGroupFollowUp view="service" /></PortalShell>;
}
