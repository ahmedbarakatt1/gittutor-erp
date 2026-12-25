import { LanguageSwitch } from './site-language';
import { PortalHomeLink, StaffMessage, SiteLanguageName } from './ar-staff-label';
import type { ReactNode } from 'react';
import { SignOutButton } from './auth-form';
import { PortalNavigation, type NavigationGroup } from './portal-navigation';
import { authCopy as copy, identityCopy, type PortalKind } from '@/locales/auth';
import type { Account } from '@/server/auth';
import { accountScope } from '@/modules/identity/account-scope';
import styles from './auth.module.css';
import { catalogCopy } from '@/locales/catalog';
import { bookingCopy } from '@/locales/booking';
import { packageCopy } from '@/locales/packages';
import { bookingStaffCopy } from '@/locales/booking-staff';
import { paymentCopy } from '@/locales/payments';
import { fileCopy } from '@/locales/files';
import { meetingCopy } from '@/locales/meetings';
import { financeCopy } from '@/locales/finance';
import { payrollCopy } from '@/locales/payroll';
import { operationsCopy } from '@/locales/teaching-operations';
import { quizCopy } from '@/locales/quizzes';

function navigationFor(kind: PortalKind, learnerWorkspace: boolean, otherWorkspaces: PortalKind[]): NavigationGroup[] {
  const n = copy.navigation;
  const local = (path: string, label: string) => ({ href: '/' + kind + path, label });
  const account = local('', copy.portal.account);
  const requests = local('/requests', n.requests);
  const privateGroups = local('/private-groups', n.privateGroups);
  const updates = local('/notifications', n.updates);
  const payments = local('/payments', paymentCopy.nav);
  const refunds = local('/refunds', paymentCopy.refundsNav);
  const packages = local('/packages', packageCopy.nav);
  const exports = local('/exports', n.exports);
  const customers = local('/customers', n.customers);
  const inbox = local('/support', n.supportInbox);
  const teaching = local('/teaching', operationsCopy.nav);
  const pay = local('/pay', payrollCopy.nav);
  const groups: NavigationGroup[] = [];
  if (kind === 'admin') {
    groups.push(
      { label: n.workspace, links: [local('', n.dashboard), requests, privateGroups, local('/schedule', bookingStaffCopy.adminNav), customers, inbox] },
      { label: n.sessions, links: [local('/sessions', n.history), teaching, packages, local('/catalog', catalogCopy.admin.nav)] },
      { label: n.money, links: [payments, refunds, local('/finance', financeCopy.nav), pay] },
      { label: n.records, links: [local('/students', n.students), local('/team', n.team), local('/workflow', n.archive), exports] },
      { label: n.manage, links: [local('/access', n.staff), local('/integrations', meetingCopy.integrations), updates, local('/notifications-operations', n.notifications)] }
    );
  } else if (kind === 'learn') {
    if (learnerWorkspace) groups.push({ label: n.sessions, links: [requests, local('/bookings', bookingCopy.nav), local('/grades', quizCopy.studentNav), local('/files', fileCopy.nav), packages] });
    groups.push(
      { label: n.money, links: [payments, refunds] },
      { label: n.service, links: [...(learnerWorkspace ? [account, local('#learners', copy.portal.learnerTitle)] : []),
        updates, local('/support', n.support), ...(learnerWorkspace ? [exports] : []), { href: '/apply-to-teach', label: identityCopy.application.nav }] }
    );
  } else if (kind === 'tutor') {
    groups.push(
      { label: n.sessions, links: [local('/schedule', bookingStaffCopy.tutorNav), local('/quizzes', quizCopy.tutorNav), teaching, pay] },
      { label: n.workspace, links: [account, updates, exports] }
    );
  } else {
    groups.push({ label: n.workspace, links: [account, requests, privateGroups, customers, inbox, payments, updates] });
  }
  if (otherWorkspaces.length) groups.push({ label: n.switchWorkspace, links: otherWorkspaces.map(target => ({ href: '/' + target, label: copy.portal[target].workspace })) });
  return groups;
}

export function PortalShell({ kind, account, children, title, description, activePath, showAccount = true, primaryAction }: { kind: PortalKind; account: Account; children?: ReactNode; title?: string; description?: string; activePath?: string; showAccount?: boolean; primaryAction?: ReactNode }) {
  const text = copy.portal[kind];
  const learnerWorkspace = account.roles.some(role => role === 'student' || role === 'guardian');
  const workspaceName = kind === 'learn' && !learnerWorkspace ? copy.portal.account : text.workspace;
  const authorizedWorkspaces: PortalKind[] = [];
  if (account.roles.some(role => role === 'student' || role === 'guardian')) authorizedWorkspaces.push('learn');
  if (account.roles.includes('tutor')) authorizedWorkspaces.push('tutor');
  if (account.roles.includes('customer_service')) authorizedWorkspaces.push('service');
  if (account.roles.includes('admin')) authorizedWorkspaces.push('admin');
  const groups = navigationFor(kind, learnerWorkspace, authorizedWorkspaces.filter(workspace => workspace !== kind));
  return <div className={`${styles.portal} ${kind === 'learn' ? '' : styles.staff}`}>
    <a className="skip-link" href="#account"><StaffMessage text={copy.skip} /></a>
    <LanguageSwitch />
    <header className={styles.portalHeader}>
      <div className={styles.portalIdentity}>
        <PortalHomeLink className={styles.brand} href={kind === 'learn' && !learnerWorkspace ? '/learn/payments' : '/' + kind} label={workspaceName} />
        <span className={styles.workspaceName}>
          <bdi lang="en">{copy.brand}</bdi>
          <StaffMessage text={workspaceName} />
        </span>
      </div>
      <SignOutButton />
    </header>
    <div className={styles.portalLayout}>
      <PortalNavigation key={activePath || kind} workspace={workspaceName} groups={groups} activePath={activePath || `/${kind}`} searchable={kind === 'admin'} />
      <main id="account" data-account-scope={accountScope(account)} className={styles.portalMain}>
        <header className={styles.portalIntro}>
          <div>
            <h1><StaffMessage text={title || text.title} /></h1>
            <p className={styles.description}><StaffMessage text={description || text.description} /></p>
          </div>
          <svg className={styles.notebook} viewBox="0 0 144 88" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round">
            <g transform="rotate(-6 68 44)">
              <path fill="var(--brand)" d="M15 21H118V75H15z" />
              <path fill="var(--surface)" d="M19 14Q43 9 67 19Q90 9 114 14V69Q89 65 67 74Q43 65 19 69Z" />
              <path d="M67 19v55" />
              <path stroke="var(--border)" d="M29 29q14-2 28 3M29 39q14-2 24 2M29 49q14-2 28 3M29 59q14-2 19 0M77 32q13-5 26-3M77 42q13-5 24-3M77 52l10-3" />
              <path fill="var(--accent)" d="M36 13h10v18l-5-4-5 4z" />
            </g>
            <g transform="translate(91 59) rotate(-51)">
              <path fill="var(--accent)" d="M0 0l13-6h51v12H13z" />
              <path fill="var(--canvas)" d="M0 0l13-6v12z" />
              <path fill="currentColor" d="M0 0l5-2v4z" />
              <path fill="var(--brand)" d="M55-6h7q4 0 4 4v4q0 4-4 4h-7z" />
              <path d="M50-6V6" />
            </g>
          </svg>
        </header>
        {primaryAction}
        {showAccount && <section className={styles.accountGrid} aria-labelledby="account-heading">
          <div className={styles.accountTitle}>
            <h2 id="account-heading"><StaffMessage text={copy.portal.account} /></h2>
            <span className={styles.status}>
              <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><circle cx="12" cy="12" r="9" /><path d="m7.5 12 3 3 6-6" /></svg>
              <StaffMessage text={copy.portal.verified} />
            </span>
          </div>
          <dl>
            <div><dt><StaffMessage text={copy.portal.accountId} /></dt><dd className={styles.accountReference} data-testid="account-id" dir="ltr">{account.account_id}</dd></div>
            <div><dt><StaffMessage text={copy.portal.access} /></dt><dd>{account.roles.map((role, index) => <span key={role}>{index > 0 && ', '}<StaffMessage text={copy.portal.roleLabels[role] || role} /></span>)}</dd></div>
            <div><dt><StaffMessage text={copy.portal.locale} /></dt><dd><SiteLanguageName /></dd></div>
          </dl>
        </section>}
        {kind === 'learn' && learnerWorkspace && showAccount && <section id="learners" className={styles.section} aria-labelledby="learners-heading">
          <h2 id="learners-heading"><StaffMessage text={copy.portal.learnerTitle} /></h2>
          <p><StaffMessage text={copy.portal.learnerDescription} /></p>
          {account.authorized_learner_ids.length ? <ul className={styles.learnerList}>{account.authorized_learner_ids.map((id) => <li key={id}><span><StaffMessage text={copy.portal.learnerReference} /></span><strong data-testid="learner-id" dir="ltr">{id}</strong></li>)}</ul> : <p><StaffMessage text={copy.portal.noLearners} /></p>}
        </section>}
        {children}
      </main>
    </div>
  </div>;
}
