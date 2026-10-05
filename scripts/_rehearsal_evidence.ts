if (!process.env.DATABASE_URL?.includes('127.0.0.1:5433/imboni_rehearsal')) { console.error('wrong db'); process.exit(1) }
import { PrismaClient } from '@prisma/client'
const prisma = new PrismaClient()
async function main() {
  const biz = await prisma.business.findFirst({ where: { name: 'INTELLIGENCE REHEARSAL — DISPOSABLE' } })
  const r = await prisma.intelligenceReport.findFirst({ where: { businessId: biz!.id } })
  const data = r!.data as any
  console.log('report row id:', r!.id)
  console.log('data.problems[0] evidence sample:', JSON.stringify(data.problems?.[0]?.evidence?.slice(0,3), null, 1))
  console.log('data.problems types:', data.problems?.map((p:any)=>p.type))
  console.log('data.serviceSummary:', JSON.stringify(data.serviceSummary))
  console.log('data.overallScore.dimensions:', data.overallScore?.dimensions?.map((d:any)=>({id:d.id,score:d.score,value:d.value})))
  const k = await prisma.knowledgeEntry.findMany({ where: { businessId: biz!.id }, select: { id: true, category: true, confidence: true, createdAt: true } })
  console.log('knowledge rows:', JSON.stringify(k, null, 1).slice(0, 1500))
}
main().finally(async () => { await prisma.$disconnect(); process.exit(0) })
