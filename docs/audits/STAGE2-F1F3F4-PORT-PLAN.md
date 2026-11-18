# STAGE 2 — F1/F3/F4 PORT PLAN (working doc)

Canonical: `integration/canonical-baseline-2026-11-17` @ `d6a9212`, worktree `D:\Dev\ImboniResto__canonical`.
Source: `preserve/dbe-isolated-2026-11-17` (`669bf59`).

## File mapping

| File | Method | Rationale |
|---|---|---|
| `src/lib/services/idempotency.service.ts` | checkout iso | canonical==dc3d4f4; self-contained; adds conflict/inFlight/rowId/saleId/createdAt, scoped storeResponse, payloadsMatch, release, find, canonical() |
| `src/pages/api/seats/lock.ts` | checkout iso | canonical==dc3d4f4; deps exist (public-order-auth, table-session-auth, withRateLimit) |
| `src/components/SeatSelectionModal.tsx` | checkout + adapt | replace useDbeLang/t() with EN literals (canonical convention; gate test asserts literals 'Failed to obtain access token'/'Try again') |
| `src/pages/order/index.tsx` | surgical | pass accessToken, tokenPending={tokenLoading \|\| (!accessToken && !error)}, onRetryToken={obtainTokenAndMenu} |
| `src/pages/api/public/order/draft.ts` | surgical | F1 catch + F3 atomic consume + F4 idempotency; EXCLUDE ordering/pilot/F2 hunks; idempotencyPayload = {items,mode,scheduledAt,phone,customerName,paymentMethod} |
| `prisma/schema.prisma` | surgical | IdempotencyKey: + `saleId String?` + comment only |
| `prisma/migrations/20261115120000_dbe_idempotency_sale_id/` | checkout | additive nullable col; sorts after 20261008120000 |
| 4 test files | checkout | imports all canonical-compatible |

## EXCLUDED (not F1/F3/F4)
- confirm.ts, token.ts — pilot-scope/analytics changes only
- qr-order.service.ts — menu-modifier pricing (iso-only @/lib/menu/modifiers)
- qr-token.service.ts — no diff vs dc3d4f4
- F2: client-ip.ts, rateLimit.redis.ts, rateLimit.ts — BLOCKED
- All ordering: experience/ordering, pilot-scope, menu/modifiers, fulfilment/delivery fields, guest-token/OTP endpoints

## draft.ts surgical details
- imports: -markTokenUsed, +jwt(jsonwebtoken); NO ordering/F2 imports
- constants: IDEMPOTENCY_STALE_MS=2min, DRAFT_ENDPOINT, TOKEN_ERROR_MESSAGES set
- hoisted: orderAccessToken, orderBusinessId, idempotencyLockHeld, idempotencyRowId
- idempotency block: full F4 logic verbatim, payload = canonical fields only
- release-on-finish res.status wrap + res.on('finish')
- tx: atomic orderToken.updateMany consume + TOKEN_ALREADY_USED; saleId stamp (row-bound updateMany)
- EXCLUDE: collection mode, fulfilment/delivery zod+logic, isInVenueOnlyPilot, pilotInVenueOnly/effectivePaymentMethod (keep `paymentMethod || 'CASH'`), tx.sale.update fulfilment, ModifierError catch, delivery quote, response fulfilment/delivery/modifierOptionIds, getClientIp (keep x-forwarded-for)
- catch: ZodError keep canonical's (details: error.issues — structured, not raw); + IDEMPOTENCY_KEY_CONFLICT→409, TOKEN_ALREADY_USED→dup-order lookup+401, 'Branch mismatch'→401, TOKEN_ERROR_MESSAGES.has(lower)→401, 'not found'/'unavailable'→400 ORDER_REJECTED, else 500. Remove raw error.message leaks.
- storeResponse scoped {businessId, endpoint}

## Verified compat
- Sale.orderTokenJti exists; OrderToken.jti unique; createDraftOrder returns {saleId, orderNumber}; no markTokenUsed inside createDraftOrder
- IdempotencyService other callers (sales/index, station/update-item-status) use compatible old signature
- canonical order page has tokenLoading+error states; obtainTokenAndMenu() reusable for retry
- prisma validate needs DIRECT_URL/DATABASE_URL env (pre-existing)

## Tests to run
jest tests/security/dbe-f1-f3-f4-hardening.test.ts tests/security/dbe-f4a-stale-lock-recovery.test.ts tests/components/dbe-seat-selection-token-gate.test.tsx + live PG: tests/security/dbe-live-pg-concurrency.test.ts (scratch DB only)
Regression: order engine/commission/refund/billing suites
EOF
cd /d/Dev/ImboniResto__canonical && git checkout preserve/dbe-isolated-2026-11-17 -- src/lib/services/idempotency.service.ts src/pages/api/seats/lock.ts prisma/migrations/20261115120000_dbe_idempotency_sale_id tests/security/dbe-f1-f3-f4-hardening.test.ts tests/security/dbe-f4a-stale-lock-recovery.test.ts tests/security/dbe-live-pg-concurrency.test.ts tests/components/dbe-seat-selection-token-gate.test.tsx && git status --porcelain | head -15