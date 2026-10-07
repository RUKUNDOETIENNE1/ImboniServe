# G2-D.3 — Refunds + Commission Clawback Audit

**Status:** AUDIT ONLY — no code, schema, or migration changes.
**Basis:** HEAD `04c409e` (D.1 rates + D.2 accrual/linkage merged).
**Date:** 2026-10-07

---

## 1. Executive Verdict

**READY FOR D.3 IMPLEMENTATION** — conditional on one recommended default being confirmed (proportional partial-refund clawback) and one genuinely-needed schema addition (a `PaymentRefund` entity + commission-reversal representation). PD-04 (append-only reversal) and PD-06 (clawback governed by PD-04) already lock the model; what remains is implementation-shape detail the policy itself explicitly deferred to G2-D.

Current state verified against HEAD:

- Refund processing exists only as a **manual staff endpoint** (`payments/refunds.ts`) — InTouch-only, full-sale semantics. It mutates `PaymentTransaction.status` → `REFUNDED` and `Sale.paymentStatus`/`isPaid` in place, writes one `PAYMENT_REFUNDED` ledger event, and does **nothing** to commissions or subscriptions.
- The InTouch webhook **can** receive `TransactionStatus.REFUNDED` (:141-142, :446-447) and will flip a txn to REFUNDED + ledger event — but with no sale/commission/subscription side-effects, and **a later SUCCESS webhook can flip it back** (unconditional status write — no transition guard).
- D.2 gave us the missing piece: `paymentTransactionId` on every new commission + unique keys → refund→commission resolution is now reliable and type-safe.

---

## 2. Current InTouch Refund Flow

```
POST /api/payments/refunds.ts          (manual — session + 'payments.refund' + rate-limit)
  ├─ tx.businessId === session.businessId     (tenant guard ✓ :52)
  ├─ tx.status === REFUNDED → 409             (sequential replay guard)
  ├─ tx.status !== SUCCESS → 422
  ├─ tx.gateway !== INTOUCH → 422
  ├─ !tx.payerPhone → 422
  ├─ refundCents = refundAmountCents ?? amountCents; cap ≤ amountCents (:81-87)
  ├─ refundTxId = `REF-${txnId}-${Date.now()}` (:89)
  ├─ InTouchService.requestDeposit({amount, phone, refundTxId})
  └─ on provider '200':
       tx.status → REFUNDED (IN-PLACE status mutation)
       tx.rawStatus.refund ← provider response
       linked Sale → paymentStatus=REFUNDED, isPaid=false
       ensurePaymentLedgerEvent(REFUNDED) → PAYMENT_REFUNDED FLE
       AuditLog PAYMENT_REFUND_INITIATED
```

**Not covered by this path:** subscriptions (untouched → stays ACTIVE), commissions (untouched → remain PENDING/VALIDATED/PAID), saleItems, deposits, second/partial refund events (409 blocks re-entry).

```
/api/webhooks/intouch.ts
  └─ TransactionStatus.REFUNDED → mappedStatus REFUNDED
       → txn update + PAYMENT_REFUNDED ledger event + marketplaceOrder status
       → NO sale refund, NO commission, NO subscription handling
       → and a subsequent SUCCESS webhook overwrites REFUNDED (no guard)
```

**Divergence summary:** provider-initiated refunds (webhook) and staff-initiated refunds (endpoint) are **two unconnected paths** — the endpoint never records a provider refund reference back in a form the webhook can dedupe against, and neither path reverses commissions.

## 3. Current Financial / Refund Model

- `PaymentTransactionStatus.REFUNDED` exists (:2387); `Sale.paymentStatus=REFUNDED` + `isPaid=false` — the canonical `completedRevenueWhere()` predicate correctly drops fully-refunded sales from revenue.
- `FinancialLedgerEntry` is the append-only ledger: `@unique idempotencyKey`, domain (`SALES`/`SUBSCRIPTION`/`MARKETPLACE`/`PLATFORM`), `eventType`, `amountCents`, VAT/fee mirrors — **suitable mechanism, no new ledger model needed**.
- `logBillingEvent` writes FLEs but copies `tx.amountCents` — **no per-event amount override** and the key is `${tx.id}:${eventType}:${sec}` (second-resolution; caller cannot supply a refund-scoped key).
- `Sale.refund*` / `depositCents` — no partial-refund shape anywhere; refund state = txn status + rawStatus JSON + one FLE.

## 4. Current Commission / Clawback Model

| Family | Clawback fields | Reversal mechanism | Status enum has CLAWED_BACK? |
|---|---|---|---|
| `FounderCommission` | none | none | No (PENDING/VALIDATED/PAID/VOID) |
| `MarketerCommission` | none | none | No (same) |
| `AffiliateCommissionNew` | `clawbackReason`/`clawbackDate` | none — fields never written | `CLAWBACK` status exists (unused) |
| `PartnershipCommission` (dormant) | `clawbackReason`/`clawbackDate` | `PartnershipCommissionService.clawback` — **status mutation** PAID→CLAWED_BACK, admin-API only | Yes |

PD-06 requires an **append-only reversal that nets against the same refund** while preserving the original commission — status mutation cannot represent it (loses accrued→clawed history, can't express partials). No existing model can express "reversal entry linked to commission + refund" → **schema addition is genuinely required**.

## 5. Full-Refund Behavior (current vs required)

| Step | Current | Required (PD-04/06) |
|---|---|---|
| Payment record | status → REFUNDED (mutated) | Original SUCCESS entry preserved in ledger; REFUNDED transition acceptable for terminal state *only when cumulative refund = full* |
| Ledger | one PAYMENT_REFUNDED FLE with **full txn amount** (correct for full refund) | PAYMENT_REFUNDED FLE carrying the **refunded** amount, keyed by refund identity |
| Sale | REFUNDED + isPaid=false | Same — correct for full |
| Subscription revenue reads (`revenue-operations` sums PAYMENT_SUCCESS/CHARGE/RENEWED entries) | **overstated — PAYMENT_REFUNDED not netted** | reads must net reversal entries |
| Commissions | untouched — partner still owed | append-only reversal netting the full commission, keyed to refund + payment linkage (D.2 makes this reliable) |
| Subscription | untouched — stays ACTIVE | **owner/policy flag** (see §15) |

## 6. Partial-Refund Behavior

Currently **impossible to represent truthfully** — `refundAmountCents` is accepted but the whole transaction + sale flip to REFUNDED (over-reversal of revenue; policy doc itself flagged this at CANONICAL-FINANCIAL-MODEL.md:326). Under append-only:

- `PaymentTransaction.status` stays `SUCCESS` until cumulative refunds reach 100% (terminal REFUNDED only on full).
- `Sale.paymentStatus`/`isPaid` unchanged until full.
- Each refund → `PaymentRefund` row + `PAYMENT_REFUNDED` FLE with that refund's amount.
- Commission: proportional reversal — `round(commission.amountCents × refundAmountCents / tx.amountCents)` capped by remaining un-reversed commission. *This is the recommended default; see §15 owner flag.*
- Multiple partials accumulate; total clawback ≤ original commission (invariant).

## 7. Refund Idempotency Analysis

| Hazard | Current | Required |
|---|---|---|
| Replay of same refund (endpoint) | 409 on REFUNDED — works for full refunds; breaks legitimate sequential partials | `PaymentRefund.refundReference @unique` (provider refund id / caller-supplied idempotency key) |
| Concurrent refund requests | **two pass the guard → double provider debit** | Atomic claim inside `$transaction`: create refund row after re-checking `Σrefunds + new ≤ amountCents` under a serializable/locked read |
| Webhook REFUNDED + endpoint refund both firing | unconnected — can double-reverse | Webhook refund path routes through the same refund-record function keyed on provider refund reference |
| Duplicate `PAYMENT_REFUNDED` FLE | second-resolution key → dup >1s | FLE `idempotencyKey` must incorporate the refund reference (writer change in `logBillingEvent` or direct FLE create) |
| Refund after commission already accrued | n/a today | P2002 on reversal unique key → treat as already-reversed (D.2 pattern) |

## 8. Subscription-State Analysis

Refund does nothing to `Subscription` — a fully-refunded business keeps ACTIVE access. Options: (a) leave ACTIVE and flag in reports (financial event ≠ access event, consistent with G2-B axis separation), (b) suspend/cancel on full refund. **Not decided by PD-04** (it governs financial records, not entitlements). Flagged as owner decision — recommendation: leave ACTIVE in D.3, record `SubscriptionRefundNoted` in audit metadata, and let D.4/D.5 handle entitlement revocation if desired. Partial refund → clearly ACTIVE.

## 9. Financial-Reporting Impact

| Consumer | Today after refund | After D.3 (required) |
|---|---|---|
| `completedRevenueWhere` (order revenue) | Correct for full refunds; partial incorrectly flips whole sale | Full → excluded; partial → netted via FLE reads, sale stays COMPLETED |
| `revenue-operations` subscription revenue (`PAYMENT_SUCCESS/CHARGE/RENEWED` FLE sum) | **Overstated — reversals ignored** | Net `PAYMENT_REFUNDED` amounts |
| Founder/marketer dashboards & payout aggregates (`getCommissionStats` etc.) | Count commission regardless of refund | Must subtract reversal rows (or expose `netOfClawbacks`) |
| `MarketerWallet` materialized balances | Unaffected (void only touches PENDING) | Reversal of unpaid → void/decrement; reversal of PAID → negative-pending adjustment — wallet invariant needed |
| `ensurePaymentLedgerEvent` PAYMENT_REFUNDED | exists | Carry per-refund amount + refund-scoped key |

## 10. Commission-Family Impact

Same treatment for all three active families: locate rows by `paymentTransactionId` (D.2 FK — reliable), compute proportional reversal per refund using the **row's own `amountCents`/`ratePercent` snapshot** (historical rate preserved — a later agreement change cannot leak into the clawback because the reversal nets against stored cents, not a re-computed rate). Cumulative reversals per commission ≤ original amount.

## 11. Tenant Isolation

Endpoint already enforces `tx.businessId === session.businessId`. All clawback resolution keys off `tx.businessId` → commissions are located by `(paymentTransactionId, businessId)` — no cross-tenant vector. New refund rows are `paymentTransactionId`-keyed (already tenant-scoped). No additional risk introduced.

## 12. Required Schema Changes

Genuinely required (nothing existing can express append-only partial reversals):

| Model | Change | Why |
|---|---|---|
| `PaymentRefund` **(new)** | `id, paymentTransactionId FK, refundReference String @unique, amountCents Int, exVatAmountCents Int?, reason String?, status String, gatewayRefundReference String?, createdAt/updatedAt` | The refund entity itself — the anchor for partials, replay safety, provider-ref dedupe, and the reversal linkage point. `refundReference` unique = replay invariant. |
| `CommissionReversal` **(new)** | `id, paymentRefundId FK, sourceType enum(FOUNDER\|MARKETER\|AFFILIATE), sourceId String, amountCents Int, occurredAt` + `@@unique([paymentRefundId, sourceType, sourceId])` | Append-only reversal per commission per refund; unique prevents double-clawback on replay; multiple refunds → multiple rows, capped by service math. |
| *(optional)* `PaymentTransaction.refundedAmountCents Int @default(0)` | running total | Simplifies over-refund check; can be computed by `SUM(PaymentRefund)` instead — implementation choice. |

Nullable/discriminated `sourceId` over three FK columns keeps one reversal table; FK-less `sourceId` is acceptable because writers are service-controlled (same pattern as `MarketerCommission.invoiceId` pre-D.2).

## 13. Required Code Changes

1. `src/lib/services/refund.service.ts` **(new)** — canonical `processRefund({paymentTransactionId, amountCents?, reason, refundReference, actorId})`: tenant check → atomic in-tx over-refund guard → `PaymentRefund` row → provider call (or accept provider-confirmed) → `PAYMENT_REFUNDED` FLE with **refund amount + refund-scoped idempotency key** → status transitions (REFUNDED only when cumulative = full; sale fields only then) → `reverseCommissionsForRefund(refund)` per family → result object.
2. `payments/refunds.ts` — delegate to the service (keeps auth/validation/rate-limit); allow `refundReference` passthrough.
3. `webhooks/intouch.ts` — REFUNDED branch: route through the same service with the provider refund reference (dedupe); add a **status-transition guard** so REFUNDED cannot be overwritten by a later SUCCESS.
4. `logBillingEvent` — allow caller-supplied `idempotencyKey`/`amountCents` override (minimal signature extension) so refund FLEs carry refund amount and refund-keyed uniqueness.
5. Commission reversal writer — one service function per family or shared helper producing `CommissionReversal` rows; consumers unchanged in D.3 (reporting netting flagged for reads).
6. `revenue-operations` (and any FLE-sum readers) — subtract `PAYMENT_REFUNDED` amounts.

## 14. Required Tests

- Full refund → PAYMENT_REFUNDED FLE with exact amount; sale+txn REFUNDED; all three commission families get reversal rows = original amounts; originals untouched.
- Partial refund → txn stays SUCCESS; reversal proportional; second partial accumulates; cumulative cap enforced (never claw back > original).
- Replay: same `refundReference` twice → exactly one `PaymentRefund` + one reversal set (P2002 path).
- Concurrent refund requests → one succeeds; Σ refunds ≤ amount.
- Refund after rate change → reversal = original `amountCents`-derived, not current agreement rate.
- No-attribution payment refund → refund succeeds, zero reversals.
- Refunded txn can't be flipped back to SUCCESS by webhook replay.
- Tenant: refund request for another business's txn → 403.
- Subscription revenue reads net reversals.
- Commission reversal after commission PAID → reversal recorded, payout math nets negative (or flagged state — see §15).

## 15. Owner Policy Decisions

| # | Question | Policy state | Recommendation |
|---|---|---|---|
| 1 | Proportional partial-refund clawback | Not literal in PD-06 — "nets against the same reversal" implies proportional | **Recommended default: proportional EX-VAT** — flag for confirmation, not blocking |
| 2 | Subscription state after full refund | Outside PD-04 (entitlement, not record) | **Recommended: leave ACTIVE in D.3**, audit-note the refund; revocation → D.4/D.5 |
| 3 | Refund after commission already PAID out | Unspecified | Recommended: reversal nets future payouts (negative-forward), no retro-rewrite |
| 4 | Convenience-fee refundability | PD-04 explicitly deferred | Keep out of scope — order-side, not subscription-side anyway |
| 5 | Refund timing after 14-day lock | Unspecified | Reversal regardless of lock state; lock governs payoutability not reversibility |

Minimum for implementation: **confirm #1 and #2 as recommendations** (or accept defaults). Not blockers — defaults are the defensible readings.

## 16. Explicit D.4/D.5 Items Left Outside Scope

- Activation self-heal, subscription amount coverage, 30-day hardcode, duplicate-subscription dedupe (D.4)
- Renewal machinery + renewal-refund interactions (D.5)
- Dashboard read-model alignment beyond netting (D.6)
- Billing unlock (D.7)
- Irembo/PesaPal refund handling — parked; the parked webhook has no refund reversal either

## 17. Recommended Implementation Sequence

1. Schema: `PaymentRefund` + `CommissionReversal` + migration → rehearsal DB.
2. `RefundService.processRefund` with atomic over-refund guard + per-family reversal writer.
3. `logBillingEvent` idempotencyKey/amount override → refund FLEs keyed by `refundReference`.
4. Wire `payments/refunds.ts` → service; add webhook REFUNDED→service path + status-transition guard.
5. Reversal-aware reads for subscription revenue.
6. Tests §14 → full suite → build → report.

## 18. Risk Assessment

| Risk | Level | Mitigation |
|---|---|---|
| Double provider refund on concurrent requests | **P0** | Atomic in-tx refund-row claim + `refundReference @unique` |
| Over-refund beyond original | **P0** | `Σ refunds ≤ amountCents` enforced in same transaction as insert |
| Commission over-clawback | **P0** | Reversal cap per commission; unique (refund, source) keys |
| Ledger double-netting on replay | **P0** | Refund-scoped `idempotencyKey` |
| Delayed SUCCESS webhook reviving REFUNDED | **P1** | Status-transition guard in webhook |
| Wallet/payout accounting drift | **P1** | Reversal-aware payout math; negative-forward for post-PAID clawbacks |
| Subscription access after full refund | **P2** | Owner flag — documented ACTIVE default |

---

**VERDICT: READY FOR D.3 IMPLEMENTATION** — with the two flagged defaults (proportional clawback; subscription stays ACTIVE) treated as owner-confirmable recommendations rather than blockers.
