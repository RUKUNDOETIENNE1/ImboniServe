import { PrismaClient } from '@prisma/client'
if (!process.env.DATABASE_URL?.includes('127.0.0.1:5433/imboni_rehearsal')) { console.error('wrong db'); process.exit(1) }
const prisma = new PrismaClient()
async function main() {
  const stale = ['cmuv2uddk0004phwm1rd3eopx','cmuv2udev0007phwm8fkpsybo','cmuv2uj090004fdajtafm4app','cmuv2uj1a0007fdaj064lc8ty']
  const r = await prisma.business.deleteMany({ where: { id: { in: stale } } })
  console.log('deleted stale businesses:', r.count)
  const left = await prisma.business.findMany({ select: { id: true, name: true } })
  console.log('remaining:', left.map(b => `${b.id}|${b.name}`).join(' ; '))
}
main().finally(() => prisma.$disconnect())
