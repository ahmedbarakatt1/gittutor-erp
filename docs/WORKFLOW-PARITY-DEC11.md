# December 11 workbook: what the production import covers

The owner archive contains 281 records, not 281 new transactions. A fresh read-only database connection verified both payloads and the 281 displayed-row projections of batch `a06207b2-a361-4614-8e28-afa08609a350`. This report contains no names, contact details or amounts. The signed-in production browser and full functional equivalence have **not** been verified.

| Worksheet | What was checked | Limit for operational use |
|---|---|---|
| Weekly View | Derived from sessions; the workbook supports a reference week, canceled/rescheduled toggle, sent status, conflicts and actions. The site's tutor calendar queries assigned occurrences by Cairo week. | Imported history does not create occurrences. The tutor calendar is not a replacement for the workbook's staff-wide weekly action list. |
| Sessions | 210 source rows, A:AH, with source flags and derived UTC instants. Owner history has schedule and payment fields. | A historical booking, completion or payment label is not a new booking, attendance record or settlement. |
| Dashboard | 24 numeric cached totals/action counters plus a separate Settings opening-balance observation. Six aggregate relationships reconciled against the reviewed data in minor units: bank total, balance after obligations, total net revenue, marketing spend, profit after marketing and receivables. | These checks reconcile the source snapshot, not every live calculation. Detailed breakdowns outside the selected cells, drilldowns and recalculation after editing have not been established equivalent. |
| Packages | 18 source rows, A:AM; site chart classifies reported progress. | Imported counts do not authorize spendable credits or establish missing dates. |
| Marketing | 8 source rows, A:F. Column H is guidance. Paid/pending expense sums from these rows matched the cached budget amounts in all four categories (8 comparisons). | The sheet labels row 2 an example. Inclusion in the faithful historical calculation is not authority to post that expense. |
| Marketing Budget | Four categories; source formulas distinguish paid, pending, total spend, remaining and utilization. All four editable limit cells are blank in this upload. | Blank limits must not become approved zero budgets. The archive does not store an editable budget configuration. |
| Students Data | 7 profile rows, A:G. | Contacts remain unverified; no new customer grants. |
| Instructors Data | 12 rows, A:E, including private rate information. Column G contains instructions, not additional profiles. | The instructions describe retroactive rate changes and a limited directory range. Do not rewrite settled payroll when a rate changes. Check each downstream lookup's range before relying on totals for every instructor. |
| Settings | Opening bank balance is archived as a reported observation; deposit defaults and directory-derived rate formulas are not imported as active policies. | Approve a version and effective date before applying a default to offers or bookings. |
| Lists | The workbook has both literal and formula-driven lookup lists. Imported course observations are deduplicated from the session course field. | Unused lookup options are not necessarily represented in the site catalog. |
| Sheet2 | 1 distribution row, A:D. | A reported distribution is not proof of a settled transfer. |

## Verification boundary

- Sources: `tools/extract-workflow.py` (`TABLE_SPECS`, `extract_balances`), `src/components/booking/teaching-calendar.tsx`, `src/components/workflow-import/record-insights.ts`, `src/modules/workflow-import/operational-model.ts`, and local comparisons of original formula/cached workbooks to the pinned reviewed payload. The original workbook wasn't recalculated or modified.
- Four focused Vitest files passed 21/21: `workflow-import`, `workflow-operations`, `workflow-operations-ui`, and `workbook-workspace-access`. These use synthetic inputs. They do not establish a production browser session or prove spreadsheet-wide numerical parity.
- Before retiring the workbook, verify the staff-wide week and action filters, all detailed dashboard breakdowns and a budget edit with paid and pending expenses in the intended site environment. Review the 70 source-flagged rows separately; do not grant account access by contact/name alone.
