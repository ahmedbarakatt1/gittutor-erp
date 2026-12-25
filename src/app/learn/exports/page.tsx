import{requireAccount}from'@/server/auth';import{PortalShell}from'@/components/portal-shell';
import { ExportForm } from '@/components/crm/export-form';
import { exportSchemas } from '@/modules/crm/exports';
export default async function Page(){const account=await requireAccount('student', '/learn/exports');return <PortalShell kind="learn" account={account} title="My data exports" description="Download records for yourself or your currently authorized learners." activePath="/learn/exports" showAccount={false}><ExportForm exportSchemas={{own_account:exportSchemas.own_account}} kinds={['own_account']} learnerIds={account.authorized_learner_ids}/></PortalShell>;}
