import { randomUUID } from 'node:crypto';
import { NextRequest, type NextResponse } from 'next/server';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { invokePrivateGroupCommand } from '../../src/modules/private-groups/commands';
import { listPrivateGroups } from '../../src/modules/private-groups/queries';
import { GET, POST } from '../../src/app/api/v1/private-groups/[[...path]]/route';

const port = vi.hoisted(() => ({ rpc: vi.fn(), claims: vi.fn() }));
vi.mock('server-only', () => ({}));
vi.mock('@/server/supabase', () => ({ requestSupabase: () => ({
  client: { rpc: port.rpc, auth: { getClaims: port.claims } },
  config: { app_base_url: 'https://school.example.test', isolated: false },
  finish: (response: NextResponse) => response,
}) }));

const app = 'https://school.example.test';
const createArgs = () => ({
  p_request_id: randomUUID(), p_offer_id: randomUUID(), p_tutor_id: randomUUID(),
  p_start_at: '2027-02-01T10:00:00.000Z', p_end_at: '2027-02-01T11:00:00.000Z',
  p_learner_ids: [randomUUID(), randomUUID(), randomUUID()], p_payment_due_at: '2027-01-30T10:00:00.000Z',
  p_idempotency_key: randomUUID(),
});
const seat = {
  enrollment_id: randomUUID(), version: 1, learner_id: randomUUID(), display_name: 'Synthetic friend', state: 'held',
  accepted: true, deposit_paid: false, receipt_pending: false, price_minor: 55000, required_minor: 27500,
};
const group = {
  occurrence_id: randomUUID(), version: 1, request_id: randomUUID(), subject: 'Calculus', tutor_name: 'Synthetic tutor',
  start_at: '2027-02-01T10:00:00+00:00', end_at: '2027-02-01T11:00:00+00:00', group_size: 3,
  payment_due_at: '2027-01-30T10:00:00+00:00', overdue: false, fee_approved: false, change_pending: false, seats: [seat],
};

beforeEach(() => {
  vi.resetAllMocks();
  port.claims.mockResolvedValue({ data: { claims: { sub: randomUUID() } }, error: null });
});

describe('private group contracts', () => {
  test.each([
    ['one friend', { p_learner_ids: [randomUUID()] }],
    ['five friends', { p_learner_ids: Array.from({ length: 5 }, () => randomUUID()) }],
    ['the same friend twice', { p_learner_ids: Array(2).fill(randomUUID()) }],
    ['a tutor fee', { p_fee_minor: 62500 }],
  ])('refuses %s before calling the database', async (_label, change) => {
    await expect(invokePrivateGroupCommand({ rpc: port.rpc }, 'create_private_group', { ...createArgs(), ...change }))
      .rejects.toThrow('VALIDATION_ERROR');
    expect(port.rpc).not.toHaveBeenCalled();
  });

  test('passes only known database codes to the browser', async () => {
    port.rpc.mockResolvedValue({ data: null, error: { code: 'P0001', message: 'CAPACITY_CONFLICT' } });
    await expect(invokePrivateGroupCommand({ rpc: port.rpc }, 'create_private_group', createArgs())).rejects.toThrow('CAPACITY_CONFLICT');
    port.rpc.mockResolvedValue({ data: null, error: { code: 'XX000', message: 'relation private detail' } });
    await expect(invokePrivateGroupCommand({ rpc: port.rpc }, 'create_private_group', createArgs())).rejects.toThrow('DEPENDENCY_UNAVAILABLE');
  });

  test('refuses a list that carries tutor money', async () => {
    port.rpc.mockResolvedValue({ data: { items: [group], next_cursor: null }, error: null });
    await expect(listPrivateGroups({ rpc: port.rpc })).resolves.toMatchObject({ items: [{ group_size: 3 }] });
    port.rpc.mockResolvedValue({ data: { items: [{ ...group, fee_minor: 62500 }], next_cursor: null }, error: null });
    await expect(listPrivateGroups({ rpc: port.rpc })).rejects.toThrow('DEPENDENCY_UNAVAILABLE');
  });

  test('looks a friend up by email in the request body, from this site only', async () => {
    port.rpc.mockResolvedValue({ data: { items: [{ learner_id: randomUUID(), display_name: 'Synthetic friend' }] }, error: null, status: 200 });
    const lookup = (origin: string) => POST(new NextRequest(app + '/api/v1/private-groups/find-learners', {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'friend@example.test' }),
    }), { params: Promise.resolve({ path: ['find-learners'] }) });
    expect((await lookup('https://elsewhere.example.test')).status).toBe(403);
    expect(port.rpc).not.toHaveBeenCalled();
    expect((await lookup(app)).status).toBe(200);
    expect(port.rpc).toHaveBeenCalledWith('find_private_group_learners', { p_email: 'friend@example.test' });
    const inAddress = await GET(new NextRequest(app + '/api/v1/private-groups/find-learners?email=friend@example.test'), { params: Promise.resolve({ path: ['find-learners'] }) });
    expect(inAddress.status).toBe(404);
  });

  test('a write needs an operation key and names its group in the path', async () => {
    const occurrenceId = randomUUID(), key = randomUUID();
    port.rpc.mockResolvedValue({ data: { command_id: randomUUID(), resource_id: occurrenceId, version: 2, payment_due_at: '2027-01-31T10:00:00+00:00' }, error: null, status: 200 });
    const extend = (headers: Record<string, string>) => POST(new NextRequest(`${app}/api/v1/private-groups/${occurrenceId}/payment-due`, {
      method: 'POST', headers: { Origin: app, 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ payment_due_at: '2027-01-31T10:00:00.000Z', expected_version: 1 }),
    }), { params: Promise.resolve({ path: [occurrenceId, 'payment-due'] }) });
    expect((await extend({})).status).toBe(400);
    expect((await extend({ 'Idempotency-Key': key })).status).toBe(200);
    expect(port.rpc).toHaveBeenCalledWith('extend_private_group_payment', {
      p_occurrence_id: occurrenceId, p_payment_due_at: '2027-01-31T10:00:00.000Z', p_expected_version: 1, p_idempotency_key: key,
    });
  });
});
