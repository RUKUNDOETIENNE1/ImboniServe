# PRODUCTION PLATFORM-ADMIN ACCOUNT CENSUS — 2026-12-09

**Type:** Authorized read-only production account census (R3 forensic step).
**Authorization:** Founder-approved, per `TENANT-ADMIN-CROSS-BUSINESS-ACCESS-REMEDIATION-REPORT.md` §10.
**Boundary honored:** SELECT-only. No INSERT/UPDATE/DELETE/DDL. No migrations. No provisioning. No deployment. No git operations.

---

## 1. Target identification

| Item | Value |
|---|---|
| Database | Supabase Postgres 17.6 (aarch64), database `postgres`, schema `public` |
| Project ref | `dkhnocretmzpskadqhlq` — **confirmed production** per `docs/DB-DAILY-LOGICAL-BACKUP-WORKFLOW.md` ("approved production project"), `docs/DB-RECOVERY-PREFLIGHT.md` ("approved production ref"), `docs/customer-one/phase2/D1-PRODUCTION-RECONCILIATION-REPORT.md` |
| Connection | Session pooler `aws-1-eu-west-1.pooler.supabase.com` (credentials from `.env.production.local`; never printed or stored in this report) |
| db-guard classification | `REMOTE_PRODUCTION_LIKE`, fingerprint `22231d4536` |
| Correction to prior report | The investigation phase labeled this project "QA" based on the single `qa-owner@imboni.test` account. Repo governance docs **confirm it is the approved production project**; the lone account is a QA account *inside* production. This census is therefore a genuine production census. |

## 2. Execution record

| Item | Value |
|---|---|
| Executed at | 2026-12-09T09:52:21Z (main census); supplementary queries ~09:55–10:00Z same session pattern |
| Client | Node.js `pg` (repo `node_modules`), single connection, `statement_timeout=30s` |
| Read-only enforcement | **Every query wrapped in `START TRANSACTION READ ONLY` … `COMMIT`; `SHOW transaction_read_only` verified `= on` inside each transaction before the SELECT ran.** Only SELECT statements were ever sent. No write was attempted. |
| SQL source | Exact forensic queries from remediation report §10 (queries 1–5), adapted only to omit the `"isPlatformAdmin"` column from Q1 because the migration is **not applied** (column confirmed absent — see §4). Plus two supplementary read-only interpretation queries (single-user detail, SecurityEvent type distribution, `_prisma_migrations` tail). |

## 3. Census results

### Accounts assessed

| Metric | Value |
|---|---|
| Total `User` rows | **1** |
| Active users | 1 |
| Users with `businessId IS NULL` | **0** |
| Distinct businesses (`Restaurant` rows) | 1 |

The single account: `qa-owner@imboni.test` — active, `roles={OWNER}`, created 2026-10-06, associated with the single business. No other personal data retrieved or reported.

### ADMIN-role findings

| Query | Result |
|---|---|
| Q1 — accounts with `'ADMIN' = ANY(roles)` | **0 rows** |
| Q2 — tenant ADMIN / unassociated ADMIN / total | **0 / 0 / 0** |
| Q5 — active ADMIN users | **0 rows** |

**No account in production holds the `ADMIN` role value — tenant-associated or otherwise.**

### `isPlatformAdmin` designation findings

- `information_schema.columns` check: **column does not exist** — migration `20261208120000_user_is_platform_admin` has NOT been applied to production (expected; deployment not authorized).
- Consequently **zero accounts carry any platform-admin designation**. There is currently **no legitimate platform administrator account** in production.

### Escalation / access-event evidence

| Evidence | Result |
|---|---|
| Q4 — SecurityEvent STAFF_CREATE/STAFF_UPDATE/PERMISSION_DENIED with ADMIN metadata | **0 rows** |
| SecurityEvent table total | 53 rows — all auth events: `LOGIN_FAILED`×24, `MFA_OTP_SENT`×12, `MFA_OTP_VERIFIED`×8, `LOGIN_SUCCESS`×7, `MFA_OTP_FAILED`×2 (span 2026-10-06 → 2026-11-30) |
| STAFF_CREATE / STAFF_UPDATE / STAFF_DELETE events ever | **0** |

No staff-management or role-escalation events exist in the log. (Caveat carried from the investigation: successful admin/CFO/CEO access is not logged — absence of logs is not proof of absence of access. However, with zero ADMIN accounts and one OWNER account, there is no principal that could have exercised platform authority.)

## 4. Classification of findings

### CONFIRMED — no existing-account exposure

**The exposed population is empty.** No tenant account holds `ADMIN`; no unassociated account exists; no account could satisfy the old `roles.includes('ADMIN')` platform gate. There is no live cross-business data exposure *through existing accounts*.

### POTENTIAL exposure — the vulnerable code path remains deployed

Independent of account state, the **deployed build predates the M1 fix** (asset-fingerprint evidence in the investigation report). The staff endpoints on the deployed version still accept `role:"ADMIN"`. Any *future* tenant signup could self-assign ADMIN and reach platform-wide endpoints **today**. The census clears existing accounts; it does not close the open door. Exposure window remains open until R1+R2 deploy.

### Accounts requiring founder review

1. **`qa-owner@imboni.test` is the ONLY account in the production database.** If production is expected to have real customers, either the app is pre-launch/early or signups are not persisting — founder should confirm this is expected.
2. **Zero platform administrators exist.** After R1+R2 deploy, *everyone* — including legitimate internal staff — gets 403 on all 88 platform endpoints until explicit provisioning (`isPlatformAdmin=true`). Provisioning must create the first platform admin; there is no incumbent to preserve.
3. **No `ADMIN` accounts to remediate** — the census simplifies provisioning: the legitimate set must be *decided and created*, not selected from existing ADMIN holders.

## 5. Integrity confirmation

- All statements were SELECTs inside verified `READ ONLY` transactions; `SHOW transaction_read_only` returned `on` before every query.
- No INSERT/UPDATE/DELETE/TRUNCATE/ALTER was issued or attempted.
- No migration executed; `_prisma_migrations` was read-only inspected (latest applied: `20261008120000_dbe_experience_fields` et al., Oct 2026).
- No schema or record modified. No credentials, tokens, or connection strings appear in this report.
- Git untouched; no staging/commit/push.

## 6. Impact on remediation sequence

| Step | Status after census |
|---|---|
| R3 account census | ✅ **DONE** — population empty |
| Decide legitimate platform-admin set | ⏳ Still required — must be *created*, not selected (recommend founder-designated internal accounts only) |
| Apply migration `20261208120000_user_is_platform_admin` | ⏳ Pending authorization |
| Deploy R1+R2 code | ⏳ Pending authorization — **closes the still-open exploitation window** |
| Provision `isPlatformAdmin=true` | ⏳ After migration+deploy, before/with admin access restoration |

**Bottom line:** production accounts are clean — but the deployed code is still exploitable by any new signup. The longer R1+R2 deployment is delayed, the larger the window for a first real tenant to mint a platform ADMIN. Recommend prioritizing deployment authorization.

---

*Census executed read-only against approved production project `dkhnocretmzpskadqhlq`. Stopping here — awaiting further founder authorization.*
