# G2-C FEE POLICY — FINAL CORRECTION REPORT

**Date:** 2026-01-21
**Branch:** `main` (local only — nothing pushed/deployed)
**Supersedes:** the capped-fee wording in `G2-C-IMPLEMENTATION-REPORT.md`

## What changed

Owner decision: the Digital Payment Convenience Fee is a **flat 5%**
of the applicable order/payment amount — no minimum, no maximum.
The pre-existing `FEE_CONFIG` caps (min RWF 100 / max RWF 3,500) were
removed everywhere they had runtime or customer-facing effect.

## Final fee rule

```
actual supported digital rail (InTouch: MTN MoMo / Airtel Money / WEB)
  → fee = round(orderAmount × 5%)        — integer RWF rounding

cash / manual staff confirmation / no gateway transaction → fee = 0
failed / non-settled digital transaction                  → no final fee
provider (~3%) InTouch cost                               → settlement data only,
                                                            never on the order
```

## Files changed

| File | Change |
|---|---|
| `src/lib/pricing/fee-config.ts` | Removed `minFee: 100` / `maxFee: 3500` from `digitalPayment`; comment now states the locked flat-5% rule |
| `src/lib/pricing/fee-calculator.ts` | Removed the min/max clamp; `fee = round(amount × percent)` |
| `src/pages/api/admin/fee-config.ts` | Removed `digitalFeeMin`/`digitalFeeMax` from default response and POST upsert (DB columns remain with schema defaults — no schema change; values are inert) |
| `src/pages/admin/fee-settings.tsx` | Removed the Minimum/Maximum fee form fields, state keys, and submit payload |
| `src/pages/service-terms.tsx` | EN + FR: "(min RWF 100, max RWF 3,500)" → "no minimum or maximum" |
| `src/pages/terms.tsx` | EN/FR/RW fee-policy lists: min/max lines → "no cap — exactly 5%" |
| `src/pages/faq.tsx` | Min/max FAQ → "How is the fee calculated?" (5%, with examples) |
| `src/locales/en.json`, `fr.json`, `rw.json`, `VERIFIED_KINYARWANDA_TERMBASE.json` | Same FAQ answer updated in all three languages |
| `FINANCIAL-POLICY-DECISIONS-LOCKED.md` | PD-01 amended: flat 5% no caps is the locked rule; examples (118 RWF → 6, 200k → 10k) |
| `CANONICAL-FINANCIAL-MODEL.md` | Fee taxonomy row updated to flat 5%, rail-only |
| `G2-C-IMPLEMENTATION-REPORT.md` | Cap references corrected; blocker #1 marked resolved |
| `tests/unit/calculations/payment-vat.test.ts` | Expected gross restored to 1050 RWF (flat 5%) |
| `tests/unit/currency/payment-currency-consistency.test.ts` | Expected charges restored to flat 5%: 100 RWF → 10,500 cents; 500 RWF → 52,500 cents |
| `tests/reliability/j2-intouch-remediation.test.ts` | 118 RWF order → charge 12,400 cents (124 RWF), not 21,800 |
| `tests/unit/calculations/convenience-fee-policy.test.ts` | **New** — 18 tests: the 5 owner-specified amounts, small-order no-floor (118→6, 20→1), non-digital→0, config has no caps, invariant `fee == round(5%)` across range |

## Not changed

- Canonical Order Engine, `Sale.totalAmountCents` semantics, basket
  economics, tax/currency config, `PaymentCompletionService`, provider-cost
  estimate handling (`gatewayFeeEstimatedCents` stays an internal estimate),
  TicketEvent/kitchen/WhatsApp/tenant/isolation/intelligence behavior.
- `platform-fee.service.ts` min/max utilities — generic platform-fee
  machinery (commission caps etc.), unrelated to the customer convenience fee.
- `FeeConfiguration` schema columns — untouched (no schema change).

## Tests run

| Scope | Result |
|---|---|
| `tests/unit/calculations/convenience-fee-policy.test.ts` | 18/18 pass |
| `tests/order-engine/*` (3 suites) | 36/36 pass |
| `payment-vat`, `payment-currency-consistency`, `j2-intouch-remediation` | all pass |
| **Full suite** | **132/132 suites, 3001/3001 tests pass** |

## Build

`next build` green — compiled successfully, 404/404 static pages
generated (built to a scratch `.next-verify` dir, removed after; the
user's dev server holds `.next`).

## Contradiction check

`grep` for `minFee|maxFee|digitalFeeMin|digitalFeeMax|RWF 100, max|RWF 3,500`
across `src/`, tests, and docs → **no remaining references** imposing the
old caps (schema column defaults remain inert; `terms`/`faq`/locales now
state flat 5%).

## Safety

- No production DB contacted or modified.
- No schema changes.
- No push, no deploy.
- User's unrelated working changes (`digitalExperience` locale keys,
  `schema.prisma`, `DashboardLayout.tsx`, `events.ts`, `tests/tsconfig.json`)
  remain unstaged — locale hunks were staged selectively.

## Final verdict

**CORRECTION COMPLETE — G2-C FULLY CLOSED.**

The locked flat-5% Digital Payment Convenience Fee is the single rule
across code, config, policy docs, customer-facing text, and tests.
