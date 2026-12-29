# Release readiness

## Candidate review, 25 December 2026 — HOLD

The candidate adds the private group for friends. Local release checks passed with 188 migrations; see [implementation status](IMPLEMENTATION-STATUS.md) for counts and the one browser test corrected after the full run. With the owner's approval the testing preview was then backed up, migrated to 188 and moved to revision `d865d1a`; its background worker is stopped, most likely by the hosting plan's monthly quota, and the signed-in flow has not been tried there (see [implementation status](IMPLEMENTATION-STATUS.md)). Production is unchanged at 181 applied and 7 pending. The release path is: review and merge into `main`, protect it, collect the [exact-build evidence](09-setup-release.md#evidence-for-the-offline-signer) there, have the independent issuer sign it with real provider pilots, then back up and apply the pending migrations with the matching web and worker. Commercial policies, prices, offers and a receiving account still need the owner.

## Candidate review, 24 December 2026 — HOLD

Local release checks passed with 187 migrations; see [implementation status](IMPLEMENTATION-STATUS.md) for counts and scope. 37 of 41 P1 cases have named tests; GT-302, GT-304, GT-805 and GT-908 need owner decisions, as does the expiry of paid seats in unfilled groups. The first missing release gate is unchanged: a protected, exact-build evidence run on the reviewed revision, then independent signing with real provider pilots. Hosted state was not rechecked, and nothing was deployed.

## Candidate review, 22 December 2026 — HOLD

The first missing gate is a clean, protected run on the final reviewed revision. [Application CI](https://github.com/ahmedbarakatt1/gittutor-erp/actions/runs/50945591833) and [worker rehearsal](https://github.com/ahmedbarakatt1/gittutor-erp/actions/runs/50945591785) passed on `7146c8b`, **before** the local changes. The dedicated financial run is a separate requirement. The 104 historical P0 passes span four commits and cannot authorize this release. Generate the [exact-build report](09-setup-release.md#evidence-for-the-offline-signer) and have the independent issuer review it alongside the real provider pilots. Do not sign the local results.

In the candidate, the assigned instructor provides an HTTPS link. An eligible learner joins through the booking after a fresh access check. No Google Calendar or Meet setup is needed. Removing access inside Git Tutor cannot invalidate a previously copied external URL. The room host controls admission. Optional Drive file access is separate.

The target has not been rechecked in this review. Before serving real customers, verify the live revision and pending migrations, a readable backup and measured restore, approved pricing and offers, a receiving account, private file scanning and delivery, and individual and group pilots. Coordinate the database, web and worker with an authorized rollback plan. See [local verification](IMPLEMENTATION-STATUS.md).

## Production decision, 21 December 2026 UTC — historical

Candidate `ee56fab34995806ebe0392500153fe119e8ad52a` passed [application CI on retry](https://github.com/ahmedbarakatt1/gittutor-erp/actions/runs/50717110125/attempts/2), ARM rehearsal and scanner image testing. The [financial artifact](evidence/acceptance/b661bf57-b3cc-46b8-9bef-32b31e62104b.json) blocked GT-1317 under the stricter reading; the owner then approved the stale-cancellation interpretation (see [verification details](IMPLEMENTATION-STATUS.md) for the local catalogue correction). The catalogue is 104 of 104 again after that decision.

The protected production alias still serves `4f02980` (unauthenticated health request redirects). Production has 181 of 186 migrations, no published policies, pricing or offers and no enabled receiving account. No policy version is ready to advertise. A synthetic upgrade and rollback passed, not a restore of hosted data. The operator SMTP test was received once; hosted worker delivery, private file scanning/access and applicable provider pilots still need exact-release evidence. Record private/group pilot outcomes and recovery objectives, rerun protected verification and obtain independent approval per [production activation](09-setup-release.md#production-activation). Pause legacy workers before the coordinated deployment. No production changes made.

## Local readiness decision, 20 December 2026

Hold the full release. See the [current verification record](IMPLEMENTATION-STATUS.md). These are local results on synthetic data, not a verification of the hosted deployment. Recheck the environment, approved offer policies, collection accounts, private file access, provider pilots and recovery before activation. The hosted observations below are historical.

## Release decision, 22 November 2026

The hosted preview is available for testing. The five-role booking flow, same-session compensation privacy and workbook replay passed using synthetic data. The private scanner image recovered from stale signatures, processed a maximum-size clean file and detected the antivirus test pattern. Production has no running worker or connected Calendar organizer, and no enabled collection account or published booking policy. Its eight queued notification-routing jobs need review before worker activation. Keep the public launch on hold until the owner and operators complete the [live checks](evidence/production-qa-20261122.md).

## Decision recorded on 19 November 2026

PDF quizzes, tutor grading and the learner dashboard are deployed on the [testing site](ONLINE-PREVIEW.md). Both portal pages and their authenticated data requests were checked against the hosted deployment. The complete PDF and grade walkthrough also passed against a disposable database on desktop and mobile. The owner selected Vercel and staff-handled WhatsApp for production. The separate production database contains no imported learners, financial postings or queued pilot work. The dedicated Vercel project uses production-only settings and team sign-in on all URLs.

The [current inputs and responsibilities](PRODUCTION-INPUTS.md) and the [execution record](IMPLEMENTATION-STATUS.md) govern commercial release. The manual lesson-link walkthrough, real owner sign-in and recovery, hosted worker/scanner, financial approval and off-device recovery remain open.

## Decision recorded on 18 November 2026

The public site and four portals are ready for controlled testing on the [hosted preview](ONLINE-PREVIEW.md). Commercial activation remains pending. The [last full application verification](https://github.com/ahmedbarakatt1/gittutor-erp/actions/runs/44345460137) passed the database checks, unit and integration suites, 168 browser cases and the build. Two optional guided-demo cases were skipped in that run. The designated Meet pilot admitted the tutor and learner. Owner-only Mailjet Auth messages arrived in Spam. A clean production database has been provisioned separately.

The [production inputs](PRODUCTION-INPUTS.md) list the outstanding host, scanner, Auth, financial, WhatsApp, commercial and recovery decisions. The [implementation record](IMPLEMENTATION-STATUS.md) contains the latest evidence and the open financial acceptance variants. A [hosted-source restore to a local target](evidence/hosted-source-recovery-20261115.md) succeeded. Recovery to a replacement hosted stack remains outstanding.

## Earlier verification and repairs — 14 November 2026

The entries below preserve earlier runs and their then-pending checks; the complete final CI result above supersedes those pending rerun statements. [Draft PR1](https://github.com/ahmedbarakatt1/gittutor-erp/pull/1) remains a preparation PR, not production activation.

Baseline CI43595237730 passed all application stages:394 units,297 actual-database checks,158 browser checks/2 gated skips, database verification and optimized build. It failed only at3 documentation links to generated private demo files. Those references are corrected, and the unchanged pack verifier passes in a separate clean source archive. No private demo artifacts were committed to satisfy the checker.

Latest production preparation: Docker web/worker builds and4 isolated image checks passed. After the final RPC-boundary correction,394 unit tests and whole lint/types passed;6/6 focused unit/actual-PostgreSQL checks also passed. Dependency audit found0 advisories across178 production/optional dependencies. Clean CI run43581649382 passed295/296 integration tests after fixing initialization; the final stale owner assertion was corrected and its focused check passed. Full rerun and final totals will be recorded in [implementation status](IMPLEMENTATION-STATUS.md). No all-green remote release is claimed yet.

Subsequent CI43583823884 passed setup/static checks but stopped at393/394 units on a random UUID substring false positive in the Google privacy test. A deterministic reproducer failed locally; an exact allowed-payload assertion plus private input sentinels passed5/5 focused calendar checks. The next full run must supply its own integration/browser result.

CI43584368137 then passed394/394 units and297/297 real-database integration checks. Browser result86 passed/70 failed/2 gated demo skips: shared sign-in assertions still expected the account UUID card removed from operational dashboards. The repaired setup checks server-authenticated identity directly; exact roles/scopes and confidentiality checks remain. Five focused role/guardian/logout/application browser checks passed locally. Full browser verification and later build/release steps remain pending the next run.

After that repair, the full local browser run completed152 passed/4 failed/2 gated skips. The four failures came from two section selectors on both viewports; their corrected checks passed. A separately reproduced history-loading input reset is fixed with a new desktop/mobile regression. The focused repair run passed6/6, including all four failed cases and both new regressions. Whole lint/types, both rebuilt Docker targets and4/4 isolated image checks passed afterward. CI43591976383 on the earlier7344796 revision passed static/unit/database stages and browser155/158, with1 unavailable-response-body failure in the same remounting transfer workflow and2 gated skips. Commitff9399c preserves the workflow subtree and requests across history reads. Full CI43594506569 is executing that correction; no complete release-gate claim follows from combining earlier runs.

CI43594506569 subsequently stopped at393/394 units on the stale assertion expecting unconditional fake-provider copy. The revised assertion preserves history separation and rejects that misleading production claim. Focused5/5 and whole394/394 unit checks plus scoped ESLint passed locally; no application change was needed. The remote integration/browser/build stages did not execute on that run. The next complete run remains the release gate.

The Vercel transport follow-up preserves the file limits through3MiB authenticated pieces and streamed downloads/exports. Actual25MiB Storage validation, corrupt/interrupted retry, durable cleanup candidates, scan denial and unrelated-account denial are covered. Latest local whole units398/398, lint/types exit0, file/CRM/analytics browsers8/8 plus strengthened lost-acknowledgement desktop/mobile2/2. Independent final review reports no remaining concrete findings. A Linux local Vercel build passed on the preceding8b673d1 source; the updated build and full remote gate must be recorded separately. No hosted upload/deployment is claimed.

The updated Linux Vercel build subsequently passed, including optimized compilation/types/static generation and actual Build Output API packaging. File/export/analytics entries all declare Node24.x response streaming. This resolves the local host-build check; deployed payload behavior still requires its own pilot.

## Earlier executed release checks —13 November2026

| Check | Latest recorded result | Evidence |
|---|---|---|
| Whole unit suite |347 passed, 47 files, 43.86s |`.local/release-units-final.log`|
| Whole ESLint |Passed |`.local/release-lint-final.log`|
| TypeScript |Passed |`.local/release-types-final.log`|
| Pack structure |Passed,147 cases/84 original IDs/18 requirements/13 tasks |`python tools/verify-pack.py`|
| Acceptance evidence validator |Valid;0 recorded passed/147 not_run |`pnpm exec tsx tools/validate-evidence.ts fixtures/acceptance-cases.json`|
| Combined real-database regression, including T04–T06 |First run 273/279; second run 277/279. Both remaining failures repaired; 11/11 payroll/finance/analytics checks and 2/2 finance-control checks passed afterward. All 280 distinct implemented integration checks have passing executions across these runs; no single clean full rerun is claimed |[Second full run](evidence/release-integration-second.log), [11-check repair](evidence/release-clock-fixes-green.log), [finance controls](evidence/release-finance-controls-final.log)|
| Complete desktop/mobile browser suite |First run147/156 passed; all9 failed cases and3 adjacent checks passed in12/12 repair run,5.8m. All156 distinct checks now have passing executions |`.local/release-browser-first.log`, `.local/release-browser-repairs.log`|
| Database/grant verification |Passed 147 migrations, 232 private RLS tables, 709 function boundaries; native foundation 7 tables/5 functions also passed |[Verification log](evidence/release-db-verify-final.log)|
| Production build |Passed after both customer-bundle repairs; optimized compilation, TypeScript and 59 generated pages |`.local/release-build-final.log`|
| Isolated database/private-file restoration and replay |Passed again after the payout correction: 232 business tables/141 files, 39.732s; prior outcomes retained |[Recovery log](evidence/release-recovery-final.log); ignored manifest run `6e9f8131-36e8-4222-bfbc-774115a983b4`|
| Worker startup with registered adapters |Passed with `WORKER_PURPOSE=verification.no_jobs` and `--once`; all 11 handlers registered, external providers simulated |[Worker log](evidence/release-worker-final.log)|
| Preview and synthetic accounts |Public home, subjects and login HTTP 200; actual authentication/current role checks passed for all five demo accounts |[Preview check](evidence/release-preview-final.log)|

Focused domain evidence is linked from [implementation status](IMPLEMENTATION-STATUS.md), [CRM](T10-CRM-EVIDENCE.md), [support](T11-SUPPORT-EVIDENCE.md) and [analytics](T12-ANALYTICS-EVIDENCE.md). Tests use actual authentication, SQL transactions and private Storage while substituting only external provider calls. Screenshots and inspection logs distinguish real workflows from mocked error-state checks. The acceptance catalogue remains separate: an automated suite pass never promotes an unexecuted literal variant to passed.

The second full regression exposed an actual payout race: a transaction that began earlier could acquire the lock later, then exclude the winning reservation using its transaction-start timestamp. Additive migration `20261113185000_payroll_current_reservation_cutoff.sql` uses the current database clock for command balance checks after locks; explicit historical report cutoffs remain intact. A deterministic older-transaction regression failed before the correction and passed afterward. The analytics failure was a test cutoff sampled with a client millisecond clock immediately after a database approval; the test now samples database microseconds after the commit. Original failed logs remain available. See PostgreSQL's [current-time semantics](https://www.postgresql.org/docs/17/functions-datetime.html#FUNCTIONS-DATETIME-CURRENT) and [function snapshot semantics](https://www.postgresql.org/docs/17/xfunc-volatility.html).

## Acceptance coverage limits

All 147 entries are mapped across [T01–T06](T01-T06-ACCEPTANCE-MAP.md), [T07–T09/T13](T07-T09-T13-ACCEPTANCE-MAP.md) and the T10/T11/T12 evidence documents. These maps distinguish exact assertions from related coverage and provide procedures for missing literal variants. Remaining local acceptance work includes exact cutoff boundaries, some multi-party race/financial-value variants, a restored uncertain real payout scenario and selected combined portal/email journeys. These are not external-credential dependencies and are not marked passed. Local exploratory testing readiness does not close the complete T13 acceptance gate.

The local restoration used a separate database in the existing container plus a new private bucket, with repeatable-read table controls, per-object SHA-256 comparisons and current authorization checks. It preserves source and failed target data. It verifies generic durable-job reconciliation without redispatch; it does not attest an external provider's uncertain payout outcome or a separate hosted-project restoration.

## Current activation work

Use the [operations and release handoff](handoff/03-operations-and-release.md) for the runbook and dependency order, [production inputs](PRODUCTION-INPUTS.md) for owner decisions, and [deployment](DEPLOYMENT.md) for target guards and provider configuration. Each historical result above applies to its named environment and revision.
