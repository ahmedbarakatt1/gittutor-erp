import { pageMetadata } from '@/server/page-metadata';
import { PortalShell } from '@/components/portal-shell';
import { requireAccount } from '@/server/auth';
import { StaffAccessWorkspace, TutorApplicationReview } from '@/components/identity-workspaces';
import { TutorUsernameAdmin } from '@/components/tutor-username';

export const generateMetadata = pageMetadata({ title: 'Staff and applications | Git Tutor', robots: { index: false, follow: false } });
export default async function AccessPage() {
  return <PortalShell kind="admin" account={await requireAccount('admin')} title="Staff and applications" description="Manage staff access and review tutor applications." activePath="/admin/access" showAccount={false}>
    <TutorUsernameAdmin />
    <TutorApplicationReview />
    <StaffAccessWorkspace />
  </PortalShell>;
}
