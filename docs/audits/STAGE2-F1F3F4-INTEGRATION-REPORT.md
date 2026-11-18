# STAGE 2 — CONTROLLED SECURITY INTEGRATION REPORT (2026-11-18)

**Branch:** `integration/canonical-baseline-2026-11-17` @ worktree `D:\Dev\ImboniResto__canonical`
**Integration commit:** `6dca03f` — "security(dbe): port F1/F3/F4 hardening from preserved isolated line"
**Base:** `d6a9212` (Stage 1 canonical baseline)
**Source:** `preserve/dbe-isolated-2026-11-17` (`669bf59`)

## Scope delivered

F1, F3, F4 ported as one reviewed set. **F2 NOT integrated** (remains blocked). No ordering/pilot/modifier/F2 code carried over.

## File-by-file mapping

| File | Disposition |
|---|---|
| `src/lib/services/idempotency.service.ts` | Exact iso checkout — canonical()==dc3d4f4; adds conflict/inFlight/rowId/saleId/createdAt, scoped storeResponse, payloadsMatch, release(), find() |
| `src/pages/api/seats/lock.ts` | Exact iso checkout — F3 authz (QR_IN_VENUE claims.source or staff session), P2034→409, withRateLimit(30/min, existing in-memory wrapper — NOT F2) |
| `src/components/SeatSelectionModal.tsx` | Iso logic + **English literals instead of useDbeLang** (hook + i18n/dbe + seat.* keys are isolated-only; canonical convention is literals; gate test asserts literals) |
| `src/pages/order/index.tsx` | +3 props: accessToken, tokenPending={tokenLoading \|\| (!accessToken && !error)}, onRetryToken={obtainTokenAndMenu} |
| `src/pages/api/public/order/draft.ts` | **Surgical** — F1 catch classification + F3 atomic token consume + F4 idempotency; ordering/fulfilment/pilot/client-ip hunks excluded; idempotencyPayload = canonical fields only |
| `prisma/schema.prisma` | IdempotencyKey.+saleId String? (comment preserved) — nothing else |
| `prisma/migrations/20261115120000_dbe_idempotency_sale_id/` | Exact iso migration — additive `ALTER TABLE "IdempotencyKey" ADD COLUMN "saleId" TEXT`, unique name, sorts after canonical chain |
| 4 test suites | Exact iso checkout; two had jest.mock lines for absent modules removed (pilot-scope, experience/*, menu/modifiers) — mocks were inert for canonical's dependency-free draft.ts |

## Explicitly excluded (verified absent from port)

`fulfilment/deliveryAddress/deliveryZoneId/deliveryNotes/collection/modifierOptionIds`, `isInVenueOnlyPilot`, `getClientIp` (F2), `@/lib/experience/ordering`, `@/lib/menu/modifiers`, `@/lib/pilot-scope`, `ModifierError` catch, `tx.sale.update` fulfilment block, response fulfilment/delivery fields, `effectivePaymentMethod`/pilotInVenueOnly. grep verification: 0 remnants in draft.ts.

## Canonical behavior preserved

- `paymentMethod || 'CASH'` default kept (G1 WEB-removal intact); no `effectivePaymentMethod`
- `isRemote = preorder|pickup` only (no `collection`)
- Canonical ZodError handler kept (`details: error.issues` — structured validation, not raw internals; iso's plainer variant not adopted — documented decision)
- `withRateLimit` draft wrapper unchanged (old committed limiter — F2 swap not done)
- x-forwarded-for referral IP kept (getClientIp is F2)

## Migration review

`20261115120000_dbe_idempotency_sale_id`: single additive nullable column, no FK, no rewrite, `IF NOT EXISTS`-safe semantics not needed (new column). Name unique in canonical chain (latest prior: `20261008120000_dbe_experience_fields`). Compatible: schema.prisma saleId field matches. **No semantics changed to the Stage-1 canonical migration.**

## Test evidence

| Suite | Result |
|---|---|
| `dbe-f1-f3-f4-hardening.test.ts` | PASS (part of 60) |
| `dbe-f4a-stale-lock-recovery.test.ts` | PASS (part of 60) |
| `dbe-seat-selection-token-gate.test.tsx` | PASS 4/4 |
| `dbe-live-pg-concurrency.test.ts` | **PASS 6/6 live PG** |

Unit/component subtotal: **64/64**. Live PG: **6/6** (S1 same-token race→1 sale; S2 same-key→201/409; S3 6-way contention; S4 crash-after-commit saleId recovery; S5 tenant isolation; S6 payment/token consistency).

**Live PG method:** disposable `imboni_concurrency_test` created on `127.0.0.1:5432` (local postgresql-x64-16 service), `prisma db push` of canonical schema (saleId verified present, 227 tables), `TEST_DATABASE_URL`/`DATABASE_URL`/`DIRECT_URL` pointed at scratch (db-guard resolved as disposable), suite ran green, **database dropped and verified gone** (only pre-existing `agriledgerds_test`,`postgres` remain). No production/shared DB touched; credentials reused from local dev env, never printed.

## Regression

- `tests/order-engine/order-engine-canonical.test.ts`: **PASS 22/22**
- `commission-accrual`, `refund-clawback`, `subscription-activation`, `subscription-renewal` integration suites: **BLOCKED — environmental** (require rehearsal DB at 127.0.0.1:5544, currently not running; failures are all `Can't reach database server`, unrelated to the port). Recommend running when rehearsal DB is up.

## Independent review (self-review of staged diff; no subagent used)

- draft.ts: verified no ordering/F2 imports or fields; all F4 predicates row-bound (id+key+businessId+endpoint+saleId:null); release-on-finish scoped to locked rowId; catch ordering correct (IDEMPOTENCY_KEY_CONFLICT → ZodError → TOKEN_ALREADY_USED dup-lookup → Branch mismatch → TOKEN_ERROR_MESSAGES → not-found → 500).
- idempotency.service.ts: release() deleteMany predicate requires saleId:null + responseBody DbNull + scope — committed rows can never be deleted.
- seats/lock.ts: authorization resolves seat→businessId before token/staff check; QR_REMOTE/guest tokens rejected via claims.source==='QR_IN_VENUE'.
- Modal: gate blocks render+submit until accessToken; Bearer header sent; disabled state includes !accessToken.

## Incidents during Stage 2 (disclosed)

1. **Accidental main-worktree edit:** a script ran in `C:\Dev\ImboniResto` (wrong cwd) and rewrote `SeatSelectionModal.tsx`. Detected immediately; restored byte-identical from `preserve/main-wip-2026-11-17` (sha256 verified `b27db83…`); main status back to exactly 150 entries. No lasting change.
2. **node_modules junction:** temporary junction canonical→main node_modules used for prisma generate/jest; removed after (`rmdir`, link only). Main's prisma client regenerated afterward to its own schema.

## Remaining risks / blockers

- F2 still blocked: needs live Redis + Vercel trusted-proxy verification (unchanged from Stage 1).
- Commission/refund/billing DB-integration regression pending rehearsal DB (5544) availability.
- `checkAndLock` payload-comparison is new behavior for other callers (sales/index, station/update-item-status) — compatible signature; conflict→409 is intended, but worth a smoke check when those flows are next exercised.
- MFA rate-limit (5/10min) unchanged per safeguard; the 8/15min working-tree variant remains preserved unmerged — founder decision still open.
- Stage-1 report's recommendation stands; this commit is local-only (no push).

## Recommended Stage 3 (requires separate authorization)

**Stage 3:** bring rehearsal DB (5544) up and run the DB-backed regression suites (commission-accrual, refund-clawback, subscription-*, payment-lifecycle) plus a staging dry-run of draft-order flow; then staged review/integration of `preserve/main-wip` and `preserve/sre-wip` bodies. F2 stays gated behind live-Redis + proxy evidence.

**Stopping — awaiting separate founder authorization.
