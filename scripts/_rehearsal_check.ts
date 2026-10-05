import { PrismaClient } from '@prisma/client'
const prisma = new PrismaClient()
async function main() {
  const biz = await prisma.business.findMany({ select: { id: true, name: true }, orderBy: { createdAt: 'asc' } })
  for (const b of biz) console.log(b.id, '|', b.name)
}
main().finally(() => prisma.$disconnect())
