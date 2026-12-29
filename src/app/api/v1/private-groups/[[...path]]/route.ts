import { randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { invokePrivateGroupCommand, type PrivateGroupCommandName } from '@/modules/private-groups/commands';
import { findPrivateGroupLearners, getPrivateGroupOptions, listPrivateGroups } from '@/modules/private-groups/queries';
import { allowedOrigin, DomainError, readJson, safeError } from '@/server/http';
import { requestSupabase } from '@/server/supabase';

export const runtime = 'nodejs';
const headers = { 'Cache-Control': 'private, no-store' };
const actions = new Map<string, PrivateGroupCommandName>([
  ['payment-due', 'extend_private_group_payment'],
  ['cancel', 'cancel_private_group'],
]);

async function handle(request: NextRequest, context: { params: Promise<{ path?: string[] }> }) {
  let scoped: ReturnType<typeof requestSupabase> | undefined;
  const requestId = randomUUID();
  try {
    scoped = requestSupabase(request);
    const { client, config } = scoped;
    const { data: claims, error } = await client.auth.getClaims();
    if (error || !claims?.claims.sub) throw new DomainError('AUTH_REQUIRED');
    const path = (await context.params).path ?? [];
    const params = request.nextUrl.searchParams;
    let data: unknown;
    let status = 200;
    if (request.method === 'GET') {
      if (!path.length) {
        if ([...params.keys()].some(name => !['cursor', 'limit'].includes(name) || params.getAll(name).length !== 1)) throw new DomainError('VALIDATION_ERROR');
        data = await listPrivateGroups(client, { cursor: params.get('cursor'), limit: params.has('limit') ? Number(params.get('limit')) : undefined });
      } else if (path.length === 1 && path[0] === 'options' && !params.size) {
        data = await getPrivateGroupOptions(client);
      } else {
        throw new DomainError('NOT_FOUND');
      }
    } else {
      if (!allowedOrigin(request.headers.get('origin'), config.app_base_url, config.isolated)) throw new DomainError('FORBIDDEN');
      if (params.size) throw new DomainError('VALIDATION_ERROR');
      const body = await readJson(request);
      if (!body || typeof body !== 'object' || Array.isArray(body) || 'occurrence_id' in body || 'idempotency_key' in body) throw new DomainError('VALIDATION_ERROR');
      if (path.length === 1 && path[0] === 'find-learners') {
        // A read sent as POST, so that an address never enters a URL or an access log.
        const input = z.object({ email: z.string() }).strict().safeParse(body);
        if (!input.success) throw new DomainError('VALIDATION_ERROR');
        data = await findPrivateGroupLearners(client, input.data.email);
      } else {
        const action = !path.length ? 'create_private_group' : path.length === 2 ? actions.get(path[1]) : undefined;
        if (!action) throw new DomainError('NOT_FOUND');
        const key = request.headers.get('Idempotency-Key');
        if (!key) throw new DomainError('VALIDATION_ERROR');
        const args = Object.fromEntries(Object.entries(body).map(([name, value]) => [`p_${name}`, value]));
        args.p_idempotency_key = key;
        if (path.length) {
          if (!z.uuid().safeParse(path[0]).success) throw new DomainError('NOT_FOUND');
          args.p_occurrence_id = path[0];
        }
        ({ data, status } = await invokePrivateGroupCommand(client, action, args));
      }
    }
    return scoped.finish(NextResponse.json({ data, request_id: requestId }, { status, headers }));
  } catch (error) {
    const { status, ...safe } = safeError(error);
    const response = NextResponse.json({ ...safe, request_id: requestId }, { status, headers });
    return scoped ? scoped.finish(response) : response;
  }
}

export const GET = handle;
export const POST = handle;
