if (!process.env.DATABASE_URL?.includes('127.0.0.1:5433/imboni_rehearsal')) { console.error('wrong db'); process.exit(1) }
import { PrismaClient } from '@prisma/client'
const prisma = new PrismaClient()
async function main() {
  const { getDailyBriefingView } = await import('../src/lib/daily-briefings/pilot-view')
  const biz = await prisma.business.findFirst({ where: { name: 'INTELLIGENCE REHEARSAL — DISPOSABLE' } })
  const v: any = await getDailyBriefingView({ businessId: biz!.id, period: 'today' })
  console.log('status:', v.status, '| reportId:', v.reportId, '| source:', JSON.stringify(v.source), '| confidence:', v.confidence)
  console.log('knowledge:', JSON.stringify(v.knowledge))
  console.log('highlight evidence[0]:', JSON.stringify(v.highlights[0]?.evidence?.[0]))
  console.log('problem evidence[0]:', JSON.stringify(v.problems[0]?.evidence?.[0]))
}
main().finally(async () => { await prisma.$disconnect(); process.exit(0) })
