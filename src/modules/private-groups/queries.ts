import { z } from 'zod';
import { enrollmentStateSchema } from '../booking/commands';
import { privateGroupRpc, PrivateGroupError, type PrivateGroupRpcClient } from './commands';

const id = z.uuid();
const instant = z.iso.datetime({ offset: true });
const version = z.number().int().positive().max(2147483647);
const minor = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const size = z.number().int().min(2).max(4);

const seatSchema = z.object({
  enrollment_id: id, version, learner_id: id, display_name: z.string(), state: enrollmentStateSchema,
  accepted: z.boolean(), deposit_paid: z.boolean(), receipt_pending: z.boolean(),
  price_minor: minor, required_minor: minor.nullable(),
}).strict();
const groupSchema = z.object({
  occurrence_id: id, version, request_id: id, subject: z.string(), tutor_name: z.string(),
  start_at: instant, end_at: instant, group_size: size, payment_due_at: instant,
  overdue: z.boolean(), fee_approved: z.boolean(), change_pending: z.boolean(), seats: z.array(seatSchema),
}).strict();
const groupsSchema = z.object({ items: z.array(groupSchema), next_cursor: id.nullable() }).strict();
const optionsSchema = z.object({
  offers: z.array(z.object({
    offer_id: id, subject_id: id, subject: z.string(), group_size: size,
    duration_minutes: z.number().int().positive(), price_minor: minor,
  }).strict()),
  tutors: z.array(z.object({ tutor_id: id, display_name: z.string(), subject_ids: z.array(id) }).strict()),
}).strict();
const learnersSchema = z.object({ items: z.array(z.object({ learner_id: id, display_name: z.string() }).strict()) }).strict();

export type PrivateGroup = z.infer<typeof groupSchema>;
export type PrivateGroupPage = z.infer<typeof groupsSchema>;
export type PrivateGroupOptions = z.infer<typeof optionsSchema>;
export type PrivateGroupLearner = z.infer<typeof learnersSchema>['items'][number];

const pages = z.object({ cursor: id.nullable().optional(), limit: z.number().int().min(1).max(100).optional() }).strict();

async function read<S extends z.ZodType>(client: PrivateGroupRpcClient, name: string, args: Record<string, unknown>, schema: S): Promise<z.output<S>> {
  const parsed = schema.safeParse((await privateGroupRpc(client, name, args)).data);
  if (!parsed.success) throw new PrivateGroupError('DEPENDENCY_UNAVAILABLE');
  return parsed.data;
}

export function listPrivateGroups(client: PrivateGroupRpcClient, options: z.input<typeof pages> = {}) {
  const parsed = pages.safeParse(options);
  if (!parsed.success) throw new PrivateGroupError('VALIDATION_ERROR');
  return read(client, 'list_private_groups', { p_cursor: parsed.data.cursor ?? null, p_limit: parsed.data.limit ?? 25 }, groupsSchema);
}

export function getPrivateGroupOptions(client: PrivateGroupRpcClient) {
  return read(client, 'get_private_group_options', {}, optionsSchema);
}

export function findPrivateGroupLearners(client: PrivateGroupRpcClient, email: unknown) {
  const parsed = z.string().trim().max(320).pipe(z.email()).safeParse(email);
  if (!parsed.success) throw new PrivateGroupError('VALIDATION_ERROR');
  return read(client, 'find_private_group_learners', { p_email: parsed.data }, learnersSchema);
}
