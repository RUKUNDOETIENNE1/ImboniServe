# STAGE 3 — VERIFICATION COMPLETION & PRESERVED-WORK REVIEW (2026-11-18)

Canonical: `integration/canonical-baseline-2026-11-17` @ `4250e13`. No new preservation work was integrated; all reviews read-only.

## PART A — Independent F1/F3/F4 review (subagent, non-implementer)

**Verdict: APPROVE-WITH-NOTES.** No Critical/High defects.

| # | Sev | Finding | Disposition |
|---|---|---|---|
| F3.2 | MEDIUM | One valid QR_IN_VENUE token can lock every seat — auth is per-request only, no per-token seat quota; bearer token unconsumed/unbound to seat | Residual seat-squatting vector; acceptable for supervised single-venue pilot; candidate hardening for Stage 4+ |
| F4.3 | LOW | `idempotencyKey` is global `@unique` + client-chosen → cross-tenant key-squatting DoS (pre-create foreign row → victim gets 409×24h) | Exploitability depends on key entropy; recommend server-side namespacing later |
| F1.3 | LOW | `'not found'/'unavailable'` substring catch-all can misclassify genuine 500s as 400 ORDER_REJECTED (body still static — no leak) | Monitoring/UX concern only |
| F4.4 | LOW | Legacy callers (`sales/index`, `station/update-item-status`) use unscoped `storeResponse` + no release-on-failure (pre-existing pattern, not regression) | Migrate to scoped storeResponse + release hook in a later stage |
| — | INFO | Canonical keeps `details: error.issues` on ZodError (iso dropped it) — field paths only, no PII | Accepted deviation, documented |

Verified sound: F1 allowlist complete vs all 5 `validateAccessToken` throws; F3 cross-tenant boundary (`seat.table.businessId` required non-null); F4 race analysis (no double-order path; committed rows undeletable); migration additive; release-on-finish safe. Port fidelity re-verified: every security hunk present, zero dropped.

Test gaps (not defects): `checkAndLock` foreign-scope conflict branch untested; multi-seat-per-token untested; 'not found'→500 misclassification direction untested.

## PART B — Rehearsal DB regression — COMPLETE

- **Instance:** fresh `initdb` temp cluster, PostgreSQL 16.15, `127.0.0.1:5544`, trust auth, datadir `%TEMP%\pg-rehearsal-5544` (verified via `data_directory` setting; only `postgres` DB pre-existed → cannot reach production/shared DBs by construction).
- **Migration-chain evidence:** `prisma migrate deploy` → 42 migrations applied cleanly incl. `20261008120000_dbe_experience_fields` + `20261115120000_dbe_idempotency_sale_id`.
- **Test DB:** recreated `imboni_rehearsal` + `prisma db push` canonical schema (227 tables, saleId verified).
- **Command:** `TEST_DATABASE_URL=DATABASE_URL=DIRECT_URL=postgresql://postgres@127.0.0.1:5544/imboni_rehearsal jest <9 suites>`
- **Results: 9/9 suites, 184/184 tests PASS** — commission-accrual, refund-clawback, subscription-activation, subscription-renewal, payment-lifecycle, order-engine-canonical, dbe-f1-f3-f4-hardening, dbe-f4a-stale-lock-recovery, dbe-seat-selection-token-gate.
- **Cleanup verified:** DB dropped (only `postgres` remains), instance stopped, datadir deleted, port closed.

## PART C — Preservation reviews (read-only)

### `preserve/main-wip-2026-11-17` (161 paths)

| Bucket | Items |
|---|---|
| SAFE-RELEVANT | **`close-day.ts` entityId tenant-scope fix + `close-day-tenant-scope.test.ts`** (top candidate — real cross-tenant financial-report bug); `.gitignore` M0 dump rules; `tests/tsconfig.json`; e2e visual specs |
| ADAPT | `update-item-status.ts` heart-pulse batch; locales (~110 `bp` keys + nav key — real content, needs key-merge); `signup.tsx` plan-allowlist change (real); DBE config/components (+6/+35 lines — verify direction vs dc3d4f4) |
| DUPLICATE | schema.prisma, DBE migration (byte-identical), ~9 DBE files, DashboardLayout nav item (verify checksum) |
| SECURITY-SENSITIVE | `verify-mfa-otp.ts` 8/15min loosening (**founder decision — canonical keeps 5/10**); `pre-login.ts` duplicate `pendingToken` (**latent bug — recommend reject**); `db-guard.js` `DB_GUARD_DEV_HOSTS` allowlist (loosens fail-closed guard) |
| DEFER | ~124 docs/scripts/images; package.json backup-script entries dangle (targets in encrypted archive) |

### `preserve/sre-wip-2026-11-17` (190 paths, 17,470+/715-)

Verified via git diff (subagent lacked exec — parent-verified):

- **Staff role allow-list FIXES M1**: `src/lib/permissions/staff.ts` adds `TENANT_ASSIGNABLE_ROLES` (ADMIN excluded) + permission-matrix validation; `staff/index.ts`/`staff/[id].ts`/`staff/roles/index.ts` enforce it. Canonical still vulnerable (verified: role==='OWNER'-only checks remain).
- **`withFeatureCheck.ts` + `commercial-policy.ts`**: fail-closed commercial context (`'NONE'` replaces `'ACTIVE'` fallback), removes `isAdmin→ENTERPRISE` bypass, enforces subscription date windows. Security-strengthening.
- **Schema**: `EntitlementGrant` model + `GrantType` enum + 2 migrations — additive, needs canonical-chain review.
- **Auth files UNCHANGED**: verify-mfa-otp, pre-login, auth-otp.service, [...nextauth], business-context — zero diff vs dc3d4f4 (the MFA/pendingToken issues are main-wip only).
- **Caution**: base is dc3d4f4 which lacks the order-engine/G2 line — 190 files include large DBE/experience/payment overlap with iso; direct merge NOT viable; selective port required. Unreviewed provenance for ~96 untracked files.

## Risk register (consolidated)

| Risk | Sev | Owner/next |
|---|---|---|
| Seat-lock token reuse (F3.2) | MEDIUM | Stage 4+ hardening candidate |
| Idempotency key squatting (F4.3) | LOW | Stage 4+ namespacing |
| 'not found' 500→400 misclassification (F1.3) | LOW | Optional refinement |
| M1 staff-role escalation OPEN on canonical | HIGH (pre-existing) | sre-wip allow-list is top Stage-4 candidate |
| MFA 8/15 variant + pendingToken dup preserved unmerged | MEDIUM | Founder decisions pending |
| DB_GUARD_DEV_HOSTS allowlist | MEDIUM | Security review before any use |
| SRE branch unreviewed bulk (190 files) | MEDIUM | Staged per-file review only |

## Ranked next-integration candidates

1. **sre-wip staff-role allow-list + tests** — fixes M1/P0 launch blocker; canonical files identical base → clean port; audit allow-list excludes ADMIN/SUPPLIER/executive roles.
2. **main-wip `close-day.ts` tenant fix + test** — ~10-line delta, test-backed, financial-report correctness.
3. **`.gitignore` M0 rules + `tests/tsconfig.json`** — trivial safety.
4. **sre-wip `withFeatureCheck`/`commercial-policy` fail-closed rework** — needs entitlement-grant schema+migrations ported together; medium complexity.
5. **main-wip locales `bp` section + signup plan-allowlist + DashboardLayout** — feature content, needs key-level merge.
6. **Deferred**: MFA decision, pendingToken (reject), db-guard allowlist, heart-pulse batch, DBE config deltas, all docs/scripts.

## Stage 4 recommendation

Port candidate #1 (staff-role allow-list) + #2 (close-day fix) as one reviewed security/correctness commit-set with their tests; then #4 as a separate schema+service stage. Keep F2 blocked; keep MFA at 5/10 pending founder; no Demand Radar; no scope expansion.

**Confirmation: no new preservation work was integrated in Stage 3. All original workspaces and Stage-0 artifacts untouched. Stopping — awaiting separate founder authorization.
