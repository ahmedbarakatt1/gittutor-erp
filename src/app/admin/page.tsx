import { StaffMessage } from '@/components/ar-staff-label';
import { pageMetadata } from '@/server/page-metadata';
import { RequestEntry } from '@/components/requests/entry';
import { PortalShell } from '@/components/portal-shell';
import { requireAccount } from '@/server/auth';
import { loadStaffOverview } from '@/components/workflow-import/staff-overview';
import Link from 'next/link';
import styles from '@/components/workflow-import/operational-workspaces.module.css';
import { StaffAccessWorkspace, TutorApplicationReview } from '@/components/identity-workspaces';

export const generateMetadata = pageMetadata({ title: 'Administration | Git Tutor', robots: { index: false, follow: false } });
const dailyOperations = [
  ['/admin/schedule', 'Weekly schedule'],
  ['/admin/customers', 'Your students'],
  ['/admin/payments', 'Review payments'],
  ['/admin/finance', 'Financial overview'],
  ['/admin/finance#marketing-budget', 'Marketing budget'],
  ['/admin/packages', 'Manage packages'],
  ['/admin/access', 'Staff and applications'],
] as const;

export default async function AdminPage() {
  const account = await requireAccount('admin');
  const { overview, financialDashboard } = await loadStaffOverview('admin');
  if (!overview) return <PortalShell kind="admin" account={account} primaryAction={<RequestEntry staff="admin" />}><TutorApplicationReview /><StaffAccessWorkspace /></PortalShell>;
  return <PortalShell kind="admin" account={account} title="Your business overview" description="Session, package and headcount figures from the workbook." showAccount={false} activePath="/admin">
    {overview}
    {financialDashboard}
    <nav className={styles.dailyOperations} aria-labelledby="daily-operations-title">
      <h2 id="daily-operations-title"><StaffMessage text="Daily operations" /></h2>
      <ul>{dailyOperations.map(([href, label]) => <li key={href}><Link href={href}><StaffMessage text={label} /></Link></li>)}</ul>
    </nav>
  </PortalShell>;
}
