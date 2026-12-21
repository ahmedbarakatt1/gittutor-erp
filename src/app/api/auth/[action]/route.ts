import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { requestSupabase } from "@/server/supabase";
import { accountSchema } from "@/server/auth";
import { allowedOrigin, DomainError, landingForRoles, loginInput, readJson, safeError, signupInput } from "@/server/http";
import { z } from "zod";
import { priorSessionToken, retireReplacedSession } from "@/server/session-replacement";
import { reservePasswordLogin } from "@/server/password-login-limit";
import { lookupTutor, manageTutorUsername, requestTutorInvitation } from '@/server/tutor-username';
import { setTimeout as delay } from 'node:timers/promises';

export async function POST(request: NextRequest, { params }: { params: Promise<{ action: string }> }) {
  const requestId = randomUUID();
  let context: ReturnType<typeof requestSupabase> | undefined;
  let replacingSession = false;
  let usernameStart: number | undefined;
  try {
    const { action } = await params;
    if (!["login", "signup", "logout", "logout-all", "password", "recover", "tutor-username", "activate-tutor"].includes(action)) throw new DomainError("NOT_FOUND");
    context = requestSupabase(request);
    if (!allowedOrigin(request.headers.get("origin"), context.config.app_base_url, context.config.isolated)) throw new DomainError("FORBIDDEN");
    // Only the deployment platform's overwritten forwarding header is trustworthy.
    const source = (process.env.VERCEL === '1' && request.headers.get('x-vercel-forwarded-for')?.split(',')[0]?.trim()) || 'default';
    if (action === 'activate-tutor') {
      await requestTutorInvitation(await readJson(request), context.config.supabase_secret_key, source);
      return context.finish(NextResponse.json({ data: { request_received: true }, request_id: requestId }, { status: 202 }));
    }
    if (action === "recover") {
      const input = signupInput.pick({ email: true }).safeParse(await readJson(request));
      if (!input.success) throw new DomainError("VALIDATION_ERROR");
      const { error } = await context.client.auth.resetPasswordForEmail(input.data.email.trim().toLowerCase(), {
        redirectTo: new URL("/auth/callback", context.config.app_base_url).href,
      });
      // The public response is independent of account existence and per-recipient throttling.
      if (error) console.warn("auth_recovery_request_unconfirmed", { request_id: requestId });
      return context.finish(NextResponse.json({ data: { request_received: true }, request_id: requestId },
        { status: 202, headers: { "Cache-Control": "private, no-store" } }));
    }
    const verified = await context.client.auth.getClaims();
    if (action === 'tutor-username') {
      if (verified.error || !verified.data?.claims.sub) throw new DomainError('AUTH_REQUIRED');
      const data = await manageTutorUsername(context, await readJson(request));
      return context.finish(NextResponse.json({ data, request_id: requestId }));
    }
    if (action === "password") {
      if (verified.error || !verified.data?.claims.sub) throw new DomainError("AUTH_REQUIRED");
      const account = await context.client.rpc("get_my_account");
      if (account.error) throw account.error;
      if (!account.data?.verified) throw new DomainError("VERIFIED_ACCOUNT_REQUIRED");
      const parsed = z.object({ password: z.string().min(12).max(256) }).strict().safeParse(await readJson(request));
      if (!parsed.success) throw new DomainError("VALIDATION_ERROR");
      const { error } = await context.client.auth.updateUser({ password: parsed.data.password });
      if (error?.code === "signup_disabled") throw new DomainError("SIGNUP_CLOSED");
      if (error) throw new DomainError(error.status === 429 ? "RATE_LIMITED" : "VALIDATION_ERROR");
      const others = await context.client.auth.signOut({ scope: 'others' });
      if (others.error) throw new DomainError('PASSWORD_UPDATED_REVOCATION_UNCONFIRMED');
      return context.finish(NextResponse.json({ data: { password_updated: true }, request_id: requestId }));
    }
    if (action === "logout" || action === "logout-all") {
      if (action === "logout-all") {
        if (verified.error || !verified.data?.claims.sub) throw new DomainError("AUTH_REQUIRED");
        const account = await context.client.rpc("get_my_account");
        if (account.error) throw account.error;
        if (!account.data?.verified || account.data.is_guest) throw new DomainError("VERIFIED_ACCOUNT_REQUIRED");
      }
      const { error } = await context.client.auth.signOut({ scope: action === "logout-all" ? "global" : "local" });
      if (error) throw new DomainError("DEPENDENCY_UNAVAILABLE");
      return context.finish(NextResponse.json({ data: { signed_out: true }, request_id: requestId }));
    }
    const body = await readJson(request);
    const parsed = (action === "signup" ? signupInput : loginInput).safeParse(body);
    if (!parsed.success) throw new DomainError("VALIDATION_ERROR");
    if ('username' in parsed.data) usernameStart = Date.now();
    const tutor = 'username' in parsed.data ? await lookupTutor(parsed.data.username, context.config.supabase_secret_key, source) : undefined;
    const email = 'email' in parsed.data ? parsed.data.email.trim().toLowerCase() : tutor?.email;
    if (!email) throw new DomainError('AUTH_FAILED');
    const previous = await priorSessionToken(context.client.auth);
    if (action === "signup") {
      const { data, error } = await context.client.auth.signUp({ email, password: parsed.data.password,
        options: { emailRedirectTo: new URL("/auth/callback", context.config.app_base_url).href } });
      if (error) throw new DomainError(error.status === 429 ? "RATE_LIMITED" : "VALIDATION_ERROR");
      replacingSession = true;
      await retireReplacedSession(context.client.auth, previous, data.session?.access_token);
      return context.finish(NextResponse.json({ data: { verification_required: true }, request_id: requestId }, { status: 201 }));
    }
    const slot = await reservePasswordLogin(email, context.config.supabase_secret_key, source);
    if (slot.retrySeconds) {
      const limited = safeError(new DomainError('RATE_LIMITED'));
      return context.finish(NextResponse.json({ code: limited.code, message: limited.message, request_id: requestId },
        { status: 429, headers: { 'Retry-After': String(slot.retrySeconds) } }));
    }
    const { data, error } = await context.client.auth.signInWithPassword({ email, password: parsed.data.password });
    if (error) throw new DomainError(!tutor && error.code === "email_not_confirmed" ? "VERIFIED_ACCOUNT_REQUIRED" : error.status === 429 ? "RATE_LIMITED" : "AUTH_FAILED");
    replacingSession = true;
    if (tutor && data.user?.id !== tutor.account_id) throw new DomainError('AUTH_FAILED');
    const account = await context.client.rpc("get_my_account");
    if (account.error) throw account.error;
    const current = accountSchema.safeParse(account.data);
    if (!current.success || !current.data.verified || current.data.is_guest) throw new DomainError("VERIFIED_ACCOUNT_REQUIRED");
    if (tutor && (current.data.account_id !== tutor.account_id || landingForRoles(current.data.roles) !== '/tutor')) throw new DomainError('AUTH_FAILED');
    await retireReplacedSession(context.client.auth, previous, data.session?.access_token);
    await Promise.all([slot.releaseSuccessfulAttempt(), tutor?.release()]).catch(() => console.warn('auth_login_slot_release_failed', { request_id: requestId }));
    return context.finish(NextResponse.json({ data: { redirect_to: landingForRoles(current.data.roles) }, request_id: requestId }));
  } catch (error) {
    const safe = safeError(error);
    if (usernameStart && safe.code === 'AUTH_FAILED') await delay(Math.max(0, 500 - (Date.now() - usernameStart)));
    const response = NextResponse.json({ code: safe.code, message: safe.message, request_id: requestId }, { status: safe.status, headers: { "Cache-Control": "private, no-store" } });
    if (replacingSession) {
      await context?.client.auth.signOut({ scope: "local" }).catch(() => undefined);
      return response;
    }
    return context ? context.finish(response) : response;
  }
}
