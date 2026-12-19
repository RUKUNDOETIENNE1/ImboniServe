import { prisma } from '@/lib/prisma'

/**
 * Canonical platform-administrator identity check.
 *
 * Platform authority is an explicit, server-side property of the user RECORD
 * (`User.isPlatformAdmin`), never inferred from the tenant role array
 * (`User.roles` — where `ADMIN` is a legacy enum value that tenant staff APIs
 * must not be able to grant) and never from `businessId`.
 *
 * Always reads the current account from the database: JWT/session claims are
 * not trusted, so revocation (flag cleared, account deactivated) takes effect
 * on the very next request.
 *
 * Fails closed: unknown/missing user, inactive account, or any value other
 * than a strict boolean `true` yields null. Database errors propagate to the
 * caller, which must deny.
 */
export interface PlatformPrincipal {
  userId: string
  email: string
}

export async function verifyPlatformAdmin(userId: unknown): Promise<PlatformPrincipal | null> {
  if (typeof userId !== 'string' || userId.length === 0) return null
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, email: true, isActive: true, isPlatformAdmin: true },
  })
  if (!user || user.isActive !== true || user.isPlatformAdmin !== true) return null
  return { userId: user.id, email: user.email }
}

/**
 * Same decision as verifyPlatformAdmin, for call sites that already loaded the
 * full user record from the database in the same request (never a JWT/session
 * claim). Strict: only an active account with isPlatformAdmin === true passes.
 */
export function isPlatformAdminRecord<T extends { isActive?: boolean | null; isPlatformAdmin?: boolean | null }>(
  user: T | null | undefined
): user is T {
  return !!user && user.isActive === true && user.isPlatformAdmin === true
}
