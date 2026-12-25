# Lesson links — no organizer setup required

The assigned instructor saves, replaces or removes one HTTPS link per lesson. The portal checks the current assignment or the learner’s own confirmed seat again on Join. No Calendar OAuth, event synchronization or automatic room creation. A copied link remains under the external host’s control.

1. Open the lesson in the tutor’s Cairo schedule, paste a complete HTTPS URL without embedded credentials and select **Save session link**. To withdraw it, select **Remove link**.
2. A confirmed learner opens their booking and selects **Join session**. The portal rechecks access before opening the external site in the same tab. Guardians, staff and unrelated users do not receive the join URL.
3. For a tutor change, the new instructor supplies a fresh link. If someone already copied a URL, rotate or restrict the room on the external service too.

## Upgrading an existing installation

Drain legacy workers before applying `20261220000200_manual_session_links.sql` and releasing the paired web/worker version. Review upcoming lessons with instructors; auto-generated links are not reused. Retire obsolete Calendar grants at the provider separately. Do not revoke unrelated Drive access or delete historical audit records. This supersedes the former organizer pilot and setup checklist.
