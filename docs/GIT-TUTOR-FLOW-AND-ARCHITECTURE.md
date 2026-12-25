# Git Tutor | Project flow and architecture

Owner and engineering edition • 12 December 2026

## 1. Read this first
Git Tutor turns a learner’s request into a taught lesson and an accountable payment to the tutor. Its key design decision is that a request, a reserved seat, a confirmed booking, a completed lesson and a settled payout are different facts. A spreadsheet row may describe several of them, but is not independent evidence for any of them.

**Where things stand.** A fresh read-only check of the production database found the current workbook batch `a06207b2-a361-4614-8e28-afa08609a350`: 281 records, the raw extract matched, the reviewed display matched, and 70 reviewed rows carry source warnings. Fifteen protected operational tables were unchanged by that import; it granted no customer access. No real names, contact details, individual earnings or bank balances are reproduced here.

**What changed in the application.** Campaigns no longer has its own screen or navigation entry. Its owner-only workbook expenses and four budget limits are in Finance. The owner can inspect each source expense; the catalog shows course names observed in the workbook without publishing an offer. The staff weekly view and reported financial dashboard use the same private source history. The December UI described here was verified in the local release candidate, based on `4f02980`. It has not been deployed or verified through a signed-in production browser. Do not retire the spreadsheet on the strength of the database receipt alone.

**How to use this guide.** Owners and operations staff: start with the walkthrough, role map and worksheet crosswalk. Engineers: follow the request traces, data boundaries, worker failure cases and release runbook. The PDF appendices include the relational design, web route inventory and evidence pointers. The relational design is the project contract, not a dump of customer tables.

## 2. The operating day: one lesson from request to payout
**1 · Intake.** A learner or authorized guardian uses `/learn/requests` to describe the subject, topic, preferred times and format. A private preparation file goes through upload and scan. Customer service sees the request at `/service/requests`, can ask for missing information, then matches it to an eligible occurrence. A match does not reserve a seat or collect money.

**2 · Offer and seat.** Staff choose a publishable offer and a dated occurrence with an assigned tutor, capacity and approved terms. A hold is temporary. The learner accepts a specific version of the quote. Another learner cannot take a confirmed seat by submitting the same form twice. A change in group size or accepted terms requires the policy-defined amendment path, not a silent reprice.

**3 · Funding and confirmation.** A payer submits evidence against a charge. Staff review the evidence and reconcile it to an independently established incoming transfer. Allocation applies some or all of that settled amount to the obligation. Package funding uses eligible reserved credits instead. When funding, policy and capacity requirements hold, the occurrence can be confirmed. An uploaded receipt, a matched request and a workbook “Paid” label each fall short of this decision.

**4 · Teaching.** The tutor opens the assigned lesson in the Saturday–Friday Cairo calendar at `/tutor/schedule` and pastes the room link. The tutor and eligible learner use Join for that occurrence; a personal Google connection is not a prerequisite. Reassignment changes access. Staff use `/admin/schedule` for the cross-tutor week. Historical dates are presented separately and never become live invitations.

**5 · Completion and learning record.** The tutor records actual delivery and individual attendance and submits completion. Approval is a separate action. Published class summaries and individual feedback have different audiences; unpublished grades or another learner’s private feedback do not become group content. Correct a mistake with an auditable follow-up, not by overwriting a settled event.

**6 · Compensation and close.** An approved delivery can generate an earning under the exact agreed tutor fee. A payout reservation is not settlement. Finance compares earnings, settled payouts, unapplied funds, refunds and outstanding obligations. Customer statements show customer charges; tutor statements show that tutor’s earnings. Workbook-reported balances remain in a separate panel.

## 3. Who sees what
| Workspace | Daily entry and work | Boundary |
|---|---|---|
| Visitor | `/`, `/subjects`, `/offers`, `/apply-to-teach`, `/support`: learn about the service, apply or ask a question. | No workbook directory, customer history, internal pricing or payroll. |
| Learner / guardian / payer | `/learn`: requests, bookings, packages, charges, receipts, refunds, files and published learning records. | Current learner relationship and permission determine access, not a matching name or phone. No internal fees, margins or other students’ records. |
| Tutor | `/tutor`: assigned schedule, teaching, quizzes, own pay and notifications. | Assignment controls teaching files and room access. Teaching a group does not grant the owner’s workbook or all payroll. |
| Customer service | `/service`: request queue, customer follow-ups, payment evidence and support. | Current staff role plus resource scope. Reviewing evidence does not confer settlement or private owner/payroll access. |
| Admin / workbook owner | `/admin`: schedule, catalog, payments, finance, team, access and integrations. The workbook owner also has `/admin/workflow`. | Admin and archive owner are not synonyms. Having an admin account does not grant another owner’s snapshot, courses or budgets. |

## 4. Workbook-to-website crosswalk
Imported sections are typed observations, not one public copy of the spreadsheet. The owner archive retains provenance; normal screens select the records needed for the task. Other roles receive only explicitly authorized projections. “Reported” on a page means **the workbook says this**, not **the application verified this**.

| Workbook tab | Where the data goes | Operational meaning |
|---|---|---|
| Weekly View | `/admin/schedule`; `/tutor/schedule` for assigned live sessions | Staff select a Cairo week; owner history and live lessons are separate. Canceled/rescheduled rows can be included. A missing date stays out of the week grid. |
| Sessions | `/admin/sessions`, `/admin/schedule`, applicable payment and pay views | 210 source rows. Dates, parties, courses, status, amounts and flags remain traceable. New bookings, attendance and settlements use their own commands. |
| Dashboard | `/admin`, `/admin/finance`, `/admin/payments`, `/admin/pay` | 24 dashboard figures plus one opening-balance observation from Settings. Six headline arithmetic checks reconciled. Instructor breakdown uses unambiguous matches; ambiguous matches are not assigned to a tutor. |
| Packages | `/admin/packages`; `/learn/packages` for authorized linked history | 18 source rows. Reported completed and remaining sessions are not spendable credits. New purchases and movements belong to the package ledger. |
| Marketing | `/admin/finance#marketing-budget` → Workbook expense records | Eight historical expense lines. Paid and Pending remain separate. Source examples are retained as observations, not silently posted as actual expenses. |
| Marketing Budget | Same Finance panel | Ads, Graphic Designer, Collab and UGC. Blank limit = unset. Zero = an explicit limit. Paid + pending = reported spend. Remaining = limit less spend. Utilization is undefined for zero/unset. Saving a limit does not post money. |
| Students Data | `/admin/customers`, `/admin/students`; authorized service views | Seven profile rows. Source contacts are unverified. Shared names or numbers do not grant a login, guardian rights or access to another learner. |
| Instructors Data | `/admin/team`, `/admin/pay`, owner dashboard | Twelve directory rows with private rate information. Reported rate and balances are not retroactive changes to agreed fees. |
| Settings | Reported opening balance in Finance; commercial policy in `/admin/catalog` | The opening balance observation is preserved. Workbook deposit defaults and lookup formulas are not treated as approved policies. |
| Lists | `/admin/catalog` → Course names from the workbook | The 20 course labels observed in sessions are reference data for the owner. Unused lookup options are not a complete mirrored catalog and cannot become public offers automatically. |
| Sheet2 | `/admin/finance` | One historical distribution. It does not create a transfer or prove settlement. |

**Audit trail.** Original file identity → normalized private extract → reviewed revision → owner projection → optional versioned mapping review. Extraction preserves source row/column identity, integer minor units, cached formula values and explicit missing/ambiguous flags. Overlapping summary and detail amounts must not be added together. The import is not an Excel calculation engine or a cell-for-cell migration of template rows and instructions.

## 5. System architecture: runtime boundaries
**Presentation.** One Next.js App Router application serves the public site and four authenticated workspaces in English and Arabic. Pages live under `src/app`, reusable UI under `src/components`, and language resources under `src/locales`. Protected pages derive the account on the server. Hiding a link is presentation, not authorization.

**Application boundary.** Route handlers validate HTTP method, shape and session. Modules in `src/modules` own business inputs, result schemas and query adapters. The server passes the user’s verified identity to narrow PostgreSQL functions. Workbook projections are validated again before rendering. A malformed response is a dependency failure, not an empty balance.

**Transactional core.** Supabase Auth supplies identity. PostgreSQL owns current role and relationship checks, versions, capacity, entitlement movements, allocations, postings, audit and durable jobs. The exposed `api` schema is the interface; operational and finance base tables are private. Private Storage holds evidence and lesson materials. Downloads recheck access; knowing a file identifier is not authorization.

**Asynchronous boundary.** A separate Node worker leases committed jobs. External email, scanning, optional calendar integrations, support delivery and exports happen outside the booking/payment transaction. An adapter failure may delay delivery but must not undo or duplicate a committed business decision. A fake adapter pass is not evidence that a live provider is ready.

## 6. Low-level traces: follow a value through the code
**A · Read a workspace.** `GET /api/v1/workflow-operations?workspace=admin` → `src/app/api/v1/workflow-operations/route.ts` verifies claims and validates the workspace → `getWorkflowOperations` calls `get_workspace_operations` → the database applies current role, ownership and relationship filters → `workflowOperationsSchema` checks the returned role and allowlisted data. The staff UI can show a row’s source, issues and review version without including the full workbook in a learner response.

**B · Save a budget.** On Finance the owner enters an EGP amount. `src/app/admin/finance/budget-action.ts` parses decimal text into minor units, preserves blank as null and invokes `set_marketing_limit`. SQL checks the actor’s current admin role and archive ownership, serializes competing edits for that owner, verifies the request hash and expected version, and appends a revision. `get_marketing_limits` reads the latest per category. The key `(owner_id, category, version)` identifies a revision; `(owner_id, command_id)` prevents double application. A stale edit requests review; a retried identical request returns its first version. Neither touches a financial posting.

**C · Worked financial example (synthetic).** Ads has EGP 10 paid and 20 pending: the owner sees 30 total. A limit of 120.50 is stored as 12050 minor units. Remaining is 90.50; the current display truncates utilization to two decimal places (24.89%). Clearing the limit makes remaining and utilization unknown; setting zero shows an overrun and no percentage. Expense rows remain inspectable in both cases.

**D · Trace a lesson.** `src/modules/requests/commands.ts` validates `create_tutoring_request`, `submit_tutoring_request` and `review_tutoring_request`; the matched state requires an occurrence ID. The booking quote is accepted by hash and version. The payments path records evidence and allocates an established transfer. On delivery, `start_occurrence`, `record_attendance`, `submit_completion` and `approve_completion` record different stages. `publish_learning_record` governs customer visibility. The end-to-end database example is `tests/integration/workbook-individual-journey.test.ts`; its simulated provider is not the user-facing tutor link requirement.

**E · Calendar query.** `src/components/booking/staff-week.tsx` calculates the Saturday anchor in Cairo, constructs a business-date interval and pages through `listAdminOccurrences`. A separate owner-checked archive read selects historical rows in the same week. A failed live read is not proof of an empty calendar. The personal tutor route instead queries assigned occurrences and does not reuse the cross-tutor read.

## 7. Domain and data ownership
| Domain / module | Owns | Does not decide |
|---|---|---|
| identity / crm / support | Accounts, guardian relationships, reviewed identity links, follow-ups, thread ownership and scoped exports. | A name, receipt image or inbound message alone cannot establish identity or money. |
| catalog / requests | Publishable pricing and commercial versions; learner brief, materials, review and match. | A source course label is neither an approved tariff nor a confirmed class. |
| booking / packages | Occurrences, capacity, quotes, holds and group changes; package lots, reservations, consumption, remedies and renewal. | A package summary count is not an executable entitlement. |
| payments / tutor_pay | Evidence, verification, transfer allocation, financial postings and refunds; fee agreements, earnings, reservations and payout settlement. | Receipt upload does not move cash. Fee earned does not mean fee paid. |
| teaching / files | Delivery, attendance, learning records, quizzes, private files and access to an assigned room. | A provider callback cannot approve teaching or publish a grade. |
| analytics / workflow-import | Cohorts, workload, owner history, reported balances, source lineage and mapping reviews. | No payroll rewrite, ledger opening balance or account grant from a projection. |
| notifications / worker | Recipient resolution, durable delivery, leases, retries and reconciliation. | Notification delivery is not the source of truth for a booking or transfer. |

**Core relationships.** An account can have multiple current roles. A learner can have authorized guardians. An occurrence can have several enrollments and one agreed fee for its tutor; a learner can have multiple enrollments across time. A funding allocation connects verified incoming funds to an obligation. Delivery creates the accounting basis for revenue and earnings; a later settlement relieves the payable. An import batch owns source rows; a mapping links the observation to an operational identity without changing the underlying fact.

## 8. Financial and consistency rules
**Pricing.** Supplied group tuition per student is EGP 575 for two, 550 for three, and 500 for four. The exact tutor fee is fixed for each occurrence from the applicable configured rate or range. Accepted quotes and published policies are versioned. A workbook rate change is not authority to alter prior payroll. Publish only complete, approved terms for the applicable format and effective date.

**Accounting.** Charge, cash settlement, allocation, recognized tuition, tutor earning and settled payout are different posting events. Do not add a transfer and its allocations to measure cash twice. Show reported workbook balances beside, not inside, verified ledger totals. A correction references its original posting. See the posting map in Appendix A for debit and credit legs.

**Concurrency and time.** Keep money in integer minor units and entitlement quantities in integer credit quanta. Records store UTC instants; business days, reports and weeks use Africa/Cairo. Mutations use current authorization, typed arguments, idempotency keys and version checks. Locks and database constraints enforce scarce capacity and conservation. Correct a version conflict by re-reading; retry transport failures with the same key, not a fresh economic operation.

## 9. Private files, workers and failure recovery
| Symptom | Source of truth | Safe next action |
|---|---|---|
| Receipt uploaded; balance unchanged | File scan, evidence case, transfer and allocation | Check scan and case ownership; establish settlement independently. Do not approve from an image alone. |
| Confirmed class has no Join button | Assigned tutor, occurrence state, participant scope and saved room | Ask the assigned tutor to paste the approved link; check eligibility as the actual participant. Do not expose a global room URL. |
| Package totals disagree with the sheet | Reported source row vs live entitlement movements | Check lot, purchase, reservations, consumption and remedy. Do not create credits to make a chart match. |
| Payout/refund timed out | Reservation plus observed external outcome | Keep funds reserved while reconciling. Record the settled or failed outcome before issuing another transfer. |
| Message or export failed | Outbox job, lease token, attempts and delivery record | Retry or reconcile the existing job; recheck recipient or download authority. A notification failure is not a failed booking. |
| Historical person or fee is ambiguous | Source row, mapping review version and evidence | Leave unresolved until reviewed. Correct the mapping; do not mutate the source or generate a posting. |

**Worker detail.** `src/worker/handlers.ts` dispatches booking/package due work, statement validation, private file scans, notification routing and sends, exports and optional WhatsApp sends. The lease is claimed in a short transaction; provider work happens after commit. A callback is verified and deduplicated. Unknown outcomes require reconciliation, not blind retries. For private evidence, the server verifies parent scope, file purpose, checksum and scan state before serving content.

## 10. Release and verification runbook
**Environments.** Keep disposable test data, the pilot and the production owner database separate. Verify the intended target before applying a migration. Local test totals and fake providers must never be presented as live receipts. No credentials or real contact lists are included in this handoff.

**Evidence for this edition.** Production: separate read-only confirmation of 281 rows and exact reviewed projection. Local: 678 unit tests, 12 focused database integration tests and eight focused desktop/mobile browser runs passed. The browser followed archive → course reference → dashboard → Finance → expense lines and budget save/reload → weekly schedule; it also checked old bookmarks, learner denial and the retained student export. Four of the eight exercised personal tutor calendars, pasted links, participant access and reassignment. Lint, TypeScript, optimized Next build and local database verification passed (182 migrations, 253 private RLS tables and 823 function boundaries). This is not a full hosted acceptance run.

**To release this candidate.** Review the complete diff, including the existing uncommitted weekly and dashboard work. Pin the exact candidate, run CI, rehearse `20261212001500_owner_marketing_limits.sql` against the intended pilot with rollback, apply and verify, deploy the matching web revision, then test signed-in owner, restricted staff, tutor and learner paths. Repeat the gated procedure for production. Do not re-import the already verified batch or enter synthetic budgets in the owner’s account. Keep the prior web revision available; use forward database fixes rather than destructive resets.

**Acceptance before retiring Excel.** Reconcile owner totals against the pinned reviewed source; inspect a dated session, an undated row, a package, an instructor and an expense from their normal screens. Confirm the 70 warnings have explicit owners rather than fabricated fixes. Verify customer/tutor scope with authorized accounts. Obtain business approval for any previously implicit Settings/Lists defaults, unresolved identities and opening transactions. Provider readiness, historical arithmetic and accounting settlement are three separate sign-offs.

## 11. Code and evidence index
| For this question | Start here |
|---|---|
| Which facts are required and which policies need approval? | `docs/00-contract-spine.md`; `docs/01-product-spec.md`; `docs/02-business-rules.md` |
| Who enforces a write and who can read the result? | `docs/03-architecture.md`; `docs/05-api-contracts.md`; `docs/06-security-integrations.md`; `src/server/auth.ts` |
| How do I audit the workbook? | `tools/extract-workflow.py`; `src/modules/workflow-import`; `docs/OPERATIONAL-DATA-PLAN.md`; `docs/WORKFLOW-PARITY-DEC11.md`; `docs/WORKBOOK-WEBSITE-ROUTES.md` |
| Which screens implement the recent changes? | `src/app/admin/finance`; `src/components/workflow-import/marketing-budget.tsx`; `src/components/booking/staff-week.tsx`; `src/app/admin/catalog/page.tsx` |
| Which tests cross the database and browser boundaries? | `tests/integration/workflow-operations.test.ts`; `tests/integration/workbook-individual-journey.test.ts`; `tests/e2e/role-access.spec.ts`; `tests/e2e/analytics.spec.ts`; `tests/e2e/tutor-calendar-multi-instructor.spec.ts` |
| What must an operator verify? | `docs/DEPLOYMENT.md`; `docs/IMPLEMENTATION-STATUS.md`; `src/worker/handlers.ts`; versioned SQL under `supabase/migrations` |
