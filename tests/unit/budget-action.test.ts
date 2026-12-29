import { beforeEach, expect, test, vi } from 'vitest';
import { saveMarketingLimit } from '@/app/admin/finance/budget-action';

const { authorize, rpc, refresh } = vi.hoisted(() => ({ authorize: vi.fn(), rpc: vi.fn(), refresh: vi.fn() }));
vi.mock('@/server/auth', () => ({ requireAccount: authorize }));
vi.mock('@/server/supabase', () => ({ serverSupabase: async () => ({ rpc }) }));
vi.mock('next/cache', () => ({ revalidatePath: refresh }));
vi.mock('next/navigation', () => ({ redirect: (url: string) => { throw new Error(url); } }));

const key = '55aed24e-4792-43e0-99f9-f0a34def2345';
function edit(limit = '120.50') {
  const form = new FormData();
  for (const [name, value] of Object.entries({ category: 'Ads', version: '3', key, limit })) form.set(name, value);
  return form;
}
const submit = (form: FormData, outcome: string) =>
  expect(saveMarketingLimit(form)).rejects.toThrow(`/admin/finance?budget=${outcome}#marketing-budget`);

beforeEach(() => {
  vi.clearAllMocks();
  rpc.mockResolvedValue({ data: 4, error: null });
});

test.each([
  ['version', '2147483648'], ['version', '-1'], ['version', '1.5'], ['category', 'Other'], ['key', 'invalid'],
  ['limit', '-1'], ['limit', '1e3'], ['limit', '1.005'], ['limit', '90071992547409.92'], ['limit', ' '.repeat(33)],
])('does not send an invalid %s (%j) to the planning RPC', async (name, value) => {
  const form = edit();
  form.set(name, value);
  await submit(form, 'invalid');
  expect(rpc).not.toHaveBeenCalled();
});

test.each(['version', 'category', 'limit', 'key'])('requires one unambiguous %s', async name => {
  const form = edit();
  form.append(name, '');
  await submit(form, 'invalid');
  form.delete(name);
  await submit(form, 'invalid');
  expect(rpc).not.toHaveBeenCalled();
});

test.each([
  [' ', null], ['0.00', 0], ['٠٫٠١', 1], ['120.50', 12050], ['90071992547409.91', Number.MAX_SAFE_INTEGER],
] as const)('submits %j as exact minor units or an explicit clear, never a posting', async (input, minor) => {
  await submit(edit(input), 'saved');
  expect(authorize).toHaveBeenCalledWith('admin');
  expect(rpc).toHaveBeenCalledExactlyOnceWith('set_marketing_limit', {
    p_category: 'Ads', p_version: 3, p_key: key, p_limit_minor: minor,
  });
  expect(refresh).toHaveBeenCalledExactlyOnceWith('/admin/finance');
});

test('reports a stale revision without retrying against a later version', async () => {
  rpc.mockResolvedValueOnce({ error: { message: 'VERSION_CONFLICT' }, data: null });
  await submit(edit(), 'conflict');
  expect(rpc).toHaveBeenCalledTimes(1);
  expect(refresh).not.toHaveBeenCalled();
});

test.each([null, 3, 5])('does not announce a save when the next revision was not acknowledged (%j)', async data => {
  rpc.mockResolvedValueOnce({ data, error: null });
  await submit(edit(), 'failed');
  expect(refresh).not.toHaveBeenCalled();
});

test('accepts a new category at version zero and refuses a changed replay', async () => {
  const form = edit();
  form.set('version', '0');
  rpc.mockResolvedValueOnce({ data: 1, error: null });
  await submit(form, 'saved');
  form.set('limit', '0');
  rpc.mockResolvedValueOnce({ data: null, error: { message: 'IDEMPOTENCY_CONFLICT' } });
  await submit(form, 'conflict');
  expect(refresh).toHaveBeenCalledTimes(1);
});
