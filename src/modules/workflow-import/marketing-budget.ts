import { z } from 'zod';
import { parseScaledIntegerInput } from '../shared/format';
import type { WorkflowOperationsRecord } from './operational-model';

export const budgetCategories = ['Ads', 'Graphic Designer', 'Collab', 'UGC'] as const;
export const categorySchema = z.enum(budgetCategories);
const maxRevision = 2_147_483_647;
export const marketingLimitsSchema = z.partialRecord(categorySchema, z.object({
  version: z.number().int().positive().max(maxRevision), limit_minor: z.number().int().nonnegative().nullable(),
}).strict());

export function parseMarketingLimitForm(form: FormData) {
  const single = (name: string) => {
    const values = form.getAll(name);
    return values.length === 1 ? values[0] : undefined;
  };
  const category = categorySchema.safeParse(single('category'));
  const key = z.uuid().safeParse(single('key'));
  const version = single('version');
  const raw = single('limit');
  if (!category.success || !key.success || typeof raw !== 'string' || raw.length > 32) return null;
  // The next revision must also fit the database integer column.
  if (typeof version !== 'string' || !/^\d{1,10}$/.test(version) || Number(version) >= maxRevision) return null;
  const limit = raw.trim();
  try {
    return {
      p_category: category.data, p_key: key.data, p_version: Number(version),
      p_limit_minor: limit === '' ? null : parseScaledIntegerInput(limit, 2),
    };
  } catch {
    return null;
  }
}

export function reportedMarketingSpend(records: WorkflowOperationsRecord[]) {
  const totals = budgetCategories.map(category => ({category, paid: 0n, pending: 0n}));
  let excluded = 0;
  for (const record of records) {
    if (record.source_table !== 'marketing') continue;
    const category = record.title.trim().toLowerCase();
    const bucket = totals.find(t => t.category.toLowerCase() === category);
    const status = record.reported_status?.trim().toLowerCase();
    const amount = record.fields.find(f => f.key === 'amount_minor' && f.type === 'money')?.value;
    if (!bucket || (status !== 'paid' && status !== 'pending') || typeof amount !== 'number' || !Number.isSafeInteger(amount)) { excluded++; continue; }
    bucket[status] += BigInt(amount);
  }
  return {totals, excluded};
}
