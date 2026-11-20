# STAGE 7 — PAYMENT CALLBACK & SUBSCRIPTION INTEGRITY HARDENING

**Date:** 2026-11-20 · **Branch:** `integration/canonical-baseline-2026-11-17`
**Commits:** `4dbf01e` (implementation) + report commit

## 1. Root causes

- **R6.1:** `mtn-momo/callback.ts` performed an unconditional `subscription.update` (+30d, `startDate=now`, ACTIVE) whenever `transaction.subscriptionId` was set — reachable on every replayed callback → unlimited extension, resurrection of CANCELLED/SUSPENDED, reset of cycle-correct endDates. `irembo/webhook.ts` had the same pattern (+30d) and was the *only* irembo renewal mechanism (its txns are pre-linked, so engine paths no-op).
- **R6.2:** payment claim `updateMany {id, subscriptionId:null}` had no status/refund guard — a refund committing mid-transaction could extend on refunded money.
- **R6.3:** two concurrent first-activations (no existing sub) both passed `findFirst`→null and inserted two ACTIVE rows.

## 2. Subscription mutation inventory (post-fix)

| Path | Mechanism |
|---|---|
| `activateSubscription` / `renewSubscription` | tx + payment claim CAS `{subscriptionId:null, status:SUCCESS, refundedAmountCents}` + sub CAS + retry |
| `extendLinkedSubscriptionPayment` (NEW) | pre-linked payments (irembo): tx-state re-check, tenant match, SUSPENDED reject, idempotency (paymentReference + billingEvent inside retried tx), coverage, shared CAS extension |
| `processExpiredSubscriptions` / cancel / suspend | Stage-6 read-state CAS (unchanged) |
| Payment callbacks | **no subscription writes** — mtn callback reduced to status-sync + sale completion; irembo delegates to engine method |

## 3. Provider auth assessment

- **IremboPay:** HMAC-SHA256 signature (timestamp tolerance + timing-safe compare) + server-to-server `getInvoiceStatus` — strong; preserved. Added amount (`amount*100 >= amountCents`) + currency validation → 422 on mismatch.
- **MTN MoMo/IntoTouch callback:** no provider signature exists for this endpoint (IntoTouch webhook Basic-auth is a different route). Supported verification = server-side `InTouchService.getPaymentStatus` re-query — preserved; client claims never trusted. Post-fix the endpoint is replay-safe: status only transitions on actual change, terminal states immutable, no subscription writes.

## 4. Implementation summary

- Engine: claim guards (R6.2), `payment_state_changed_concurrently` explicit rejection, `extendLinkedSubscriptionPayment`, shared `casExtendSubscriptionRow`, P2002→conflict on create (R6.3).
- Migration `20261120000000_subscription_one_active_per_business`: DO-block pre-check (fails loudly on existing dup ACTIVE subs — ops must run the documented query pre-deploy) + partial unique index.
- Callbacks remediated as above; irembo extension self-heals on verified replays, permanent rejections acked 200, conflicts → 500 for provider retry.

## 5. Test results — disposable PG 16.15 @127.0.0.1:5544

45/45 migrations applied (incl. new index). `imboni_rehearsal` verified disposable/loopback; **stopped + datadir deleted + port verified closed**.

- **New suite `payment-callback-integrity.test.ts`: 12/12 PASS** — valid/invalid/replay MTN callbacks (subscription untouched, single event), valid/invalid-sig/replay/amount-mismatch/SUSPENDED/cross-tenant/concurrent Irembo webhooks, REFUNDED rejection, simultaneous first-activation → exactly 1 sub row, QUARTERLY duration derivation.
- **Regression: 285/285, 12/12 suites** — activation, renewal, concurrency, payment-lifecycle, commission, refund, entitlements ×2, order-engine, DBE hardening ×2, close-day.

## 6. Independent review — APPROVE-WITH-NOTES (no Critical/High in diff)

Verified: callback-write removal safe (no legit dependency — engine owns activation via verify-payment/intouch webhook); idempotency race airtight (CAS loser retries → sees paymentReference → no-op); claim guard can't break legit flows (all callers pre-set SUCCESS); index matches engine invariant; migration SQL valid.

| Sev | Finding | Disposition |
|---|---|---|
| MED* | `PaymentCompletionService` can resurrect REFUNDED tx/sale on stale SUCCESS (`not:'SUCCESS'` guards include REFUNDED) — pre-existing, mtn path dormant | **R7.1 new risk → Stage 8** |
| LOW-MED | P2002 on casExtend *update* path (non-ACTIVE→ACTIVE while another ACTIVE exists) not retried — legacy-data edge only | R7.2 backlog |
| LOW | Irembo overpayment accepted (`>=`); empty currency bypasses check | R7.3 informational |
| LOW | Test gaps: no direct R6.2 claim-guard test, no FAILED→SUCCESS transition test | R7.4 informational |

## 7. Risk register

| ID | Sev | Status |
|---|---|---|
| R6.1 callback bypass | HIGH | **CLOSED** — no unconditional subscription writes remain outside engine |
| R6.2 claim status guard | MEDIUM | **CLOSED** |
| R6.3 first-activation race | LOW | **CLOSED** (DB-enforced) |
| R5.1 / R5.2–R5.7 / F3.2 / F4.3 / F1.3 / F4.4 | — | unchanged |
| **R7.1** PCS REFUNDED resurrection | MEDIUM | NEW — Stage 8 |
| **R7.2** casExtend P2002 retry gap | LOW-MED | NEW — backlog |
| **R7.3/R7.4** | LOW | NEW — informational |

## 8. Exclusions & preservation

No MFA/pendingToken/DB_GUARD/F2/DemandRadar/locales/signup/Customer-One-scope changes; no provider config/credentials/cron/infrastructure changes; preserve branches intact; workspaces untouched; canonical clean; no pushes.

## 9. Stage 8 recommendation

1. **R7.1:** PaymentCompletionService REFUNDED guard (`notIn:['SUCCESS','REFUNDED']`) + status-route audit (`intouch/status`, `momo/status`).
2. **R7.2:** wrap casExtend P2002 → conflict-retry.
3. Then R5.2 ops runbook + R5.3 public-intake decision; R5.6 trial-reader sweep; founder-gated items; F2 still blocked.

**Stopping — awaiting separate founder authorization.**
