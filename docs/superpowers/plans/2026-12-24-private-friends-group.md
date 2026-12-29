# Private Group For Friends Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Staff create a private group of 2 to 4 friends from a tutoring request; each pays their own deposit; unpaid seats are followed up, never cancelled automatically.

**Architecture:** One migration adds `app_private.private_groups` and patches the existing seat, listing and confirmation functions for occurrences in that table. New RPCs sit behind `/api/v1/private-groups`. Money, receipts, quotes and confirmation are the existing paths.

**Tech Stack:** PostgreSQL (Supabase local), Next.js 16 route handlers, zod, React, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-24-private-friends-group-design.md`

## Global Constraints

- Group size 2 to 4; learner count equals the offer's `target_tier`; per-learner price comes from the offer's pricing (575/550/500 for real terms).
- No new payment, receipt or deposit logic. Deposit = policy `deposit_basis_points` (synthetic 5000).
- Held seats and quotes of a private group expire at the session start; the confirmation deadline equals the start.
- Passing `payment_due_at` changes nothing by itself.
- Customer responses add only `payment_due_at`. Staff responses carry no tutor fee or margin.
- Create: admin or customer service. Extend date: admin or customer service. Release a seat and cancel the group: admin.
- Patches to existing functions are guarded: the migration fails if the expected source text is not found the expected number of times.
- Tests run only in the disposable copy `.local/qa-group-1224` (stack `GTgroup1224`).

## Review Focus

- A friend whose receipt is waiting for review is shown as such, and the group cannot be cancelled directly (Task 2).
- The tutor fee is approved after everyone has paid: the group still confirms (Task 2).
- A reschedule of the group does not leave seats expiring at the old start (Task 3).
- The same request cannot get a second live private group (Task 1).
- A removed friend: the others can reach a confirmed smaller group through the existing change flow (Task 3).

---

### Task 1: Create a private group and keep outsiders out

**Files:**
- Create: `supabase/migrations/20261224000200_private_friend_groups.sql`
- Create: `tests/helpers/private-groups.ts`, `tests/integration/private-groups.test.ts`

**Interfaces:**
- Produces: `api.create_private_group(p_request_id uuid, p_offer_id uuid, p_tutor_id uuid, p_start_at timestamptz, p_end_at timestamptz, p_learner_ids uuid[], p_payment_due_at timestamptz, p_idempotency_key text)` returning `{command_id, resource_id, version, occurrence_id, enrollment_ids}`; table `app_private.private_groups`; `app_private.is_private_group(uuid)`; `app_private.booking_insert_occurrence(jsonb)`.
- Test helper: `privateGroupFixture()` = `paymentFixture({isolatedLearners:true})` plus `request(format)`, `create(overrides)`, `accept(index)`, `pay(index)`, `approveFee()`.

- [ ] **Step 1: Write failing tests**
  - `customer service creates a private group of three from a request`: 201; three held `ordinary` seats; `hold_expires_at`, quote `expires_at` and `confirmation_deadline_at` equal `start_at`; request `matched` to it; one `enrollment_held` event per seat; same key returns the same result.
  - `a learner cannot create a private group`: `FORBIDDEN`.
  - `group size, request learner and payment date are enforced`: two learners on a group3 offer `CAPACITY_CONFLICT`; missing request learner `VALIDATION_ERROR`; due date in the past or at start `INVALID_TIME`; a second group for the same request `STATE_CONFLICT`; nothing is created by a failed call.
  - `a private group is invisible and closed to outsiders`: absent from `list_offer_occurrences`; `reserve_enrollment` and `join_waitlist` `NOT_FOUND`; another learner's request has no match for it; `booking_available_seats` 0.
- [ ] **Step 2: Run** `node ../../node_modules/vitest/vitest.mjs run tests/integration/private-groups.test.ts` in the copy. Expected: FAIL, `create_private_group` does not exist.
- [ ] **Step 3: Write the migration** (table with RLS, helper, deadline trigger, extracted occurrence insert, `create_private_group`, patches to `booking_new_hold`, `booking_command_before_financial_entry`, `booking_available_seats`, `booking_occurrence_dto`, `booking_read`, `booking_public_offer_dto`, `catalog_read_page`).
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(booking): let staff create a private group for friends`.

### Task 2: Pay, confirm, follow up, extend and cancel

**Files:**
- Modify: the migration and test file of Task 1.

**Interfaces:**
- Produces: `api.list_private_groups(p_cursor uuid, p_limit integer)` returning `{items:[{occurrence_id, version, request_id, subject, tutor_name, start_at, end_at, group_size, payment_due_at, overdue, fee_approved, change_pending, seats:[{enrollment_id, version, learner_id, display_name, state, accepted, deposit_paid, receipt_pending, price_minor, required_minor}]}], next_cursor}`; `api.extend_private_group_payment(p_occurrence_id, p_payment_due_at, p_expected_version, p_idempotency_key)`; `api.cancel_private_group(p_occurrence_id, p_reason, p_expected_version, p_idempotency_key)`; `api.get_private_group_options()` returning `{offers:[{offer_id, subject_id, subject, group_size, duration_minutes, price_minor}], tutors:[{tutor_id, display_name, subject_ids}]}`; `api.find_private_group_learners(p_email text)` returning `{items:[{learner_id, display_name}]}`; customer enrollment field `payment_due_at`.

- [ ] **Step 1: Write failing tests**
  - `each friend accepts and pays, and the group confirms` (fee approved first): after the third deposit the occurrence is `confirmed`.
  - `approving the tutor fee last confirms a fully paid group`.
  - `a passed payment date cancels nothing and shows on the staff list`: due in 2 seconds; after 3 seconds seats are still `held`, `overdue` is true, `deposit_paid` matches what was paid, `receipt_pending` is true for a submitted receipt; the payload has no `fee_minor`.
  - `staff extend the date`: customer service succeeds; stale version `VERSION_CONFLICT`; date after start `INVALID_TIME`.
  - `an admin cancels an unpaid group`: seats `cancelled`, charges net 0, occurrence `cancelled`, request `reviewing`; customer service `FORBIDDEN`; with money held `CONSENT_REQUIRED` and nothing changes; with a receipt waiting `STATE_CONFLICT`.
  - `customers see their own payment date and nothing about friends`: `payment_due_at` present for a private seat, absent otherwise.
  - `staff find a friend by exact email`: learner's email and guardian's email return the learners; a partial email returns nothing; a learner is `FORBIDDEN`.
- [ ] **Step 2: Run** the test file. Expected: FAIL on the missing functions.
- [ ] **Step 3: Add** the five functions, the `booking_enrollment_dto` patch and the fee-last confirmation patch to the migration.
- [ ] **Step 4: Run** the test file. Expected: PASS.
- [ ] **Step 5: Commit** `feat(booking): follow up unpaid friends and confirm paid groups`.

### Task 3: Group change and reschedule

**Files:**
- Modify: the migration and test file of Task 1.

- [ ] **Step 1: Write failing tests**
  - `an unpaid friend is released and the others confirm a group of two`: `cancel_enrollment`, amendment fee for tier 2, `propose_group_amendment` with `target_tier` 2 and no adds or removes, two learners and the tutor accept, each pays the difference, `commit_group_amendment`; occurrence `confirmed`, `target_tier` 2, price 57500 each in synthetic pricing for two.
  - `a rescheduled private group keeps its seats until the new start`: reschedule proposal accepted and approved, then `reschedule_occurrence`; deadline, holds and quotes equal the new start.
  - `nobody can transfer into a private group`: `create_operation_proposal` with it as destination `NOT_FOUND`.
- [ ] **Step 2: Run** the test file. Expected: the reschedule and transfer tests FAIL.
- [ ] **Step 3: Patch** `booking_proposal_command_before_financial_entry` (destination filter, reschedule quote and hold expiry).
- [ ] **Step 4: Run** the test file. Expected: PASS.
- [ ] **Step 5: Commit** `fix(booking): keep private group seats through a reschedule`.

### Task 4: API

**Files:**
- Create: `src/modules/private-groups/commands.ts`, `src/modules/private-groups/queries.ts`, `src/app/api/v1/private-groups/[[...path]]/route.ts`
- Modify: `src/modules/booking/queries.ts` (`payment_due_at` optional on `customerEnrollmentSchema`)
- Test: `tests/unit/private-group-contracts.test.ts`

**Interfaces:**
- Produces: `invokePrivateGroupCommand(client, name, args)`, `listPrivateGroups(client, options)`, `getPrivateGroupOptions(client)`, `findPrivateGroupLearners(client, email)`, types `PrivateGroup`, `PrivateGroupOptions`; routes `GET private-groups`, `GET private-groups/options`, `POST private-groups`, `POST private-groups/find-learners`, `POST private-groups/{id}/payment-due`, `POST private-groups/{id}/cancel`.

- [ ] **Step 1: Write failing tests**: commands reject one learner, five learners, duplicate learners and unknown fields; database errors outside the safe list become `DEPENDENCY_UNAVAILABLE`; the list schema rejects a payload with `fee_minor`.
- [ ] **Step 2: Run** `node node_modules/vitest/vitest.mjs run tests/unit/private-group-contracts.test.ts`. Expected: FAIL, module missing.
- [ ] **Step 3: Write** the module and route. The email lookup is a POST so addresses do not enter URLs.
- [ ] **Step 4: Run** the same command and `tsc --noEmit`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(api): private group endpoints`.

### Task 5: Screens

**Files:**
- Create: `src/components/private-groups/create-private-group.tsx`, `src/components/private-groups/follow-up.tsx`, `src/app/admin/private-groups/page.tsx`, `src/app/service/private-groups/page.tsx`
- Modify: `src/components/requests/workspace.tsx`, `src/components/booking/customer-bookings.tsx`, portal navigation, Arabic locale files.

- [ ] **Step 1:** Create form on the staff request detail (group or undecided request): subject and size, tutor, date and time (Cairo), friends by email with the request learner fixed, payment date.
- [ ] **Step 2:** Follow-up list in both portals: per friend accepted / paid / receipt waiting / late; extend date; admin only: release an unpaid seat, cancel the group, open the session.
- [ ] **Step 3:** Customer booking shows "pay the deposit before" instead of the hold countdown when `payment_due_at` is present.
- [ ] **Step 4:** English and Arabic wording; run unit tests and lint. Expected: PASS.
- [ ] **Step 5: Commit** `feat(ui): private group screens`.

### Task 6: Walkthrough, documentation and full checks

**Files:**
- Modify: `docs/02-business-rules.md`, `docs/05-api-contracts.md`, `docs/IMPLEMENTATION-STATUS.md`

- [ ] **Step 1:** In the built-in browser on the copy: guardian asks for a group, staff create it, a friend accepts, the list shows who has not paid, staff extend.
- [ ] **Step 2:** Fresh database reset, all migrations and seed in the copy.
- [ ] **Step 3:** lint, `tsc --noEmit`, unit, integration, build, `tools/db-verify.ts`. Expected: no failures.
- [ ] **Step 4:** Update the three documents with the rules, routes and results.
- [ ] **Step 5: Commit** `docs: record the private group for friends`.
