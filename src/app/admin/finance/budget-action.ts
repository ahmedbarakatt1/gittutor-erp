'use server';

import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { requireAccount } from '@/server/auth';
import { serverSupabase } from '@/server/supabase';
import { parseMarketingLimitForm } from '@/modules/workflow-import/marketing-budget';

export async function saveMarketingLimit(form: FormData) {
  await requireAccount('admin');
  const input = parseMarketingLimitForm(form);
  if (!input) redirect('/admin/finance?budget=invalid#marketing-budget');
  const client = await serverSupabase();
  const { data, error } = await client.rpc('set_marketing_limit', input);
  const conflict = error?.message === 'VERSION_CONFLICT' || error?.message === 'IDEMPOTENCY_CONFLICT';
  const saved = !error && data === input.p_version + 1;
  const outcome = saved ? 'saved' : conflict ? 'conflict' : 'failed';
  if (saved) revalidatePath('/admin/finance');
  redirect(`/admin/finance?budget=${outcome}#marketing-budget`);
}