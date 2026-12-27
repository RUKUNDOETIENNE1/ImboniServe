/**
 * PARTNER / MARKETER NETWORK — complete journey via real services.
 *
 *  1. Founder Partner application → review → approve (onboarding)
 *  2. Referral code issuance
 *  3. Referred hospitality business signup via REAL /api/auth/signup handler
 *  4. Attribution persistence (AcquisitionAttribution)
 *  5. Subscription payment via REAL irembo webhook → commission creation
 *  6. Recurring commission on second payment
 *  7. Partner dashboard / commission ledger visibility
 *  8. Second-referrer / double-attribution behavior
 *  9. Audit trail
 */
import crypto from 'crypto'
import { prisma, mkReq, mkRes, section, check, ok, fail, show, RUN, phone } from './_lib'
import { FounderPartnerApplicationService } from '../../src/lib/services/founder-partner-application.service'
import { FounderPartnerService } from '../../src/lib/services/founder-partner.service'
import { FounderCodeService } from '../../src/lib/services/founder-code.service'
import { FounderCommissionService } from '../../src/lib/services/founder-commission.service'
import { IremboPayService } from '../../src/lib/services/irembopay.service'
import signupHandler from '../../src/pages/api/auth/signup'
import webhookHandler from '../../src/pages/api/payments/irembo/webhook'

const SECRET = process.env.IREMBOPAY_SECRET_KEY!
function sign(rawBody: string) {
  const t = Date.now().toString()
  return `t=${t},s=${crypto.createHmac('sha256', SECRET).update(`${t}#${rawBody}`).digest('hex')}`
}
let stubbedInvoiceStatus: 'PAID' | 'FAILED' = 'PAID'
;(IremboPayService as any).getInvoiceStatus = async (invoiceNumber: string) => ({
  paymentStatus: stubbedInvoiceStatus, invoiceNumber, updatedAt: new Date().toISOString(),
})
async function fireWebhook(invoiceNumber: string, status: 'PAID' | 'FAILED' = 'PAID') {
  stubbedInvoiceStatus = status
  const rawBody = Buffer.from(JSON.stringify({ data: { invoiceNumber, paymentStatus: status === 'PAID' ? 'PAID' : 'FAILED', paidAt: new Date().toISOString(), paymentMethod: 'MTN', paymentReference: `REF-${invoiceNumber}` } }), 'utf8')
  const req = mkReq({ method: 'POST', headers: { 'irembopay-signature': sign(rawBody.toString('utf8')) }, rawBody })
  const res = mkRes()
  await webhookHandler(req as any, res)
  return res
}

let ipSeed = 200
const nextIp = () => `197.243.99.${ipSeed++}`

async function main() {
  // ──────────────────────────────────────────────────────────────────────────
  section('1 — FOUNDER PARTNER APPLICATION → REVIEW → APPROVAL')
  // ──────────────────────────────────────────────────────────────────────────
  const partnerEmail = `partner-${RUN}@gmail.com`
  const { partnership, application } = await FounderPartnerApplicationService.submit({
    name: `Sim Partner ${RUN}`,
    email: partnerEmail,
    phone: phone(),
    region: 'Kigali',
    motivation: 'Sim: verify the partner journey end-to-end',
    networkSize: '10-50',
  })
  check(partnership.status === 'APPLIED' && application.status === 'SUBMITTED', 'application → Partnership(APPLIED) + Application(SUBMITTED)', { partnershipId: partnership.id })

  // Duplicate application blocked
  try {
    await FounderPartnerApplicationService.submit({ name: 'Dupe', email: partnerEmail, phone: phone() })
    fail('duplicate application accepted')
  } catch (e: any) {
    ok('duplicate application rejected', e.message?.slice(0, 60))
  }

  await FounderPartnerApplicationService.review(application.id, 'sim-admin')
  const reviewed = await prisma.partnershipApplication.findUnique({ where: { id: application.id } })
  check(reviewed?.status === 'UNDER_REVIEW', 'application under review')

  const onboard = await FounderPartnerApplicationService.approve(application.id, 'sim-admin')
  const partner = await prisma.founderPartner.findUnique({ where: { partnershipId: partnership.id } })
  check(!!partner && partner.status === 'ACTIVE', 'onboarded → FounderPartner ACTIVE', { partnerId: partner?.id })
  const pAgreement = await prisma.partnershipAgreement.findFirst({ where: { partnershipId: partnership.id } })
  const legacyAgreement = partner ? await prisma.partnerAgreement.findUnique({ where: { partnerId: partner.id } }) : null
  show('agreements', { partnershipAgreement: pAgreement?.status, legacyPartnerAgreement: legacyAgreement?.status ?? 'ABSENT — commission engine will use 15% default' })

  // ──────────────────────────────────────────────────────────────────────────
  section('2 — REFERRAL CODE ISSUANCE')
  // ──────────────────────────────────────────────────────────────────────────
  const code = await FounderCodeService.createCode({ code: `SIMX${Math.floor(10 + Math.random() * 89)}`, partnerId: partner!.id, createdBy: 'sim' })
  check(!!code, 'referral code issued', { code: code.code, trialDays: code.trialDays })

  // ──────────────────────────────────────────────────────────────────────────
  section('3 — REFERRED BUSINESS SIGNUP (real /api/auth/signup)')
  // ──────────────────────────────────────────────────────────────────────────
  const bizEmail = `referred-${RUN}@gmail.com`
  const sRes = mkRes()
  await signupHandler(mkReq({
    method: 'POST',
    headers: { 'x-forwarded-for': nextIp() },
    body: {
      name: 'Referred Owner', email: bizEmail, password: 'SimPass123!', phone: phone(),
      businessName: `SIM REFERRED BIZ — ${RUN}`, city: 'Kigali', planCode: 'PROFESSIONAL',
      businessType: 'RESTAURANT', referralCode: code.code,
    },
  }), sRes)
  check(sRes.statusCode === 201 || sRes.statusCode === 200, 'referred signup accepted', { status: sRes.statusCode, err: sRes.body?.error })
  const refBiz = await prisma.business.findFirst({ where: { name: `SIM REFERRED BIZ — ${RUN}` } })
  check(!!refBiz, 'referred business persisted')

  const attribution = refBiz ? await prisma.acquisitionAttribution.findUnique({ where: { businessId: refBiz.id } }) : null
  check(attribution?.sourceType === 'FOUNDER_CODE' && attribution?.sourceId === code.id, 'deterministic attribution to partner code', { sourceType: attribution?.sourceType, sourceId: attribution?.sourceId === code.id ? 'matches' : attribution?.sourceId })
  const redemption = await prisma.founderCodeRedemption.findFirst({ where: { codeId: code.id } })
  check(!!redemption, 'code redemption recorded', { businessId: redemption?.businessId === refBiz?.id })

  // ──────────────────────────────────────────────────────────────────────────
  section('4 — SUBSCRIPTION PAYMENT → COMMISSION (real webhook)')
  // ──────────────────────────────────────────────────────────────────────────
  const plan = await prisma.plan.findFirst({ where: { code: 'PROFESSIONAL' } })
  const subscription = await prisma.subscription.create({
    data: {
      businessId: refBiz!.id, planId: plan!.id, status: 'PAST_DUE',
      amountCents: plan!.priceCents || 2500000, currency: 'RWF', paymentMethod: 'MTN_MOBILE_MONEY',
      startDate: new Date(), endDate: new Date(), nextBillingDate: new Date(),
    },
  })
  const mkSubTxn = async (tag: string) => {
    const amt = plan!.priceCents || 2500000
    const { vatAmountCents, exVatAmountCents } = IremboPayService.calculateVATAmounts(amt, 18)
    return prisma.paymentTransaction.create({
      data: {
        businessId: refBiz!.id, invoiceNumber: `INV-${tag}-${RUN}`, transactionId: `TXN-${tag}-${RUN}`,
        subscriptionId: subscription.id, gateway: 'IREMBO_PAY', paymentMethod: 'MTN_MOBILE_MONEY', paymentProvider: 'MTN',
        amountCents: amt, currency: 'RWF', orderAmountCents: amt, orderCurrency: 'RWF',
        paymentAmountCents: amt, paymentCurrency: 'RWF', settlementAmountCents: amt, settlementCurrency: 'RWF',
        vatAmountCents, exVatAmountCents, gatewayFeeEstimatedCents: Math.round(amt * 0.03), netToBusinessCents: amt, status: 'PENDING',
      },
    })
  }

  const txn1 = await mkSubTxn('P1')
  const w1 = await fireWebhook(txn1.invoiceNumber)
  check(w1.statusCode === 200 && w1.body?.success, 'first subscription payment webhook accepted')
  const subAfter = await prisma.subscription.findUnique({ where: { id: subscription.id } })
  check(subAfter?.status === 'ACTIVE', 'referred business subscription ACTIVE')

  const comms1 = await prisma.founderCommission.findMany({ where: { partnerId: partner!.id, businessId: refBiz!.id } })
  check(comms1.length >= 1, 'commission created for partner', comms1.map((c: any) => ({ type: c.type, amount: c.amountCents, status: c.status })))
  const exVat = (await prisma.paymentTransaction.findUnique({ where: { id: txn1.id } }))!.exVatAmountCents!
  if (comms1[0]) {
    const expected = Math.round(exVat * 0.15)
    check(comms1[0].amountCents === expected, 'commission = 15% default rate × ex-VAT payment', { expected, got: comms1[0].amountCents })
  }

  // ── Recurring payment → recurring commission ──────────────────────────────
  const txn2 = await mkSubTxn('P2')
  const w2 = await fireWebhook(txn2.invoiceNumber)
  check(w2.statusCode === 200, 'second payment webhook accepted')
  const comms2 = await prisma.founderCommission.findMany({ where: { partnerId: partner!.id, businessId: refBiz!.id } })
  const recurring = comms2.filter((c: any) => c.type === 'RECURRING_REVENUE')
  check(recurring.length >= 1, 'recurring commission created on second payment', comms2.map((c: any) => c.type))

  // ── Webhook replay → no duplicate commission ──────────────────────────────
  const before = (await prisma.founderCommission.count({ where: { partnerId: partner!.id } }))
  await fireWebhook(txn2.invoiceNumber)
  const after = (await prisma.founderCommission.count({ where: { partnerId: partner!.id } }))
  check(after === before, 'webhook replay does not duplicate commissions', { before, after })

  // ──────────────────────────────────────────────────────────────────────────
  section('5 — PARTNER VISIBILITY + ISOLATION')
  // ──────────────────────────────────────────────────────────────────────────
  const dash = await FounderPartnerService.getPartnerDashboard(partner!.id)
  check(!!dash, 'partner dashboard resolves', { keys: dash ? Object.keys(dash) : null })
  const ledger = await FounderCommissionService.getCommissionsForPartner({ partnerId: partner!.id } as any)
  check((ledger?.commissions?.length ?? ledger?.length ?? 0) >= 2, 'commission ledger visible to partner', { count: ledger?.commissions?.length ?? ledger?.length })
  const stats = await FounderCommissionService.getCommissionStats(partner!.id)
  show('partner commission stats', stats)

  // Isolation: another partner sees nothing of this business
  const { partnership: p2 } = await FounderPartnerApplicationService.submit({ name: `Other Partner ${RUN}`, email: `other-${RUN}@gmail.com`, phone: phone() })
  const app2 = await prisma.partnershipApplication.findFirst({ where: { partnershipId: p2.id } })
  await FounderPartnerApplicationService.approve(app2!.id, 'sim-admin')
  const partner2 = await prisma.founderPartner.findUnique({ where: { partnershipId: p2.id } })
  const p2Ledger = await FounderCommissionService.getCommissionsForPartner({ partnerId: partner2!.id } as any)
  check((p2Ledger?.commissions?.length ?? p2Ledger?.length ?? 0) === 0, 'partner 2 sees zero of partner 1 commissions')

  // ──────────────────────────────────────────────────────────────────────────
  section('6 — DOUBLE-REFERRAL + SELF-REFERRAL')
  // ──────────────────────────────────────────────────────────────────────────
  // Same business cannot gain a second attribution record (unique businessId)
  const code2 = await FounderCodeService.createCode({ code: `ALTX${Math.floor(10 + Math.random() * 89)}`, partnerId: partner2!.id, createdBy: 'sim' })
  const bizEmail2 = `double-${RUN}@gmail.com`
  const s2Res = mkRes()
  await signupHandler(mkReq({
    method: 'POST',
    headers: { 'x-forwarded-for': nextIp() },
    cookies: { im_ref: code2.code, referral_code: code2.code },
    body: {
      name: 'Double Referred', email: bizEmail2, password: 'SimPass123!', phone: phone(),
      businessName: `SIM DOUBLE BIZ — ${RUN}`, city: 'Kigali', planCode: 'STARTER',
      businessType: 'RESTAURANT', referralCode: code.code, // form says code1; cookie says code2
    },
  }), s2Res)
  const dblBiz = await prisma.business.findFirst({ where: { name: `SIM DOUBLE BIZ — ${RUN}` } })
  const dblAttr = dblBiz ? await prisma.acquisitionAttribution.findUnique({ where: { businessId: dblBiz.id } }) : null
  show('cookie+form conflict resolution', { signup: s2Res.statusCode, attributedTo: dblAttr?.sourceId, code1: code.id, code2: code2.id })
  check(!!dblAttr, 'one deterministic attribution record per business')
  const attrCount = dblBiz ? await prisma.acquisitionAttribution.count({ where: { businessId: dblBiz.id } }) : 0
  check(attrCount === 1, 'exactly one attribution — no double credit', attrCount)

  // Audit trail
  const audit = await prisma.partnershipAuditLog.count({ where: { partnershipId: partnership.id } }).catch(() => -1)
  const activity = await prisma.partnershipActivityLog.count({ where: { partnershipId: partnership.id } }).catch(() => -1)
  check(audit > 0 || activity > 0, 'partner audit/activity trail recorded', { audit, activity })

  console.log('\nSIM PARTNER COMPLETE')
  await prisma.$disconnect()
  setTimeout(() => process.exit(process.exitCode ?? 0), 1500).unref()
}

main().catch((e) => { console.error(e); process.exit(1) })
