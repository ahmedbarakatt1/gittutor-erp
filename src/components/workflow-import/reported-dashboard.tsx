'use client';

import Link from 'next/link';
import { useSiteLanguage } from '../site-language';
import { formatFinanceAmount } from '@/modules/shared/format';
import type { instructorBreakdown } from '@/modules/workflow-import/instructor-breakdown';
import styles from './operational-workspaces.module.css';

export type DashboardLine = { row: number; label: string; value: number | null };
const groups = [
  [5, 10, 'Bank account', 'الحساب البنكي', '/admin/payments'],
  [13, 16, 'After fees and obligations', 'الرصيد بعد المستحقات', '/admin/pay'],
  [18, 22, 'Revenue and profit', 'الإيرادات والأرباح', '/admin/finance'],
  [25, 27, 'Student receivables', 'المبالغ المستحقة على الطلاب', '/admin/payments'],
  [30, 35, 'Follow-up actions', 'إجراءات المتابعة', '/admin/packages'],
] as const;

export function ReportedDashboard({ lines, tutors }: { lines: DashboardLine[]; tutors: ReturnType<typeof instructorBreakdown> | null }) {
  const ar = useSiteLanguage() === 'ar';
  const locale = ar ? 'ar-EG' : 'en-GB';

  return <section className={styles.dailyOperations} aria-labelledby="reported-figures-title">
    <h2 id="reported-figures-title">{ar ? 'لوحة أرقام ملف التشغيل' : 'Workbook financial dashboard'}</h2>
    <p>{ar ? 'الأرقام من آخر ملف مستورد، وليست قيودًا مالية مؤكدة.' : 'Figures from the imported workbook, not verified ledger entries.'}</p>
    {groups.map(([from, to, en, arabic, href]) => {
      const group = lines.filter(line => line.row >= from && line.row <= to);
      if (!group.length) return null;
      return <details key={from} className={styles.balanceFigures}><summary>{ar ? arabic : en}</summary>
        <dl className={styles.metrics}>{group.map(line => <div key={line.row}><dt>{line.label}</dt><dd>{line.value === null ? (ar ? 'غير مسجّل' : 'Not recorded') : from === 30 ? line.value.toLocaleString(locale) : formatFinanceAmount(line.value, locale)}</dd></div>)}</dl>
        <Link href={href}>{ar ? 'فتح مساحة العمل' : 'Open workspace'}</Link>
      </details>;
    })}
    {Boolean(tutors?.rows.length) && tutors && <details className={styles.balanceFigures}><summary>{ar ? 'مستحقات المدرسين حسب الملف' : 'Reported instructor fees'}</summary>
      {tutors.rows.map((r,i) => <div key={i}><h3>{r.name}</h3><dl className={styles.metrics}>
        {([[ar?'السعر':'Rate',r.rate],[ar?'المستحق':'Earned',r.earned],[ar?'المدفوع':'Paid',r.paid],[ar?'المتبقي':'Owed',r.owed],[ar?'المدفوع مقدمًا':'Prepaid',r.prepaid]] as const).map(([label,n])=><div key={label}><dt>{label}</dt><dd>{n===null?'—':formatFinanceAmount(n,locale)}</dd></div>)}
        <div><dt>{ar?'الحصص المكتملة بنظام فوترة':'Completed with billing'}</dt><dd>{r.done.toLocaleString(locale)}</dd></div>
      </dl></div>)}
      {tutors.unmatched>0 && <p>{ar?'حصص لم تتطابق مع مدرس واحد':'Sessions excluded without a unique instructor match'}: {tutors.unmatched}</p>}
    </details>}
  </section>;
}
