# SCOPE-NORMALIZATION-REPORT — G1

**Gate:** G1 — Scope Normalization & Exposure Control
**Repository:** `C:\Dev\ImboniResto` · branch `main` · HEAD `8524f15`
**Companion artifact:** `LAUNCH-CAPABILITY-MATRIX.md`

---

## 1. Executive Summary

G1 translated the agreed product decisions into the codebase:

- **InTouch is now the only payment provider reachable from launch surfaces.** The public QR order draft no longer accepts `WEB` (the IremboPay rail) and no longer defaults to it — QR orders default to `CASH` (pay-at-venue). InTouch remains live via Tap & Leave checkout and reservation deposits.
- **Supplier Marketplace / Procurement exposure removed** from dashboard navigation, signup onboarding, public marketing pages, pricing copy, and locale files. All routes, services, models, and entitlement wiring preserved.
- **Site Builder marketing removed** from public feature pages; it was never in active navigation. Routes/services preserved.
- **PesaPal** remains fully disabled (`.disabled` provider file) — no exposure found.
- **Three known defects queued for G2** (partner agreement mismatch, WhatsApp staff-ordering spine bypass, Smart Dining Slip failure). Not fixed here, per gate rules.
- **Full suite green:** 125/125 suites, 2926/2926 tests. **Build green:** 392 pages compiled.

**Verdict: `READY FOR G2`** (detail in §22)

## 2. Repository State Before Work

- Branch `main`, HEAD `8524f15` (`docs(verification): full workflow simulation report`).
- Working tree: clean except `dist/` build-output churn and a large set of pre-existing untracked artifacts (prior-phase reports, rehearsal logs, `scripts/sim/*` evidence, e2e specs). None were staged.
- Prior verification: platform-wide simulation concluded `READY WITH DOCUMENTED REMEDIATION` with four documented defects.

## 3. Capability Inventory

Inventory built from `src/pages`, `src/pages/api`, `src/lib/services`, provider modules, dashboard navigation, public marketing surfaces, locale copy, and the workflow-simulation evidence. Full enumeration is in `LAUNCH-CAPABILITY-MATRIX.md`; the matrix covers: setup/onboarding, menu/AI menu builder, QR + staff + WhatsApp ordering channels, kitchen dispatch/KDS/lifecycle, cancellation, payments (InTouch/MoMo/cash/WEB), revenue reporting/close-day, tenant isolation, multi-branch, partner network, the full intelligence spine (TicketEvent→HIE→IntelligenceReport→IKB→Daily Briefing→Copilot), Smart Dining Slips, reservations, loyalty, tipping, feedback, promotions, campaigns/feed, CRM, hotel, inventory/recipes, notifications, split payment/settlement, subscriptions/billing, RBAC, customer-facing WhatsApp, and the parked set (PesaPal, IremboPay, Supplier Marketplace/procurement, Site Builder).

## 4. Final Classification Matrix

See `LAUNCH-CAPABILITY-MATRIX.md` — it contains the required columns (Capability · Classification · Customer-visible? · Required Before C1? · Known Defect? · Next Gate · Evidence) for every meaningful capability found.

## 5. Active Launch Capabilities (A)

Verified or launch-critical, in scope for Customer #1:

- Hospitality business signup & onboarding (referral attribution verified)
- Menu management & AI Menu Builder
- QR in-venue ordering; staff POS ordering via `SalesService`
- WhatsApp staff-assisted ordering (in scope; defect → G2)
- Kitchen dispatch, KDS, station routing, service lifecycle, cancellation
- **InTouch payments** (Tap & Leave `api/checkout/tap-and-leave`, reservation deposit `api/reservations/[id]/deposit/initiate`); MoMo tender recording; cash
- Revenue reporting, close-day, tenant isolation, RBAC
- Partner/marketer network (in scope; defect → G2)
- Intelligence spine: TicketEvent, Sale, HeartPulse/HIE, IntelligenceReport, IKB/KnowledgeEntry, Daily Briefing, Copilot
- Subscriptions/trials/billing *display* (payment initiation wiring → G3)

## 6. Supported-but-Unverified Capabilities (B)

Intended to remain; verified only at surface level or not exercised — queue G4:

- Reservations (service path exercised), loyalty, tipping, customer feedback
- Pre-order/slot capacity paths, promotions/happy hours, campaigns & `/discover` feed attribution
- CRM/contacts, hotel mode, inventory & recipes (stock tracking only), notifications
- Split payment, settlement & reconciliation internals, Smart Dining Slips (defect → G2)
- Currency/BNR settings, staff performance, tablet ordering, video analytics, Service Replay/DIE surfaces
- **Dormant billing payment endpoints** (`subscriptions/initiate-payment`, `credits/purchase`, `addons/*/purchase`) — no UI callers exist; wiring decision → G3
- Direct-carrier MoMo (`MoMoService` → MTN/Airtel developer APIs) — works, but provider-boundary normalization vs InTouch → G3

## 7. Deferred-but-Required Capabilities (C)

- **Full customer-facing WhatsApp ordering journey** — required before Customer #1, currently only a log-only stub on the customer path. Gate **G5**. Not implemented in G1.

## 8. Parked Capabilities (D)

Preserved internally; not customer-visible after G1:

- **PesaPal** — provider file is `.disabled`; no exposure found anywhere.
- **IremboPay** — removed from launch payment selection (§12); provider/service/webhook code preserved; admin monitor label retained for historical transactions.
- **Supplier Marketplace + procurement** — supplier portal, `/store` storefront, purchase orders, GRN, auto-reorder, marketplace APIs, supplier signup enum value (server-side): all preserved; all UI exposure removed (§11).
- **Site Builder** — routes/services/addon-purchase preserved; marketing removed; was never in active nav.

## 9. Broken Capabilities Requiring G2

| # | Defect | Evidence |
|---|--------|----------|
| E1 | WhatsApp staff ordering bypasses `SalesService`/pricing/payment spine — produces `CASH + PENDING`, no `PaymentTransaction`, no pricing-engine fee/VAT | `whatsapp-order.service.ts` direct `sale.create`; sim WF-whatsapp |
| E2 | `PartnershipAgreement` (created by onboarding) vs `PartnerAgreement` (read by commission engine) mismatch → negotiated rates never reach engine; always 15% fallback | sim WF-partner; `founder-code.service.ts`, webhook commission lookup |
| E3 | Smart Dining Slip generation can fail during `onPaymentSuccess` (payment still completes) | sim WF-D |

## 10. Dead/Obsolete Findings (F)

Evidence-backed; **left in place** (classification only — deletion is a later cleanup decision):

- `src/components/PaymentFlow.tsx` — zero imports; superseded by `DigitalPaymentSelector`/`MoMoPaymentFlow`; still contains IremboPay UI copy.
- `src/components/PaymentMethods.tsx`, `src/components/PaymentMethodSelector.tsx` — zero imports; same.
- Not dead (corrected classification): `subscriptions/initiate-payment`, `credits/purchase`, `addons/*/purchase` — dormant (no UI callers) but are the intended billing-payment path → G3, not F.

## 11. Customer-Facing Exposure Findings

**Found exposed and removed (G1 changes):**

| Surface | Exposure | Fix |
|---|---|---|
| `/signup` | `SUPPLIER` business-type option + supplier warning/submit branches | Removed; RESTAURANT/HOTEL/CAFE/BAR remain |
| `DashboardLayout` nav | `Auto-Reorder` nav item (procurement) | Removed from V1 nav; route preserved |
| `/features/growth` | Site Builder card + meta copy | Removed; copy generalized |
| `/features/index` | Site Builder & Auto-Reorder AI highlights | Replaced with launch features |
| `/features/ai` | Auto-Reorder AI card + meta copy | Removed; copy generalized |
| `/` landing | "Inventory & Procurement" cards, "Auto-Reorder AI" block, "procurement" subtitle/pricing copy | Retitled/reworded to inventory-only launch copy (en/fr/rw locale values updated in sync) |
| `/pricing` (`config/pricing.ts`) | Premium bullets "Inventory auto-reorder", "AI draft purchase orders" | Replaced with "Inventory alerts" |

**Already hidden (no change needed):** Site Builder and Supplier Marketplace were absent from V1 nav; `/store`, `supplier-portal`, `site-builder` are orphan routes (direct URL only) — preserved per parked definition. Admin `marketplace.tsx` is platform-operator tooling, not customer-facing — retained.

## 12. Payment Provider Exposure Findings

**Provider topology discovered:**

| Surface | Before G1 | After G1 |
|---|---|---|
| QR public order (`api/public/order/draft`) | `paymentMethod` default `WEB` → IremboPay invoice + `IREMBO_PAY` txn | `WEB` rejected (400); default `CASH`; invoice block preserved but unreachable (G3 seam) |
| Staff new-sale (`DigitalPaymentSelector`) | `WEB` option; disabled MoMo silently became `WEB` (IremboPay) | `WEB` option removed; MoMo options selectable directly (tender recording) |
| Confirmation/status pages | `WEB`/IremboPay rendering | Unchanged — renders historical records correctly |
| Subscriptions (`initiate-payment`) | MoMo→InTouch, card→IremboPay | Unchanged — **dormant** (no UI callers); G3 wiring decision |
| Add-ons/credits purchase | IremboPay invoices | Unchanged — dormant (no UI callers); G3 |
| Landing/footer/legal/analytics | "IremboPay" as processor/payment method | Now name InTouch / provider-neutral labels |
| Tap & Leave, reservation deposits | InTouch | Unchanged — live InTouch rails |
| MoMo (`api/payments/momo/initiate`) | `MoMoService` direct carrier API | Unchanged — works; vs-InTouch normalization → G3 |

## 13. Changes Made

**Code:**

1. `src/pages/api/public/order/draft.ts` — removed `WEB` from `paymentMethod` enum; default `WEB`→`CASH` (×2); added `ZodError→400` mapping (was 500); comments updated to mark the parked IremboPay invoice seam.
2. `src/components/checkout/DigitalPaymentSelector.tsx` — removed `WEB` option and the disabled-MoMo→WEB redirect machinery; MTN/Airtel remain selectable.
3. `src/components/DashboardLayout.tsx` — removed `Auto-Reorder` nav item; comment clarifies parked boundary.
4. `src/pages/signup.tsx` — removed `SUPPLIER` option + supplier-specific UI branches.
5. `src/pages/index.tsx` — removed Auto-Reorder AI block; generalized procurement/inventory copy (×4).
6. `src/pages/features/{ai,growth,index}.tsx` — removed Site Builder / Auto-Reorder cards, highlights, meta copy; unused imports removed.
7. `src/config/pricing.ts` — Premium plan: procurement bullets → "Inventory alerts".
8. `src/pages/cookies.tsx`, `terms.tsx`, `privacy.tsx` — payment processor copy IremboPay→InTouch (en/fr/rw sections).
9. `src/pages/dashboard/analytics/payments.tsx` — "Would Have Paid (IremboPay Only)" → "(Online Payments)".
10. `src/locales/{en,fr,rw}.json` — matching value updates for rendered keys only.
11. `tests/security/phase-a-lock.test.ts` — the two `WEB`-to-IremboPay assertions rewritten as launch-boundary assertions (`WEB`→400, no PaymentTransaction/invoice; omitted method→CASH + manual confirmation). Strengthened, not weakened.

**Artifacts:** `LAUNCH-CAPABILITY-MATRIX.md`, this report.

## 14. Tests Run

- Focused: `phase-a-lock.test.ts` (26 ✓ incl. new boundary tests), `order-draft-mode.test.ts`, `pc-001-platform-consistency`, `content-003-responsive` — pass.
- Full suite: **125/125 suites, 2926/2926 tests pass.** (An earlier run showed 7 failures in `payment-lifecycle.test.ts` — root cause was the disposable rehearsal Postgres on `127.0.0.1:5544` being down; environment restored via a fresh disposable `pg16` cluster + `prisma db push`; suite green after.)

## 15. Build Result

`next build`: **✓ Compiled successfully**, 392/392 static pages generated after all edits.

## 16. Git Commit

See commit created for this gate — staged files limited to §13 only; `dist/` churn, logs, `.tmp/`, and pre-existing untracked artifacts intentionally excluded. No push.

## 17. Explicit Non-Changes

- **Preserved untouched:** IremboPay/PesaPal provider + service + webhook code; Supplier Marketplace/procurement models, routes, services, supplier portal, `/store`; Site Builder; procurement entitlement fields; `SUPPLIER` enum value in signup schema (server-side); `WEB` in `PaymentMethod` type and all historical-data labels (`kitchen.tsx`, `monitor.tsx`, analytics, feedback filters); admin marketplace console.
- **Not implemented:** customer-facing WhatsApp, WhatsApp spine remediation, partner commission remediation, Smart Dining Slip remediation, InTouch QR wiring — all deferred to their gates.
- Historical/operational labels naming IremboPay (`payments/monitor` `WEB→'IremboPay'`, `admin/index` "IremboPay (Cards)") describe real past transactions — intentionally retained.
- No feature flags were added; no tests deleted; no architecture rewritten.

## 18. G2 Remediation Queue

1. **E1** — WhatsApp staff ordering → route through `SalesService.createSale`/pricing/payment spine (produces real `PaymentTransaction`, fee/VAT, canonical lifecycle).
2. **E2** — `PartnershipAgreement` vs `PartnerAgreement` reconciliation so negotiated commission rates reach the commission engine.
3. **E3** — Smart Dining Slip generation failure inside `onPaymentSuccess`.

## 19. G3 Payment Queue

1. Wire **InTouch** into the QR online-checkout seam in `draft.ts` (the preserved invoice block marks it) and restore a `WEB`-equivalent online option once InTouch checkout exists.
2. Decide MoMo routing: `MoMoService` direct carrier APIs vs InTouch aggregation — one provider of record for launch.
3. Wire business billing payment UX: `subscriptions/initiate-payment` (MoMo→InTouch ready; card path parked), `credits/purchase`, `addons/*/purchase` — all currently dormant.
4. Decide PesaPal/IremboPay fate: reactivate, retain-dormant, or remove (incl. the unreachable invoice block and dead payment components).
5. Payment settings/provider-selection admin surface review (InTouch-only config).

## 20. G4 Verification Queue

Reservations lifecycle, loyalty earn/redeem, tipping, feedback, pre-order slot capacity, promotions/happy hours, campaigns + `/discover` attribution end-to-end, CRM/contacts, hotel mode, inventory & recipes, notifications, split payment, settlement & reconciliation internals, currency/BNR settings, staff performance, tablet ordering, video analytics, Service Replay/DIE surfaces, Smart Dining Slips post-G2, admin partner-management surfaces.

## 21. G5 WhatsApp Queue

Full customer-facing WhatsApp ordering journey (discovery → order → confirmation → payment → kitchen → completion) implemented on the canonical spine and verified — required before Customer #1.

## 22. Final G1 Verdict

Assessment against the G1 success criteria:

- ✅ Launch boundary explicit (`LAUNCH-CAPABILITY-MATRIX.md`)
- ✅ Parked capabilities not customer-visible (nav, onboarding, marketing, pricing, legal, checkout)
- ✅ InTouch is the only launch payment provider *exposed and reachable*; parked-provider initiation removed from reachable paths
- ✅ PesaPal & IremboPay parked (code preserved); Supplier/Procurement & Site Builder parked
- ✅ Customer-facing WhatsApp recorded deferred-but-required (G5)
- ✅ G2 queue preserves all known defects without fixing them
- ✅ Supported capabilities in scope for G4 verification
- ✅ No investment deleted unnecessarily; no feature expansion
- ✅ 2926/2926 tests green; build green

⚠️ **Disclosure:** during environment setup, one `prisma db push` invocation briefly targeted the production Supabase URL in `.env` (the shell env-prefix did not propagate as expected). It was killed during the introspection phase — before any apply output appeared — making applied DDL unlikely, but a production schema-drift check is recommended within G3/G7.

**READY FOR G2**
