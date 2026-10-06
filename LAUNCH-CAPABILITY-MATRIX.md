# Launch Capability Matrix — ImboniServe

**Produced by:** G1 — Scope Normalization
**Date:** 2025 (G1 gate)
**Basis:** codebase audit + `FULL-WORKFLOW-SIMULATION-REPORT.md` evidence

## Classification Legend

| Code | Meaning |
|------|---------|
| A | **ACTIVE — LAUNCH** — required for initial product, must work before Customer #1 |
| B | **SUPPORTED — VERIFY** — intended to remain; must be verified before "ready" |
| C | **DEFERRED — REQUIRED BEFORE C1** — must be completed before Customer #1 |
| D | **PARKED — FUTURE ACTIVATION** — preserved internally, must NOT be customer-visible |
| E | **BROKEN — REMEDIATION REQUIRED** — known genuine defect (G2) |
| F | **DEAD / OBSOLETE** — unused and outside intended architecture |

## Gate Mapping

| Gate | Purpose |
|------|---------|
| G1 | Scope normalization & exposure control (this gate) |
| G2 | Broken active-capability remediation |
| G3 | Payment/provider implementation & payment launch boundary |
| G4 | Supported-capability verification |
| G5 | Customer-facing WhatsApp completion & verification |
| G6 | Intelligence final validation |
| G7 | Production infrastructure |
| G8 | Customer #1 rehearsal |

## Matrix

| Capability | Classification | Customer-visible? | Required Before C1? | Known Defect? | Next Gate | Evidence |
|---|---|---|---|---|---|---|
| Business signup & onboarding | A | Yes (public `/signup`) | Yes | None — referralCode fix verified | G4 re-verify | `pages/signup.tsx`, sim WF-A |
| Menu management / AI Menu Builder | A | Yes | Yes | None known | G4 | `dashboard/menu*`, `menu-builder.tsx`, sim WF-A |
| QR in-venue ordering | A | Yes (`/order`) | Yes | None known | G4 re-verify | sim WF-channels |
| QR remote / pre-order | B | Yes | Yes | Slot/capacity paths partially verified | G4 | `draft.ts` preorder path, sim surface sweep |
| Staff POS ordering (`/api/sales` → SalesService) | A | Staff-facing | Yes | None known | G4 re-verify | sim WF-B |
| WhatsApp staff-assisted ordering | A | Staff-facing | Yes | **Yes — bypasses SalesService spine** (E) | G2 | sim WF-whatsapp; `whatsapp-order.service.ts` |
| Kitchen dispatch / KDS / station routing | A | Staff-facing | Yes | None known | G4 re-verify | sim WF-B, WF-whatsapp |
| Service lifecycle (NEW→PREPARING→READY→DELIVERED) | A | Staff-facing | Yes | None known | G4 re-verify | sim WF-B |
| Order cancellation | A | Staff-facing | Yes | None — paid-order refusal verified | — | sim WF-C |
| InTouch payments (Tap & Leave, reservation deposit) | A | Yes (`order/checkout`) | Yes | Not yet verified end-to-end | G3 | `api/checkout/tap-and-leave.ts`, `api/reservations/[id]/deposit/initiate.ts` |
| Cash / manual payment recording | A | Yes | Yes | None known | — | sim WF-B/C |
| MTN/Airtel MoMo tender recording + `momo/initiate` (direct carrier API) | B | Yes | Yes | Provider-boundary question (direct API vs InTouch) | G3 | `momo.service.ts`, `MoMoPaymentFlow.tsx` |
| Revenue reporting / close-day | A | Staff-facing | Yes | None — canonical `completedRevenueWhere` verified | G4 re-verify | sim WF-B revenue truth |
| Tenant isolation | A | — | Yes | None — verified both directions | — | sim WF-F |
| Multi-branch / portfolio substrate | B | Staff-facing | Yes | None known | G4 | sim WF-G |
| Partner / marketer network (application→commission→reconciliation) | A | Yes | Yes | **Yes — PartnershipAgreement/PartnerAgreement mismatch** (E) | G2 | sim WF-partner; `founder-code.service.ts`, irembo webhook commission path |
| TicketEvent spine | A | — | Yes | None known | G6 | sim WF-E |
| HeartPulse / HIE | A | — | Yes | None known | G6 | sim WF-E |
| IntelligenceReport / IKB / KnowledgeEntry | A | Staff-facing | Yes | None known | G6 | sim WF-E |
| Daily Briefing / Copilot | A | Staff-facing | Yes | None known | G6 | sim WF-E (truthful answers verified) |
| Service Replay / DIE evidence | B | Staff-facing | — | Not exercised deeply | G6 | `die/`, `service_replay` |
| Smart Dining Slips | B | Yes (customer-facing receipts) | Yes | **Yes — generation can fail during onPaymentSuccess** (E) | G2 | sim WF-D finding |
| Reservations | B | Yes | Yes | Surface-verified only | G4 | sim surface sweep |
| Loyalty & rewards | B | Yes | Yes | Surface-verified only | G4 | sim surface sweep |
| Tipping | B | Yes | — | Enablement gate at API layer, not service | G4 | sim surface sweep |
| Customer feedback | B | Yes | — | Not exercised | G4 | `feedback/*` routes |
| Promotions / Happy Hours | B | Yes | — | Not exercised | G4 | `promotions.tsx` |
| Campaigns / content feed (`/discover`, CMS) | B | Yes | — | Attribution path verified; full journey not | G4 | sim WF-channels postAttribution |
| CRM / contacts | B | Staff-facing | — | Not exercised | G4 | `crm.tsx`, `contacts*` |
| Hotel mode | B | Staff-facing | — | Not exercised | G4 | `hotel.tsx`, `api/hotel` |
| Inventory & recipes | B | Staff-facing | — | Not exercised (stock tracking only; procurement parked) | G4 | `inventory*`, `recipe-management.tsx` |
| Notifications / WhatsApp business alerts | B | Staff-facing | — | Not exercised | G4 | `notifications.tsx` |
| Split payment / settlement & reconciliation internals | B | Staff-facing | — | Not exercised | G4 | `settlement/*`, admin `reconciliation.tsx` |
| Subscriptions / trials / billing display | A | Yes | Yes | Payment initiation unwired from UI (dormant endpoints) | G3 | `billing/index.tsx` read-only; `initiate-payment.ts` no callers |
| Staff & roles / RBAC | A | Staff-facing | Yes | Permission gates verified in sim | G4 re-verify | sim WF-A/F |
| Customer-facing WhatsApp ordering | C | Not yet | **Yes (required before C1)** | Not implemented | G5 | Meta/customer WA path is log-only stub per Phase-1 report |
| PesaPal provider | D | No | No | — | G3 decision (reactivate or remove) | `pesapal.provider.ts.disabled` |
| IremboPay provider | D | No (removed from launch selection G1) | No | — | G3 | `irembopay.service.ts`, `api/payments/irembo/*` — code preserved |
| Supplier Marketplace + procurement (supplier portal, POs, GRN, auto-reorder, `/store`) | D | No (nav/onboarding/marketing removed G1) | No | — | G8 future | `supplier-portal.tsx`, `admin/marketplace.tsx`, `api/marketplace/*`, `auto-reorder.tsx` |
| Site Builder | D | No (never in nav; marketing removed G1) | No | — | G8 future | `site-builder.tsx`, `api/addons/site-builder` |
| Dead payment UI components (`PaymentFlow`, `PaymentMethods`, `PaymentMethodSelector`) | F | No | No | Unreferenced components | G3 cleanup decision | zero imports found |
| Dormant billing endpoints (`subscriptions/initiate-payment`, `credits/purchase`, `addons/*/purchase`) | B | No UI callers | Yes (billing must work) | Dormant — no UI wiring; card branch uses parked IremboPay | G3 | grep: no .tsx callers |

## Notes

- **"Customer-visible?"** reflects post-G1 state.
- `WEB` payment method removed from the public order draft enum and staff sale selector in G1; existing `WEB` historical records still render correctly (display labels preserved).
- Direct-carrier MoMo (`MoMoService` → MTN/Airtel developer APIs) is neither InTouch nor a parked provider — provider-boundary normalization is a **G3** decision.
- The Supplier signup enum value remains valid server-side (backend preserved); only onboarding UI exposure was removed.
