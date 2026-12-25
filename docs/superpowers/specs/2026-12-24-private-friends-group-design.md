# Private group for friends who come together

Approved by the owner on 24 December 2026 (groups only; individual sessions are unchanged).

## Why

Groups are friends who arrive together under an agreement with staff. Git Tutor does not assemble open groups. A guardian books and asks for a group; staff contact them, create the group, and ask each friend for a deposit and a confirmation. A friend who has not paid is followed up by staff. Nothing is cancelled automatically.

## Goals

- Staff create a private group of 2 to 4 learners from a tutoring request.
- Each learner (or their guardian) accepts their own quote and pays their own deposit.
- The group confirms itself once every learner has accepted and paid and the tutor fee is approved.
- A missed payment date puts the learner on a staff follow-up list. Staff decide: give more time, remove the learner, or cancel the group.

## Non-goals and anti-goals

- No open enrollment, no waitlist and no public listing for a private group.
- No new payment, receipt or deposit logic.
- No automatic cancellation or seat release when the payment date passes.
- No automated reminders, and no single payment covering several learners.

## Approaches considered

1. **Mark a normal group session as private and reuse seats, quotes, deposits and confirmation (chosen).** A small record holds the request and the payment date. The risky money paths stay as they are.
2. A separate group-request workflow with its own payments. Rejected: it duplicates ledger rules that already work.
3. Add friends through the existing group-change proposal. Rejected: it needs an existing session with seats, the proposal expires within the acceptance window, and added seats expire with it.

## Rules

### Creation

- Actor: admin or customer service, from a submitted, reviewing, needs-information or matched request that is not already confirmed.
- 2 to 4 distinct active learners; the count equals the offer's group size; the request's own learner is one of them.
- The payment date is after now and before the session start.
- The session passes the same tutor, subject, availability and lead-time checks as any admin-scheduled session.
- One command creates the session, the held seats and quotes, the request match and one booking notice per learner. A failure creates nothing.
- A request whose current match is a private group that is still forming with seats cannot get a second one.

### Seats and confirmation

- Held seats and their quotes stay valid until the session starts, not for the usual hold minutes.
- The confirmation deadline of a private group is its start time, also after a reschedule.
- Confirmation uses the existing rule. Approving the tutor fee last also confirms a fully paid group.
- If the session start arrives first, the usual hold expiry applies: the session can no longer be confirmed.

### Privacy and access

- Public and student session lists never show a private group. Reserving, joining the waitlist and transferring into it are refused as "not found". Request matching offers it only to a learner who already has a seat.
- Staff find a learner by the exact verified email of the learner or of a guardian with booking access. Customer service does not get a browsable learner list.
- Customer responses add only `payment_due_at`. Staff follow-up responses carry no tutor fee or margin.

### Follow-up

- The list shows every forming private group with, per seat: accepted, deposit paid, receipt waiting for review, and whether the payment date has passed. It shows whether the tutor fee is approved.
- Extend the payment date: admin or customer service.
- Remove an unpaid learner: admin, with the existing seat cancellation. The others then need the existing group change (the price per learner rises, for example EGP 550 to 575 when three become two; the remaining learners and the tutor accept, and pay the difference).
- Cancel the group: admin. Allowed directly only while no money is held for it; the seats are released and the request returns to review. With money held, the existing reviewed cancellation applies. A receipt waiting for review blocks the direct cancel.

## Surfaces

- Request detail (staff): "Create private group" for a group or undecided request.
- New follow-up page in the admin and customer service portals.
- Customer booking: "pay the deposit before <date>" replaces the hold countdown.

## Left to the implementation

Function, table and route names, the layout of the two staff screens, and English and Arabic wording.

## Open owner decisions

The real deposit percentage and policy values are still drafts; local tests use the synthetic 50%.
