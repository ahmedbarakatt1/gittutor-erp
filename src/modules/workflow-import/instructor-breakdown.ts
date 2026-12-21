import type { WorkflowOperationsSection, WorkflowOperationsRecord } from './operational-model';

const field = (r: WorkflowOperationsRecord, key: string, type: 'text' | 'money' = 'text') =>
  r.fields.find(f => f.key === key && f.type === type)?.value;
const nameKey = (v: unknown) => typeof v === 'string' ? v.trim().toLowerCase() : '';
function amount(r: WorkflowOperationsRecord,k: string) {
  const v = field(r, k, 'money');
  return typeof v === 'number' && Number.isSafeInteger(v) ? BigInt(v) : null;
}

/** Aggregate reported values, never ledger entries. Only unambiguous directory labels match. */
export function instructorBreakdown(sections: WorkflowOperationsSection[]) {
  const tutors = sections.find(s => s.key === 'team')?.records.filter(r => r.source_table === 'tutors') ?? [];
  const rows = tutors.map(t => ({name:t.title,rate:amount(t,'tutor_rate_minor')?.toString() ?? null,done:0,earned:0n,paid:0n,owed:0n,prepaid:0n}));
  const byName = new Map<string,number | null>();
  rows.forEach((r, i) => {
    const key = nameKey(r.name);
    if (key) byName.set(key, byName.has(key) ? null : i);
  });
  let unmatched = 0;
  for (const s of sections.find(s => s.key === 'sessions')?.records ?? []) {
    if (s.source_table !== 'sessions') continue;
    const i = byName.get(nameKey(field(s,'tutor')));
    if (i == null) { unmatched++; continue; }
    const row = rows[i];
    if (nameKey(s.reported_status) === 'completed' && nameKey(field(s,'billing'))) row.done++;
    row.earned += amount(s,'tutor_fee_due_minor') ?? 0n;
    row.paid += amount(s,'tutor_fee_paid_minor') ?? 0n;
    const balance = amount(s,'tutor_fee_balance_minor') ?? 0n;
    if (balance > 0n) row.owed += balance;
    if (balance < 0n) row.prepaid -= balance;
  }
  return {unmatched,rows:rows.map(r => ({...r,earned:String(r.earned),paid:String(r.paid),owed:String(r.owed),prepaid:String(r.prepaid)}))};
}
