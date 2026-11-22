# CUSTOMER ONE — P0-1 QR IN-VENUE ORDER MODE CONTRACT — REPORT

**Project:** ImboniServe
**Baseline:** `integration/canonical-baseline-2026-11-17` @ `3e0a92f` — verified clean tree, commits `f675e84`/`3e0a92f` present
**Implementation commit:** `22fad4f` — 1 test file, +4 lines
**Report commit:** (this file)

---

## 1. Investigation result — contract already correct

Traced the full mode contract:

- `src/pages/api/public/order/draft.ts:63` — Zod enum accepts `'invenue' | 'dine-in' | 'preorder' | 'pickup'`.
- `draft.ts:246` — `isRemote = mode === 'preorder' || mode === 'pickup'`; `'invenue'`/`'dine-in'` are in-venue.
- `draft.ts:247-253` — remote modes require `enableQRRemote`; in-venue modes require `enableQRInVenue` (both selected in the business query, lines 91-92).
- `draft.ts:320` — `orderSource: isRemote ? 'QR_REMOTE' : 'QR_IN_VENUE'`.
- `src/pages/order/index.tsx:189,533` — page sends canonical `'invenue'` for table/seat/outlet contexts.
- `src/lib/services/qr-generator.service.ts:11,80,94,106` — QR links/tokens emit `mode: 'invenue'`.

**The reported defect — "canonical `invenue` rejected by the draft endpoint" — does not exist in current code.** The original P0-1 (enum missing `'invenue'` → ZodError → HTTP 500 on every in-venue QR order) was already fixed; the suite's own header documents it as the "previous 500 path". The three remaining failures were a **stale test fixture**, not a production defect: `draft.ts:288` consumes the single-use QR token via `tx.orderToken.updateMany({where:{jti,used:false}})` expecting `count===1` (single-use token locking, added in `6dca03f`), and the suite's `mockPrisma` had no `orderToken` model → `TypeError` → 500.

## 2. Required behavior — verified, no production change needed

| Requirement | Status |
|---|---|
| `invenue` accepted → `QR_IN_VENUE` | ✓ (test: creates Sale with `orderSource:'QR_IN_VENUE'`, `tableId:'tbl-1'`) |
| `dine-in` alias → `QR_IN_VENUE` | ✓ |
| `preorder` → `QR_REMOTE` (verified phone) | ✓ |
| `pickup` → existing remote behavior | ✓ (same `isRemote` branch; unchanged) |
| Unsupported mode rejected pre-order | ✓ (`delivery-now` → ZodError ≥400, `createDraftOrder`/`paymentTransaction.create` never called) |
| `enableQRInVenue:false` → blocked | ✓ (403, no order created) |
| Remote verification/capacity/deposit/business rules | intact — untouched |

## 3. Files changed

- `tests/api/order-draft-mode.test.ts` (+4): added `orderToken: { updateMany: jest.fn() }` to `mockPrisma`; `mockResolvedValue({count:1})` in `beforeEach` — accurately models the token-consumption CAS contract (win → count 1). No production file touched.

## 4. Test evidence (actually executed)

- `order-draft-mode.test.ts`: **5/5 PASS** (before: 2/5 — three 500s)
  - `accepts mode:'invenue' and creates the Sale (previous 500 path)` ✓
  - `accepts legacy alias mode:'dine-in' as in-venue` ✓
  - `mode:'preorder' still maps to QR_REMOTE (requires verified phone)` ✓
  - `rejects an unsupported mode before creating any order` ✓
  - `in-venue order is blocked when enableQRInVenue is false` ✓
- Regression batch (9 suites, `--runInBand`): **87/87 PASS** — order-draft-mode, phase-a-lock, kitchen-sales.smoke, pay-002-tap-and-leave-callback-url, pay-002-intouch-document-conformance, pay-003-callback-url-consistency, j2-intouch-remediation, order-engine/channel-equivalence, order-engine/workflow-simulation.
- `tsc --noEmit` filtered to touched file: **0 errors**. `git diff --check`: clean.

## 5. Boundaries & data protection

- Production code: **zero changes** — the P0-1 contract required no fix; only the stale fixture was repaired. No payment/QR/token/order-source logic, schema, or migrations touched.
- Fully mocked suite; no database used; no test users/businesses/orders touched or deleted.

## 6. Remaining risks

- None for this defect. The `orderToken.updateMany` mock pattern (count:1 = token won) is now consistent across phase-a-lock and order-draft-mode; any future suite exercising `draft.ts` needs the same fixture.
- Jest "did not exit" open-handle warnings persist (pre-existing suite hygiene).

**GO. Stopping — awaiting founder review.**
