# Environment setup and release readiness

## Repository bootstrap

Task T01 owns the concrete application bootstrap. Codex inspects the existing repository first, then records the selected versions and paths. A new project uses the default stack in the architecture document and one package manager, with a committed lockfile.

Choose a supported Node.js LTS compatible with the selected Next.js version. Pin the runtime in the repository and CI configuration. The current Next.js installation guide documents the framework requirements and initial project options. [Next.js installation](https://nextjs.org/docs/app/getting-started/installation)

Discover the installed Supabase CLI version and command help before writing scripts. Supabase CLI v3 changed local and hosted command targeting, so use the selected version's documented flags consistently in development and CI. Record the version with the bootstrap evidence. [Supabase CLI v3](https://supabase.com/changelog/supabase-cli-v3)

## Required project commands

T01 establishes these package scripts, adapting their implementation to the existing repository when necessary.

| Command | Required behavior |
|---|---|
| `pnpm dev` | Start the web application |
| `pnpm worker:dev` | Start the durable local worker |
| `pnpm lint` | Lint the changed application and shared contracts |
| `pnpm typecheck` | Check TypeScript without emitting application code |
| `pnpm test:unit` | Run pure domain and projection tests |
| `pnpm test:integration` | Run tests against a disposable real PostgreSQL/Supabase environment |
| `pnpm test:e2e` | Run Playwright against the configured local application |
| `pnpm build` | Build the production application |
| `pnpm db:verify` | Validate migrations, constraints, exposed schemas and function grants |
| `pnpm seed:synthetic` | Populate deterministic development users and scenarios in an isolated environment |
| `pnpm check` | Run lint, types and the appropriate automated test suites |

The commands above describe the implementation target. This handoff includes a separate Python pack validator. Application scripts are delivered by the implementation tasks.

## Configuration

Copy the keys from `.env.example` into the local development environment. Supply values through the platform's secret manager for hosted environments. The two `NEXT_PUBLIC_` fields are the public Supabase URL and publishable key. Privileged keys, OAuth tokens, payout destination encryption and worker connections stay on server-side paths.

### Local providers

Fake adapters return deterministic provider identifiers, pending/success/failure sequences and callback replays. The development UI labels simulated delivery states. Unit tests use pure domain fixtures. Integration tests persist real records while substituting provider network boundaries.

The file-scan fake is confined to isolated tests and development. Live upload access depends on the configured scanning result. Production configuration validation reports a missing required live adapter as a readiness error.

### Live dependency checklist

| Dependency | Required input | Verification |
|---|---|---|
| Supabase | Project, Auth settings, publishable key, private server access, private buckets and allowed schemas | Separate student, guardian, tutor, CS and admin authorization tests |
| Incoming payments | Approved InstaPay destination, approved Vodafone Cash destination, responsible statement-verification staff | Match a controlled settled transfer, preserve evidence and reconcile allocations |
| Session links | Assigned instructor pastes an HTTPS URL | Verify save, join, removal, reassignment and denial after withdrawal; no provider pilot |
| Email | Verified sending identity, chosen SES region and approved event destination | Deliver to controlled test recipients and process authenticated delivery/bounce events |
| WhatsApp | Business account, phone number, access token, webhook verification and approved templates | Inbound event, FAQ response, human handoff, service-window restriction and eligible template |
| File scanning | Reachable private scanner and allowed content policy | Safe fixture allowed, malicious or unsupported fixture quarantined |
| Recovery | Database backup, object storage recovery plan and job replay procedure | Restore isolated data and files, then reconcile financial and delivery records |

The payment design starts with manually verified receiving-account evidence. A future provider API is integrated through the reconciliation adapter after its actual access and settlement semantics are established.

## Development and staging

Use dedicated test accounts and synthetic data. Seed operations verify the target environment before changing records. Tests isolate their data and concurrent sessions. The staging environment has its own credentials, receiving destinations where appropriate, sender configuration and callback URLs.

The local migration wrapper preserves immutable historical fixtures when policy validation evolves. Only a verified empty, loopback Supabase project with the persisted disposable marker may claim the initial historical-seed stage. It applies migrations through `20261111123430`, seeds original identity/catalog records through genuine administrative RPCs, saves completion of that stage, and then appends later migrations. Retries use the protected fixture registry claim; an unknown or inconsistent stage fails. Existing projects are never reset or downgraded. Production migration execution remains fixture-free. The full fresh-stack rehearsal is tracked separately from guard tests and existing-project append verification in `IMPLEMENTATION-STATUS.md`.

Provider network timeouts are tested separately from business transaction failure. A repeated provider callback updates the same logical operation. A worker restart resumes persisted jobs without repeating a financial posting.

## Deployment topology

Deploy the Next.js application to a supported web host. Deploy the Node.js worker to a runtime that supports the required background lifetime and restart behavior. Supabase hosts Auth, PostgreSQL and private object storage. A web request schedules durable work and returns its saved state.

CI runs the required static, unit, real-database and browser checks before staging deployment. Database changes use reviewed additive migrations with a rehearsed recovery path. Record any existing data compatibility or backfill separately from the application deployment.

## Operational visibility

Expose dashboards and alerts for the oldest payment case, unallocated settled funds, unresolved payout outcomes, missing instructor links near class time, failed scans, stale outbox jobs, bounced critical email, unassigned human support and financial reconciliation differences.

Each job, command, provider operation and audit event shares an appropriate correlation identifier. Logs redact raw receipts, tokens, financial destinations and private study material. The retention policy identifies the owner, duration and authorized deletion/archive path for each record class.

## Recovery objectives

Use an initial staging rehearsal target of recovery within four hours and a data-loss window no greater than the configured backup interval. The owner selects the production RTO and RPO before release based on the actual hosting plan. The release record states the chosen values and measured recovery result.

The rehearsal restores database state and the associated private objects, validates referential integrity, resumes provider reconciliation and outbox processing, and compares seats, package entitlement, allocations and payouts against the pre-recovery controls.

## Release evidence

`docs/IMPLEMENTATION-STATUS.md` contains the task checklist and exact verification commands. The implementation agent also creates `docs/RELEASE-READINESS.md` with the current commit, environment, approved policy versions, provider states, unresolved issues and test evidence.

The live release requires complete offer terms, approved receiving accounts, working identity scopes, reconciled financial fixtures, a real private/group pilot, critical notification delivery, file-access checks and a successful recovery rehearsal.

### Production activation

Configuration preflight is not approval. `APP_ENV=production` requires independent release-authority sign-off before web startup or worker activation. The request proxy rechecks it on matched routes (503, no-store on rejection), the daemon before each batch, and the scheduled worker when constructing handlers. Development and test retain their existing isolated behavior. Staging is for authorized controlled pilots, not public production traffic. Do not point a non-production environment at production services.

1. Build from a reviewed revision. In protected CI, validate the actual catalogue and required evidence for that build, including every P0 ID exactly once, the correct target, migrations, controlled provider checks and the operational checklist above. Require no skipped, failed, incomplete or blocked P0 rows. **Do not sign the current local results.** A successful `validate-evidence` or a config-only preflight is not a sufficient condition.
2. Archive the verified report and redacted pilot evidence. The trusted issuer, outside the application, signs the exact UTF-8 JSON bytes (Ed25519, no added newline) matching the strict schema in `src/server/release-approval.ts`. Use `version: 1`, `environment: production`, exact 40-character Git `commit`, `issued_at_ms` and `expires_at_ms` (UTC epoch milliseconds), normalized `app` and `database` (public Supabase URL, not a connection string). Bind `adapters` to all configured provider modes plus `request_drive` (`google` or `disabled`). `release` requires `status: passed`, the report `sha256`, the pinned `required` and `passed` counts and `p0_sha256` of sorted P0 IDs joined by one LF with no trailing LF. An intentional scope change requires reviewing this pin and rerunning the matching catalogue test.
3. `pilots` holds lowercase SHA-256 references for `email`, `file_scan`, plus `whatsapp` for Cloud and `request_drive` for Google Drive. The issuer must inspect the underlying evidence. Runtime verifies the attestation and its scope, not the external archive or a live provider. Never reuse test keys or put a private signing key on the server.
4. Pin `RELEASE_APPROVAL_PUBLIC_KEY` (base64 DER SPKI) independently in trusted deployment settings. Supply `RELEASE_APPROVAL` (base64 payload), `RELEASE_APPROVAL_SIGNATURE` (base64 signature) and the trusted build revision (`VERCEL_GIT_COMMIT_SHA` or otherwise `RELEASE_COMMIT`) on both web and worker. A missing, invalid, expired or mismatched approval keeps production closed. Arrange renewal before expiry and restart with the approved bundle; roll back only to a separately authorized release. No deployment configuration is changed by these local tests.

### Evidence for the offline signer

Run `tools/evidence/record-p0.ts` (recovery, domain and browser) and `tools/evidence/record-financial.mjs` for the same reviewed commit in protected CI. Use fresh clean checkouts and isolated synthetic databases. Archive each run outside the checkout before running another recorder. Check every stage and every result, including repeated cases such as GT-1317. Conflicting observations block approval; never select just the passing copy.

Copy the four reviewed artifacts into `docs/evidence/acceptance/` under their original run UUIDs in the verification workspace. Assemble an **unsigned** report from the root, using a new output path:

```text
pnpm exec tsx tools/evidence/assemble-release.ts <40-hex-commit> <new-report.json> <recovery-uuid> <domain-uuid> <browser-uuid> <financial-uuid>
```

The assembler checks membership (2 recovery, 92 domain, 7 browser and 4 financial), common migration and commit, and both GT-1317 observations. The financial observation supplies that one shared row in the 104-case report; the report identifies all four inputs. A rejected run requires new evidence, not changes to the original file. Keep the report outside source control.

Give `tools/release-approval-sign.ts sign` an external acceptance manifest with `--report`, not a CI summary or the historical catalogue. Use the catalogue format and include each P0 ID exactly once with its required primary and supporting layers. Keep referenced test files and immutable artifacts at their recorded paths under the reviewed project root. Each referenced P0 run must record `clean_worktree: true`, have no non-passing sibling results and match `--commit`. Do not retrofit clean flags onto old reports. The signer hashes the manifest bytes it validated. The issuer still has to authenticate the CI source, review the target and confirm that the pilot records are genuine.

Supply nonempty, redacted pilot files via `--email-evidence` and `--scan-evidence`. Also supply `--whatsapp-evidence` for Cloud and `--drive-evidence` for Google Drive. Neither is needed for manual WhatsApp with Drive disabled. No Google Calendar account or meeting provider integration is required. The offline approval lasts 72 hours by default; keep `--hours` between 1 and 168.

## Documentation references

Use the current official documentation when implementing each adapter or framework boundary.

- [Codex CLI](https://learn.chatgpt.com/docs/codex/cli)
- [Codex repository instructions](https://learn.chatgpt.com/docs/agent-configuration/agents-md)
- [Supabase changelog](https://supabase.com/changelog.md)
- [Supabase API security](https://supabase.com/docs/guides/api/securing-your-api)
- [Supabase SSR clients](https://supabase.com/docs/guides/auth/server-side/creating-a-client)
- [WhatsApp Business Messaging Policy](https://whatsappbusiness.com/policy/)
