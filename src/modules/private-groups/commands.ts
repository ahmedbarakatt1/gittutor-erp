import { z } from 'zod';
import type { IdentityRpcClient } from '../identity/commands';

const id = z.uuid();
const instant = z.iso.datetime({ offset: true });
const version = z.number().int().positive().max(2147483647);
const key = { p_idempotency_key: z.string().min(1).max(200) };
const friends = z.array(id).min(2).max(4).refine(values => new Set(values).size === values.length);

const inputs = {
  create_private_group: z.object({
    p_request_id: id, p_offer_id: id, p_tutor_id: id, p_start_at: instant, p_end_at: instant,
    p_learner_ids: friends, p_payment_due_at: instant, ...key,
  }).strict(),
  extend_private_group_payment: z.object({ p_occurrence_id: id, p_payment_due_at: instant, p_expected_version: version, ...key }).strict(),
  cancel_private_group: z.object({ p_occurrence_id: id, p_reason: z.string().trim().min(1).max(2000), p_expected_version: version, ...key }).strict(),
};

const result = { command_id: id, resource_id: id, version };
const outputs = {
  create_private_group: z.object({ ...result, occurrence_id: id, enrollment_ids: z.array(id) }).strict(),
  extend_private_group_payment: z.object({ ...result, payment_due_at: instant }).strict(),
  cancel_private_group: z.object({ ...result, state: z.literal('cancelled'), released_enrollment_ids: z.array(id) }).strict(),
};

const safeCodes = new Set([
  'AUTH_REQUIRED', 'SESSION_REVOKED', 'VERIFIED_ACCOUNT_REQUIRED', 'FORBIDDEN', 'NOT_FOUND', 'VALIDATION_ERROR',
  'INVALID_TIME', 'STATE_CONFLICT', 'VERSION_CONFLICT', 'IDEMPOTENCY_CONFLICT', 'CAPACITY_CONFLICT',
  'SCHEDULE_CONFLICT', 'WINDOW_CLOSED', 'CONSENT_REQUIRED', 'POLICY_INCOMPLETE', 'DEPENDENCY_UNAVAILABLE', 'RETRYABLE_CONFLICT',
]);

export type PrivateGroupCommandName = keyof typeof inputs;
export type PrivateGroupRpcClient = IdentityRpcClient;

export class PrivateGroupError extends Error {
  constructor(public readonly code: string) { super(code); }
}

export async function privateGroupRpc(client: PrivateGroupRpcClient, name: string, args: Record<string, unknown>) {
  const response = await client.rpc(name, args);
  if (response.error) {
    const code = ['40001', '40P01', '55P03'].includes(response.error.code ?? '') ? 'RETRYABLE_CONFLICT' : response.error.message;
    throw new PrivateGroupError(safeCodes.has(code) ? code : 'DEPENDENCY_UNAVAILABLE');
  }
  return response;
}

export async function invokePrivateGroupCommand(client: PrivateGroupRpcClient, name: PrivateGroupCommandName, args: unknown) {
  const input = inputs[name].safeParse(args);
  if (!input.success) throw new PrivateGroupError('VALIDATION_ERROR');
  const response = await privateGroupRpc(client, name, input.data);
  const output = outputs[name].safeParse(response.data);
  if (!output.success || (response.status !== 200 && response.status !== 201)) throw new PrivateGroupError('DEPENDENCY_UNAVAILABLE');
  return { data: output.data, status: response.status };
}
