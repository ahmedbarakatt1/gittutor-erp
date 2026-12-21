import 'server-only';
import { StaffMessage } from '@/components/ar-staff-label';
import Link from 'next/link';
import type { ReactNode } from 'react';
import type { WorkflowOperationsData, WorkbookWorkspace } from '@/modules/workflow-import/operational-model';
import { listRequestQueue } from '@/modules/requests/queries';
import { getWorkflowOperations } from '@/modules/workflow-import/operational-queries';
import { serverSupabase } from '@/server/supabase';
import { OperationalWorkspace } from './operational-workspaces';
import { ReportedDashboard } from './reported-dashboard';
import { instructorBreakdown } from '@/modules/workflow-import/instructor-breakdown';
import styles from './operational-workspaces.module.css';

export async function loadStaffOverview(portal: 'admin' | 'service') {
  const client = await serverSupabase();
  const [operations, queue] = await Promise.all([
    getWorkflowOperations(client, portal),
    listRequestQueue(client, { limit: 1 }).catch(() => null),
  ]);
  const firstRequest = queue?.items[0];
  const hint = firstRequest ? <><StaffMessage text="First in queue" /> · {firstRequest.topic}</>
    : <StaffMessage text={queue ? 'No requests in the queue' : 'Queue preview unavailable'} />;
  const queueAction = <Link className={styles.queueAction} href={`/${portal}/requests`}>
    <span><StaffMessage text="Open request queue" /></span><small>{hint}</small>
  </Link>;
  const finance = portal === 'admin' && operations.enabled && operations.role === 'owner'
    ? operations.sections.find(section => section.key === 'finance') : undefined;
  const lines = finance?.records.flatMap(row => {
    if (row.source_table !== 'balances' || row.subtitle !== `Dashboard · B${row.source_row}`) return [];
    const field = row.fields.find(f => row.source_row >= 30 ? f.key === 'count' && f.type === 'number' : f.key === 'amount_minor' && f.type === 'money');
    return [{ row: row.source_row, label: row.title, value: typeof field?.value === 'number' && Number.isSafeInteger(field.value) ? field.value : null }];
  }).sort((a, b) => a.row - b.row);
  const tutors = finance && operations.enabled ? instructorBreakdown(operations.sections) : null;
  return { queueAction, overview: renderDashboardOverview(portal, operations, queueAction), financialDashboard: lines?.length || tutors?.rows.length ? <ReportedDashboard lines={lines ?? []} tutors={tutors} /> : null };
}

export function renderDashboardOverview(workspace: WorkbookWorkspace, operations: WorkflowOperationsData, action: ReactNode) {
  if (!operations.enabled) return null;
  const section = operations.sections.find(item => item.key === 'overview');
  const initialData = {
    enabled: operations.enabled, role: operations.role, sections: section ? [section] : [],
    mapping_options: section?.records.some(row => row.review.can_review) ? operations.mapping_options : { learners: [], tutors: [] },
  } satisfies typeof operations;
  return <OperationalWorkspace workspace={workspace} view="overview" initialData={initialData} overviewAction={action} />;
}
