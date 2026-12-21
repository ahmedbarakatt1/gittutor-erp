import 'server-only';
import { tutorBalanceKey, tutorFields } from '@/modules/workflow-import/operational-model';
import { WorkspaceView, type WorkspaceProps } from './workspace-view';

/** Send only the column definitions needed by this portal. */
export function WorkflowOperationsWorkspace(props: WorkspaceProps) {
  const showPay = props.view === 'tutor_pay' && (props.workspace === 'tutor' || props.workspace === 'admin');
  return <WorkspaceView {...props} tutorKeys={props.workspace === 'tutor' ? tutorFields : []}
    balanceKey={showPay ? tutorBalanceKey : undefined} />;
}

export const OperationalWorkspace = WorkflowOperationsWorkspace;
