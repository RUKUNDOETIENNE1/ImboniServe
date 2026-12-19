# Final Independent Candidate Validation — Phase 2

**Date:** 2026-12-15
**Candidate worktree:** `D:\Dev\ImboniResto__release-rc`
**Branch:** `release/canonical-rc-2026-12-09`
**HEAD / base:** `dc3d4f42b281605bd8416b5f85a5bdf632ece45f` (`origin/main`). 127 uncommitted entries, 0 staged, 0 commits.
**Scope:** validation only. Nothing was staged, committed, pushed, merged, migrated, provisioned or deployed. Production was accessed read-only.

---

## 0. Verdict

**NOT RELEASE-READY AS-IS.** There are two open items:

| # | Item | Result | Blocking? |
|---|---|---|---|
| 1 | Migration inventory | **PASS.** 42 directories: 41 byte-match prod checksums, 1 pending (`isPlatformAdmin`). Prod has no `isPlatformAdmin` column, constraint or index. | No |
| 2 | Application tests vs. baseline | **PASS.** 0 new failures. The 18 failing suites are a strict subset of baseline's 19. 1 baseline failure fixed. | No |
| 3 | Clean-install production build | **INCOMPLETE.** `npm ci`, `prisma validate` and `prisma generate` pass. `next build` compiled successfully, then the host ran out of memory. | **Yes.** Re-run on a host with more memory. |
| 4 | Station heart-pulse file | **REGRESSION FOUND.** The KDS live per-item update stops working (event renamed, payload wrapped in an envelope, no client change). | **Yes.** Founder decision needed (§4.5). |

---

## 1. Migration inventory and reconciliation (P0)

### 1.1 Resolving the "55 directories" figure

The Phase 1 report's "55" counted **every entry** in `prisma/migrations/`, files included. The real breakdown:

- **42 directories.** Each contains `migration.sql`. Prisma tracks only these.
- **12 loose `.sql` files.** These are manual or legacy scripts at the top level of `prisma/migrations/`. Prisma ignores them (`migrate deploy`/`status` only read `<dir>/migration.sql`).
- **1 `migration_lock.toml`.** Provider lock, not a migration.

42 + 12 + 1 = 55. No entry was unaccounted for.

### 1.2 Per-directory reconciliation

- **SHA-256:** computed over the raw bytes of each `migration.sql`. Prisma's checksum is the SHA-256 of the same bytes, so a match means Prisma sees no drift.
- **Prod data:** read-only `SELECT` from `_prisma_migrations` on production project `dkhnocretmzpskadqhlq`.

| # | Directory | migration.sql | SHA-256 (candidate) | Prod checksum | Prod status | Pending? |
|---|---|---|---|---|---|---|
| 1 | `20260204194929_unlimited_users_and_whatsapp_policy` | yes | `7d04de786a844455…` | `7d04de786a844455…` | applied, steps=0, rolled_back=false | no |
| 2 | `20260207_supplier_marketplace` | yes | `efe86a6f90478a88…` | `efe86a6f90478a88…` | applied, steps=0, rolled_back=false | no |
| 3 | `20260208_ai_features` | yes | `55c23b0ce6449de9…` | `55c23b0ce6449de9…` | applied, steps=0, rolled_back=false | no |
| 4 | `20260304_audit-log` | yes | `1f24958817e3dcc2…` | `1f24958817e3dcc2…` | applied, steps=0, rolled_back=false | no |
| 5 | `20260304_trial-eligibility` | yes | `e3b0c44298fc1c14…` | `e3b0c44298fc1c14…` | applied, steps=0, rolled_back=false | no |
| 6 | `20260324075113_add_smart_menu_intelligence` | yes | `30d8d2ca0ff0a50e…` | `30d8d2ca0ff0a50e…` | applied, steps=0, rolled_back=false | no |
| 7 | `20260324083537_add_kitchen_execution_and_group_ordering` | yes | `f524d68d9a713341…` | `f524d68d9a713341…` | applied, steps=0, rolled_back=false | no |
| 8 | `20260325000000_phase2a_monetization` | yes | `e5a19effd6e3b39e…` | `e5a19effd6e3b39e…` | applied, steps=0, rolled_back=false | no |
| 9 | `20260405_business_scans` | yes | `509dbfe0fd10ad80…` | `509dbfe0fd10ad80…` | applied, steps=0, rolled_back=false | no |
| 10 | `20260501000000_tap_and_leave_system` | yes | `b77c749085c68be1…` | `b77c749085c68be1…` | applied, steps=0, rolled_back=false | no |
| 11 | `20260501155000_staff_management_system` | yes | `dd1b62b7a25c31a3…` | `dd1b62b7a25c31a3…` | applied, steps=0, rolled_back=false | no |
| 12 | `20260601081228_billing_ledger` | yes | `fca3e483c55e1a7a…` | `fca3e483c55e1a7a…` | applied, steps=0, rolled_back=false | no |
| 13 | `20260601175223_add_card_payment_method` | yes | `5e27b07e085b7bcc…` | `5e27b07e085b7bcc…` | applied, steps=0, rolled_back=false | no |
| 14 | `20260601181304_link_payment_to_marketplace_order` | yes | `670458fc31520ee7…` | `670458fc31520ee7…` | applied, steps=0, rolled_back=false | no |
| 15 | `20260601202002_financial_ledger_core` | yes | `e5f4531d7c8c2896…` | `e5f4531d7c8c2896…` | applied, steps=0, rolled_back=false | no |
| 16 | `20260614_pr01_die_database_foundation` | yes | `518cbd60708e7170…` | `518cbd60708e7170…` | applied, steps=0, rolled_back=false | no |
| 17 | `20260614b_pr02_extraction_layer` | yes | `825504b5bbe3f18b…` | `825504b5bbe3f18b…` | applied, steps=0, rolled_back=false | no |
| 18 | `20260616100000_block4d_procurement_reconciliation` | yes | `83e67100788eaac9…` | `83e67100788eaac9…` | applied, steps=0, rolled_back=false | no |
| 19 | `20260616120000_block4e_anomaly_confidence` | yes | `67364f6c5510e34b…` | `67364f6c5510e34b…` | applied, steps=0, rolled_back=false | no |
| 20 | `20260616130000_recreate_cost_anomaly_alert` | yes | `21b177c739a1ac73…` | `21b177c739a1ac73…` | applied, steps=0, rolled_back=false | no |
| 21 | `20260616140000_block4g_system_consolidation` | yes | `73b0dbcafb17f017…` | `73b0dbcafb17f017…` | applied, steps=0, rolled_back=false | no |
| 22 | `20260628000000_kitchen_consumption_phase0` | yes | `e0266ecf07f2189b…` | `e0266ecf07f2189b…` | applied, steps=0, rolled_back=false | no |
| 23 | `20260710000000_add_pending_token_to_user_login_otp` | yes | `98d77c23ae582475…` | `98d77c23ae582475…` | applied, steps=0, rolled_back=false | no |
| 24 | `20260714000000_intelligence_platform_schema` | yes | `21a1f67be44bedb8…` | `21a1f67be44bedb8…` | applied, steps=0, rolled_back=false | no |
| 25 | `20260726000000_schema_reconciliation_v1` | yes | `9428c9945380d3bb…` | `9428c9945380d3bb…` | applied, steps=0, rolled_back=false | no |
| 26 | `20260729150000_phase_1a_acquisition_attribution` | yes | `cd7981357990f1fd…` | `cd7981357990f1fd…` | applied, steps=0, rolled_back=false | no |
| 27 | `20260731050000_p0_consistency_remediation` | yes | `5a8595e27e32dc38…` | `5a8595e27e32dc38…` | applied, steps=0, rolled_back=false | no |
| 28 | `20260731090000_pp001_partnership_platform` | yes | `53bc60dcbb54c66f…` | `53bc60dcbb54c66f…` | applied, steps=0, rolled_back=false | no |
| 29 | `20260801000000_rc001_index_remediation` | yes | `11634b57bebee350…` | `11634b57bebee350…` | applied, steps=0, rolled_back=false | no |
| 30 | `20260812123706_add_service_promise_model` | yes | `a6480539a3f966a9…` | `a6480539a3f966a9…` | applied, steps=0, rolled_back=false | no |
| 31 | `20260812130000_mpca_001b_settlement_intelligence` | yes | `58a35539cbc71fba…` | `58a35539cbc71fba…` | applied, steps=0, rolled_back=false | no |
| 32 | `20260815100000_editorial_content_phase_a` | yes | `70add33bf3ef5296…` | `70add33bf3ef5296…` | applied, steps=0, rolled_back=false | no |
| 33 | `20260920130000_currency_bnr_phase3` | yes | `a13a61b0cdc9f3a4…` | `a13a61b0cdc9f3a4…` | applied, steps=0, rolled_back=false | no |
| 34 | `20260921120000_currency_bnr_phase4` | yes | `f62cf160c7f670c2…` | `f62cf160c7f670c2…` | applied, steps=0, rolled_back=false | no |
| 35 | `20260921170000_whatsapp_message_dedup` | yes | `efa503c59df48f7d…` | `efa503c59df48f7d…` | applied, steps=0, rolled_back=false | no |
| 36 | `20260922120000_sale_order_token_binding` | yes | `192ff4b97ae79b8c…` | `192ff4b97ae79b8c…` | applied, steps=0, rolled_back=false | no |
| 37 | `20260924100000_guardian_tables` | yes | `5e62d2665d6a2582…` | `5e62d2665d6a2582…` | applied, steps=0, rolled_back=false | no |
| 38 | `20261007000000_g2d1_marketer_commission_terms` | yes | `d8b6abbdb6c6206f…` | `d8b6abbdb6c6206f…` | applied, steps=1, rolled_back=false | no |
| 39 | `20261007120000_g2d2_commission_payment_linkage` | yes | `4ca414d47e0e0a88…` | `4ca414d47e0e0a88…` | applied, steps=1, rolled_back=false | no |
| 40 | `20261007130000_g2d3_refund_clawback` | yes | `5295944d40a86659…` | `5295944d40a86659…` | applied, steps=1, rolled_back=false | no |
| 41 | `20261008120000_dbe_experience_fields` | yes | `6f4781cfa8c9aeb9…` | `6f4781cfa8c9aeb9…` | applied, steps=0, rolled_back=false | no |
| 42 | `20261208120000_user_is_platform_admin` | yes | `fe8a1d298461068e…` | — | **not in prod** | **YES** |

**Totals:**
- 42 candidate directories.
- 41 match prod checksums exactly; 0 mismatches.
- 1 pending.
- 41 prod rows; 0 rows in prod without a candidate directory.
- 0 rolled back.

Of the 41 applied rows:
- **38 have `applied_steps_count=0`.** These were baselined via `migrate resolve --applied` (db-push history) rather than executed by `migrate deploy`.
- **3 have `steps=1`.** These are g2d1, g2d2 and g2d3, which were deployed normally.

Note: `20260304_trial-eligibility` has the SHA-256 of an empty file (`e3b0c442…`). Prod recorded the same empty checksum, so it is consistent, not drift.

**Result: Prisma will treat exactly one migration as pending**, `20261208120000_user_is_platform_admin`. This was derived independently from bytes and prod metadata; it was not assumed from the Phase 1 claim.

### 1.3 Loose files (not deployable migrations)

| File | Size | SHA-256 | Why not deployable |
|---|---|---|---|
| `20260216_raw_tables_business_migration.sql` | 852 B | `767e6e2e78dc2174…` | top-level file, not `<dir>/migration.sql` |
| `add_audit_log.sql` | 817 B | `d0aa122e645b6cfc…` | same |
| `add_business_approval.sql` | 1195 B | `abde358349672504…` | same |
| `add_qr_remote_order_support.sql` | 3169 B | `99463b77dddefb5f…` | same |
| `add_trial_eligibility.sql` | 1476 B | `546ca237d90a319f…` | same |
| `ai_credits_platform.sql` | 8167 B | `a523355834d5045f…` | same |
| `migrate_essentials_to_starter.sql` | 1758 B | `f797df5ef5eb99ec…` | same (data script) |
| `referral_system.sql` | 7144 B | `69ac2ba76350f9a2…` | same |
| `safe_business_constraints.sql` | 5020 B | `8075c0e6e5622497…` | same |
| `safe_business_migration.sql` | 11356 B | `89379164a286c362…` | same |
| `safe_business_migration_steps_1_4.sql` | 8552 B | `6b116fb1c31411e4…` | same |
| `service-intelligence-schema.sql` | 1886 B | `a0bd2f78517039a7…` | same |
| `migration_lock.toml` | 128 B | `74a9137885ce73d3…` | provider lock file |

All 13 are inherited unchanged from `dc3d4f4`; the candidate added none. They are historical manual scripts. Recommendation (non-blocking): move them out of `prisma/migrations/` in a later housekeeping change.

### 1.4 `isPlatformAdmin` migration vs. live production schema

Migration SQL (one statement):

```sql
ALTER TABLE "User" ADD COLUMN "isPlatformAdmin" BOOLEAN NOT NULL DEFAULT false;
```

It is additive, with a constant default, so it is metadata-only on PostgreSQL 11+ (no table rewrite). It adds no constraints and no indexes.

**Live read-only check, 2026-12-15T20:47:07Z, project `dkhnocretmzpskadqhlq`.** Every query ran inside `START TRANSACTION READ ONLY` with `transaction_read_only = on` verified first.

| Check | Result |
|---|---|
| `"User"` column count | 25 |
| Column matching `%platformadmin%` | **none** |
| Constraints referencing `isPlatformAdmin` | **none** |
| Indexes referencing `isPlatformAdmin` | **none** |
| `_prisma_migrations` row `%platform_admin%` | **none** |
| `_prisma_migrations` totals | 41 total / 41 applied / 0 rolled back |

**Conclusion:** neither the column nor any related object exists in production. The migration will apply cleanly as the single pending step. Nothing was executed or modified.

---

## 2. Application tests: candidate vs. baseline `dc3d4f4`

### 2.1 Method

- **Exact command** (identical in both trees):
  ```
  npx jest --testPathIgnorePatterns tests/integration tests/e2e --silent --json --outputFile=<out>.json
  ```
- **Runtime:** Node v20.19.4, npm 10.8.2.
- **Baseline tree:** pure detached worktree `D:\Dev\ImboniResto__baseline` @ `dc3d4f42b281…`, clean (0 changes). Both trees use the same `node_modules`, so dependencies are identical.
- **Runs:** candidate started 2026-12-15T17:32:24Z; baseline started 17:35:32Z.
- **Comparison:** done per suite and per test (`fullName` + status) from the JSON outputs, not from summary lines.
- **No tests were skipped, suppressed or edited** for this phase.

### 2.2 Results

| | Suites total | Suites passed | Suites failed | Tests total | Passed | Failed |
|---|---|---|---|---|---|---|
| **Candidate** | 114 | 96 | **18** | 3206 | 3135 | **71** |
| **Baseline `dc3d4f4`** | 107 | 88 | **19** | 2795 | 2720 | **75** |

Notes on the numbers:
- **Suite delta (+7):** all 7 are new candidate suites, all passing. They add 410 tests, 0 failures:

| New suite | Tests |
|---|---|
| `security/platform-admin-authorization` | 118 |
| `security/platform-route-coverage` | 96 |
| `security/staff-role-escalation` | 94 |
| `security/custom-role-permissions` | 45 |
| `security/staff-self-promotion-and-payload-shapes` | 27 |
| `security/platform-session-and-entitlement-boundary` | 25 |
| `reliability/close-day-tenant-scope` | 5 |

- **Security subset within the candidate run:** 21 suites, **619/619 pass**.
- **Phase 1 vs. now (3,227 → 3,206):** the drop is exactly the 21 tests of the removed DBE file (17 passed + 4 failed). This also explains Phase 1's 3,152 passing → 3,135 now, and 75 failing → 71.

### 2.3 Removed DBE test

`tests/experience/business-experience-config.test.ts` is **still absent**. There is no `tests/experience/` directory in the candidate, and it does not exist on baseline `dc3d4f4` either. It was a C-worktree file that asserted C's variant of `resolveExperienceAction`, which is incompatible with main's merged DBE. It was never part of the canonical test set, so its absence does not hide a baseline test.

### 2.4 Complete failure list (candidate)

All 18 failing suites appear in the baseline with **the same failing tests**: per-test diff gives 0 candidate-only failures and 0 baseline-only failures.

| Suite | Tests | Failed | First failure (identical on baseline) |
|---|---|---|---|
| `tests/accessibility/a11y.test.ts` | 0 | suite error | Playwright test run under Jest |
| `tests/api/founder-partner.test.ts` | 0 | suite error | `Cannot find module 'vitest'` |
| `tests/api/kitchen-sales.smoke.test.ts` | 0 | suite error | Jest unexpected token (transform) |
| `tests/api/seats-routes.smoke.test.ts` | 4 | 1 | status assertion (mock setup) |
| `tests/build/vercel-cron-hobby-compatibility.test.ts` | 66 | 3 | cron schedule policy `toMatch` |
| `tests/components/ceo-operating-center.test.tsx` | 83 | 1 | copy text "Restaurant ecosystem data unavailable" |
| `tests/components/cmo-operating-center.test.tsx` | 65 | 2 | copy text "Restaurant Growth (7d)" |
| `tests/components/coo-operating-center.test.tsx` | 63 | 1 | copy text "Restaurant operations data unavailable" |
| `tests/components/founder-portal.test.tsx` | 63 | 41 | `useLocale must be used within a LocaleProvider` |
| `tests/edge-cases/order-edge-cases.test.ts` | 18 | 7 | `rejects.toThrow()` expectations |
| `tests/edge-cases/seating-conflicts.test.ts` | 20 | 5 | "QR code mismatch" |
| `tests/formatDateTimeRW.test.ts` | 0 | suite error | Node-assert script, rw date format |
| `tests/scheduler/guardian-scheduler.test.ts` | 33 | 2 | deep-equality |
| `tests/service-replay/service-replay.test.ts` | 53 | 1 | timing `toBeLessThan` (perf) |
| `tests/services/staff-performance.test.ts` | 16 | 1 | `toBeGreaterThanOrEqual` |
| `tests/unit/calculations/business-commission.test.ts` | 17 | 3 | value assertion |
| `tests/unit/calculations/payment-vat.test.ts` | 3 | 2 | `Cannot read properties of undefined (reading '0')` |
| `tests/unit/currency/fx-conversion.test.ts` | 14 | 1 | stale exchange-rate fixture (2081h > 168h) |

### 2.5 Baseline failure fixed by the candidate

**`tests/security/phase-a-lock.test.ts`:** fails on baseline (4 tests), passes on candidate (27 tests). The test file is modified in the candidate as part of R1+R2. I reviewed the diff to confirm it does not weaken the test:

- **Test-infrastructure fix.** It adds `jest.mock('@/lib/die/queue/queues')`. The baseline failure is `REDIS_URL is not set`, thrown at import time by the queue module, which the dashboard handlers pull in transitively. The mock removes that environment dependency only and does not touch the authorization path under test.
- **Intended security change.** The old test `ADMIN passes the role gate on /api/dashboard/ceo` asserted the vulnerable behaviour. It is replaced by:
  - `tenant ADMIN is denied … (requires isPlatformAdmin)`, which expects 403;
  - `explicit platform admin passes the gate`, a positive control.
- Net effect: a stricter assertion plus one added test. Nothing was relaxed.

### 2.6 Conclusion

**The integrated changes introduced no new test failure.**

---

## 3. Clean-install production build

### 3.1 Isolated copy

- **Location:** `D:\Dev\ImboniResto__release-rc-cleanbuild`.
- **How it was made:** a `tar` copy of the candidate tree excluding `node_modules`, `.next`, `.git` and `*.tsbuildinfo`. That gives 603 top-level entries and 58 MB of source.
- **Contents verified:** the 7 new security/reliability suites, the station file and the `isPlatformAdmin` migration are present; there is no `node_modules`, `.next` or `.git`.
- **Untouched:** the candidate's junctioned `node_modules` (→ sec-r1r2) and the sec-r1r2 worktree.

### 3.2 Commands and results

- **Runtime:** Node v20.19.4, npm 10.8.2.
- **Build-only environment:** dummy, non-secret values for `DATABASE_URL`, `DIRECT_URL`, `NEXTAUTH_SECRET` (38 characters) and `NEXTAUTH_URL`, plus `NEXT_TELEMETRY_DISABLED=1` and `NODE_OPTIONS=--max-old-space-size=4096`.

| Step | Command | Exit | Result / warnings |
|---|---|---|---|
| 1 | `npm ci --no-audit --no-fund --maxsockets=4` | **0** | `added 1285 packages in 7m`. `postinstall` → `prisma generate` OK (Prisma Client 5.22.0). Warnings: deprecated `whatwg-encoding@3.1.1`, `glob@7.2.3`, `glob@9.3.5`, `three-mesh-bvh@0.7.8`; Prisma "update available 5.22.0 → 8.0.0-rc.43" notice. |
| 2 | `npx prisma validate` | **0** | `The schema at prisma\schema.prisma is valid` |
| 3 | `npx prisma generate` | **0** | `Generated Prisma Client (v5.22.0, engine=binary)` |
| 4a | `npx next build` | **-1073740791** (`0xC0000409`) | See below |
| 4b | `npx next build`, retry with `CIRCLE_NODE_TOTAL=3` (caps Next's static-generation workers at 2; no source or config change) | **-1073740791** | `memory allocation of 32768 bytes failed` during "Creating an optimized production build" |

**What happened in attempt 4a:**
- Env validation ✅, then `▲ Next.js 14.2.35`.
- **`✓ Compiled successfully`**. "Skipping validation of types" and "Skipping linting" are the project's configuration.
- `Collecting page data` completed. Warnings during this step: `AlertDeliveryService … no delivery channels configured` (×7), `[DIE] No extraction providers configured` (×2), Browserslist `caniuse-lite is 12 months old`, `PAYMENTS_PROVIDER is not set`.
- `Generating static pages (0/404)`, then **`Fatal process out of memory: Zone`** and `Next.js build worker exited with code: 3221226505`.

An earlier `npm ci` attempt also failed with `FATAL ERROR: Zone Allocation failed - process out of memory` at only about 90 MB of heap. The cause is native allocation failing on the host, not a JavaScript heap limit.

### 3.3 Diagnosis

The cause is the host environment, not the code:

- The machine has 7.79 GB of RAM. At the time of the build, **0.72 GB** physical and **1.7 GB** virtual (commit) memory were free. There are 8 logical CPUs, so Next spawns 7 static-generation workers by default.
- No stray node processes were running. Most memory was held by the IDE and browser processes.
- The failures happen in native allocation (`Zone`, `memory allocation of 32768 bytes failed`), at different phases on each attempt. A code defect would fail deterministically at the same point.
- With identical source, webpack compiled successfully, and `next build` passed in Phase 1 in this candidate tree and in sec-r1r2.

Even so, **the clean-install build has not completed end-to-end**, so this item stays open. I did not close user applications or change pagefile or system settings.

### 3.4 How to close

Re-run on a host with at least 4 GB of free memory, or in CI. The isolated copy is preserved with its clean `node_modules`, so only the build step needs to run:

```
cd D:\Dev\ImboniResto__release-rc-cleanbuild
npx next build      (with the same dummy env vars; optionally set CIRCLE_NODE_TOTAL=3)
```

The script is at `%TEMP%\imboni-p2\cleanbuild-retry.cmd`. Logs are at `%TEMP%\imboni-p2\cb-*.log`, and the status and exit codes at `cb-status.txt`.

---

## 4. Station heart-pulse refactor: `src/pages/api/station/update-item-status.ts`

### 4.1 Provenance

- This is an **uncommitted** change in the C worktree (`git status`: ` M`), ported in Phase 1.
- C did **not** include a matching client change: `src/pages/dashboard/kds.tsx` and `src/lib/realtime.ts` are unmodified in C.
- `src/lib/heart-pulse/*` is identical to `dc3d4f4` in the candidate. C's copy differs only in header comments.

### 4.2 Diff summary (+50 / −20)

The change replaces three direct `triggerEvent(...)` calls from `@/lib/pusher-server` with one `publishHeartPulseEventBatch(events, correlationId)` call from `@/lib/heart-pulse`.

### 4.3 Analysis by dimension

| Dimension | Before (`dc3d4f4`) | After (candidate) | Changed? |
|---|---|---|---|
| **Channels** | `private-station-{stationId}`, `private-kitchen-{businessId}`, `private-order-{saleId}` | Same names, built with `HeartPulseChannel.station/kitchen/order` | No |
| **Event name: station channel** | `item.updated` | **`station.item.updated`** (`STATION_ITEM_UPDATED`) | **Yes** |
| **Event name: kitchen channel** | `item.updated` | `item.updated` | No |
| **Event name: order channel** | `item.status.changed` | `item.status.changed` | No |
| **Payload shape** | Flat object: `{itemId, saleId, orderNumber, itemStatus, timestamp, consumptionTriggered, reversalTriggered}` | **Envelope:** `{eventId, eventType, eventVersion:1, businessId, correlationId, timestamp, actor:{userId, source:'user'}, payload:{itemId, saleId, orderNumber, itemStatus, previousStatus, consumptionTriggered, reversalTriggered}}` | **Yes, breaking.** Fields move under `.payload`. |
| **Payload content** | No actor; no previous status | Adds `previousStatus` and `actor.userId` (internal user id; no email or name) | Additive |
| **Delivery order** | Sequential `await` (station → kitchen → order) | Parallel `Promise.all` | Yes. Harmless: different channels, no cross-event ordering guarantee existed. |
| **Retries** | None | Publisher supports `retries`, but the default is 0 and the caller passes none. `pusher-server.triggerEvent` also swallows errors, so retries could never fire anyway. | **No effective change** |
| **Failure handling** | try/catch around emits; the request still succeeds | Same outer try/catch; the publisher logs per event and returns results; the request still succeeds | No |
| **Pusher behaviour** | `pusher.trigger` once per event; no-op if `PUSHER_APP_ID` is unset | Same underlying `triggerEvent`, so identical. Adds `[HeartPulse]` `console.log` lines per event and per batch (`removeConsole` strips `log` in production builds; `error`/`warn` are kept). | Logging only |
| **Authorization** | `requirePermission` + `resolveBusinessContext`, station/business scoping | **Untouched**: the diff only changes the post-commit emit block. Channel auth (`/api/realtime/auth`) is unchanged. | No |
| **Transaction / idempotency** | Emits run after commit, outside idempotency | Same | No |

Minor: `publishHeartPulseEvent`, `ItemUpdatedPayload` and `ItemStatusChangedPayload` are imported. The two types are used; `publishHeartPulseEvent` is unused but harmless.

### 4.4 Consumer impact (traced in the candidate)

| Consumer | Subscribes to | Reads payload? | Impact |
|---|---|---|---|
| **KDS** `src/pages/dashboard/kds.tsx:143-164` | `private-station-{id}` / **`item.updated`** | **Yes**: `data.saleId`, `data.itemId`, `data.itemStatus` | **BROKEN.** The server now emits `station.item.updated`, so the listener never fires. Even if the name matched, the fields are now under `data.payload.*`, so the flat reads would be `undefined`. |
| Kitchen board `kitchen.tsx` | `private-kitchen-*`: `order.created`, `order.updated`, `order.ready` | — | Not subscribed to `item.updated`. No impact. |
| Waiter `waiter.tsx` | `private-business-*`: `item.status.changed` (refetch only) | No | Different channel (`private-business-`). This route never published there, before or after. No change. |
| Customer confirmation `order/confirmation.tsx` | `business:{orderId}` / `status` | — | Unrelated. No impact. |
| `src/lib/realtime.ts` | passes raw Pusher data to callbacks | — | **No envelope unwrapping**, so the KDS reads the raw envelope. |
| Tests | none reference `update-item-status` or `station.item.updated` | — | **No test coverage**, which is why the regression did not show in §2. |

**Practical effect:** with several KDS screens on one station, a status change made on one screen stops appearing live on the others. The acting screen is unaffected because it updates its own state. The others only catch up on `items.routed` (a new order), on Pusher reconnect, or on a manual reload. That is a real-time synchronisation regression in kitchen operations, a heart-of-house path.

### 4.5 Recommendation (founder decision)

- **Option A (lowest risk):** release with the `dc3d4f4` version of `update-item-status.ts`. Drop the C port from this release and move it to a follow-up together with the KDS client change. This is a single-file revert inside the candidate, and nothing else depends on it.
- **Option B:** keep the refactor and add the matching client change in `kds.tsx`: subscribe to `station.item.updated` and read `data.payload.*`. Add a route-level test that asserts channel, event name and envelope. Then re-validate.

Not acted on, because Phase 2 authorizes validation only.

---

## 5. Integrity and restrictions

| Check | State |
|---|---|
| Candidate `release-rc` | HEAD `dc3d4f4`, 127 `git status` entries, 0 staged, 0 commits. This report sits inside an already-untracked `docs/security/` entry, so the count is unchanged. |
| sec-r1r2 | 111 entries, 0 staged. Untouched. |
| C `C:\Dev\ImboniResto` | `124c6a1`, 155 entries. Untouched (read-only `git status`/`diff`). |
| SRE | Untouched |
| Baseline worktree `D:\Dev\ImboniResto__baseline` | `dc3d4f4`, clean |
| Clean-build copy `D:\Dev\ImboniResto__release-rc-cleanbuild` | Created for this phase; preserved for the build re-run |
| Production | Read-only `SELECT`s only, inside verified `READ ONLY` transactions. No writes, migrations, resolves or schema changes. |
| Git | Nothing staged, committed, pushed or merged |
| Deploy / provisioning | None |
| Homepage P1 | Not resumed |
| Secrets | None in this report. Dummy build env values only. |

## 6. Required before release authorization

1. **Founder decision on §4.5** (station file: Option A revert, or Option B client fix plus test).
2. **Complete §3:** a clean-install `next build` that passes end-to-end on a host with enough memory, or in CI.
3. Unchanged from Phase 1: commit strategy, provisioning plan for the first platform admin, and post-deploy verification. Zero platform admins exist, so all 88 platform endpoints return 403 until one is provisioned.
