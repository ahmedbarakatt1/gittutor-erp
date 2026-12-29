# Production preparation report — 20 December 2026

**Decision: hold the production release.** Code and static gates are green, but the signed release approval the application requires cannot be issued: 98 of 104 P0 cases pass and 6 are blocked. No hosted deployment, migration, provider call or production write was made in this pass.

Base: branch `codex/production-readiness` at `4f02980` plus **uncommitted work** (139 modified/deleted, 75 untracked files). Nothing was committed or pushed.

## 1. Checks executed today (real tree, Node 22.22.2, pnpm 11.25.0)

| Check | Result |
| --- | --- |
| `pnpm run lint` | pass |
| `pnpm run typecheck` | pass |
| `pnpm run test:unit` | pass, 657 tests / 99 files (before and after the dependency fix) |
| `pnpm run build` | pass |
| `python tools/verify-pack.py` | pass |
| `git diff --check` | clean (CRLF warnings only) |
| `pnpm audit --prod` | **was 4 advisories (1 critical, 3 high); now 0** |
| `pnpm audit` (dev) | 2 moderate `minimatch` advisories, ESLint toolchain only, not shipped |
| Source parity with isolated QA stack | 921 source/test inputs byte-identical to the stack that produced today's integration/E2E evidence |
| `tools/supabase-local.ts verify` on that stack | pass: 184 migrations, 253 private RLS tables, 808 function boundaries |

Integration (438/438), browser (258/258), guided five-role demo (1/1) and the 98 P0 passes come from the isolated synthetic stack earlier today on the identical sources; they were not re-run here. Docs that say 741 unit tests / 103 files / 182 migrations / 823 function boundaries predate the last two migrations and calendar removal; the current numbers are above.

## 2. Changes made in this pass

- **Vulnerable transitive dependencies** (`@vercel/sandbox` → `execa` → `cross-spawn` 7.0.6; `@vercel/cli-config` → `zod` 4.1.11). Added `overrides` in `pnpm-workspace.yaml`: `cross-spawn: ^7.1.2`, `zod: 4.6.7`. Lockfile regenerated; `cross-spawn` stays on 7.x (8.0.0 was rejected as an unneeded major bump for execa 5). Unit tests and build pass with it.
- **`deploy/production.env.example` was stale.** Removed `CALENDAR_ADAPTER`, `GOOGLE_CALENDAR_ID` and `GOOGLE_OAUTH_REDIRECT_URI` (config no longer reads them; the Drive callback is derived as `/api/drive/google/callback`). Added the four release-approval variables production now requires: `RELEASE_APPROVAL_PUBLIC_KEY`, `RELEASE_APPROVAL`, `RELEASE_APPROVAL_SIGNATURE`, `RELEASE_COMMIT`.
- `deploy/arm-worker/rehearse.sh`: removed the same dead calendar variables.

## 3. Blockers, in order

1. **Release approval gate.** `src/server/release-approval.ts` keeps web and worker closed in production without an Ed25519-signed approval bound to commit, app URL, Supabase URL, adapters and 104/104 P0 passes. Today: 98/104.
2. **Six blocked P0 cases.** Four need owner decisions on contradictory contracts; two need controlled live tests.
   - GT-1309 partial delivery requires `completion_pending` before exception review.
   - GT-1313 renewal must be label-only, not a successor charge.
   - GT-1317 two eligible operations cannot coexist under current timing rules.
   - GT-1402 expired service lease returns 403; contract says 409.
   - GT-403 needs a real organizer admission test with a copied invite. The new pasted-link design may make its premise obsolete; the owner should say whether to rewrite or retire it.
   - GT-1606 needs a deny-at-activation test with missing provider evidence.
3. **Uncommitted, unreviewed delta.** Calendar/OAuth automation is deleted (29 files), three migrations are untracked (`20261212001500_owner_marketing_limits`, `20261220000100_expired_allocation_claim`, `20261220000200_manual_session_links`), and the last drops calendar RPCs and retires queued `calendar.sync` jobs. It is destructive to hosted schema and requires old workers to be stopped first. Pushing this branch may trigger a Vercel build (recent commits use `[vercel skip]`).
4. **Hosted migration state is unverified today.** The last recorded production read had 171 of 181 migrations applied; the tree now has 184. The hosted dry run, rollback rehearsal and fresh backup check are required before any apply.
5. **Required exact-head CI** (application and ARM worker rehearsal) has not run on this uncommitted tree. The ARM rehearsal previously failed on stale ClamAV signatures; recheck the official database age.
6. **Business and provider gates (owner)**: commercial policy, approved published offer, enabled receiving account, tutor agreements, refund/cancellation terms, replacement-host restore rehearsal, off-device backup destination, inbox placement across destinations, credential rotation noted in `PRODUCTION-INPUTS.md`, and a Vercel commercial plan for the daemon/scanner.
7. P1 (41) and P2 (2) cases have no recorded results.

## 4. Release order once the blockers clear

1. Owner resolves the four contract decisions and the two live tests; rerun the P0 evidence recorder until 104/104.
2. Review and commit the working tree in scoped commits; run exact-head CI (application and worker).
3. Read-only `supabase migration list` and dry run against production; verify a fresh readable backup; rollback rehearsal of the three new migrations.
4. Stage the matching web build without moving the alias; drain old workers; apply migrations; run `tools/production-preflight.ts`.
5. Sign the release approval for the exact commit, set the four variables on web and worker, then promote.
6. Verify the canonical alias, health, scheduler ticks, and one controlled live booking/payment/file/export journey.

Each of steps 3–6 needs explicit approval from the owner.
