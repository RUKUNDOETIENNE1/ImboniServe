/**
 * Idempotency Service
 * Prevents duplicate request processing and ensures consistent state
 * Phase 3: Operational Hardening
 */

import { prisma } from '@/lib/prisma'
import { Prisma } from '@prisma/client'
import type { NextApiRequest, NextApiResponse } from 'next'

export interface IdempotencyResult {
  isNew: boolean
  /** The key was used before with a DIFFERENT request body — never replay. */
  conflict?: boolean
  /** The key exists but no response was ever stored — a previous attempt is
   *  still in flight OR crashed/rolled back after acquiring the lock. */
  inFlight?: boolean
  /** Primary key of the IdempotencyKey row — lets callers bind follow-up
   *  writes (stamp, release) to the exact row they locked, not just the key. */
  rowId?: string
  /** Sale committed by the in-flight attempt (set inside its transaction). */
  saleId?: string | null
  /** When the lock row was created — lets callers distinguish a live
   *  in-flight request from a stale lock left by a crashed attempt. */
  createdAt?: Date
  existingResponse?: {
    statusCode: number
    body: any
  }
}

/** Deterministic JSON for payload comparison (key order, undefined dropped). */
function canonical(value: any): string {
  if (value === undefined) return 'null'
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  // JSONB storage drops undefined-valued keys; mirror that so a retry of the
  // same logical payload compares equal.
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`
}

export class IdempotencyService {
  /**
   * Check if request is duplicate and return cached response if exists
   * Otherwise, mark as processing
   */
  static async checkAndLock(
    key: string,
    businessId: string,
    endpoint: string,
    requestBody?: any
  ): Promise<IdempotencyResult> {
    try {
      // Check if key already exists
      const existing = await prisma.idempotencyKey.findUnique({
        where: { key },
      })

      if (existing) {
        // Keys are looked up globally but must belong to this business and
        // endpoint — a foreign-scope row is a conflict, never a replay.
        if (existing.businessId !== businessId || existing.endpoint !== endpoint) {
          return {
            isNew: false,
            conflict: true,
            rowId: existing.id,
            existingResponse: {
              statusCode: 409,
              body: { error: 'Idempotency key was already used with a different request' },
            },
          }
        }

        // A key reused with a different payload is a caller bug or abuse —
        // surface a conflict instead of replaying the wrong response.
        if (existing.requestBody != null && requestBody !== undefined
            && canonical(existing.requestBody) !== canonical(requestBody)) {
          return {
            isNew: false,
            conflict: true,
            rowId: existing.id,
            existingResponse: {
              statusCode: 409,
              body: { error: 'Idempotency key was already used with a different request' },
            },
          }
        }

        // Request already processed
        if (existing.responseBody && existing.statusCode) {
          return {
            isNew: false,
            rowId: existing.id,
            existingResponse: {
              statusCode: existing.statusCode,
              body: existing.responseBody,
            },
          }
        }

        // Request is being processed (race condition) or a previous attempt
        // crashed/rolled back after acquiring the lock without storing a
        // response. Flagged so callers can attempt stale-lock recovery.
        return {
          isNew: false,
          inFlight: true,
          rowId: existing.id,
          saleId: existing.saleId,
          createdAt: existing.createdAt,
          existingResponse: {
            statusCode: 409,
            body: { error: 'Request is being processed' },
          },
        }
      }

      // Create new idempotency record (24 hour expiry)
      const expiresAt = new Date()
      expiresAt.setHours(expiresAt.getHours() + 24)

      const created = await prisma.idempotencyKey.create({
        data: {
          key,
          businessId,
          endpoint,
          requestBody: requestBody || null,
          expiresAt,
        },
      })

      return { isNew: true, rowId: created.id }
    } catch (error: any) {
      // Unique constraint violation means another request created it
      if (error.code === 'P2002') {
        // Retry check
        const existing = await prisma.idempotencyKey.findUnique({
          where: { key },
        })

        if (existing && (existing.businessId !== businessId || existing.endpoint !== endpoint)) {
          return {
            isNew: false,
            conflict: true,
            rowId: existing.id,
            existingResponse: {
              statusCode: 409,
              body: { error: 'Idempotency key was already used with a different request' },
            },
          }
        }

        if (existing?.requestBody != null && requestBody !== undefined
            && canonical(existing.requestBody) !== canonical(requestBody)) {
          return {
            isNew: false,
            conflict: true,
            rowId: existing.id,
            existingResponse: {
              statusCode: 409,
              body: { error: 'Idempotency key was already used with a different request' },
            },
          }
        }

        if (existing?.responseBody && existing.statusCode) {
          return {
            isNew: false,
            rowId: existing?.id,
            existingResponse: {
              statusCode: existing.statusCode,
              body: existing.responseBody,
            },
          }
        }

        return {
          isNew: false,
          inFlight: true,
          rowId: existing?.id,
          saleId: existing?.saleId ?? null,
          createdAt: existing?.createdAt,
          existingResponse: {
            statusCode: 409,
            body: { error: 'Concurrent request detected' },
          },
        }
      }

      throw error
    }
  }

  /**
   * Store response for idempotency key. When `scope` is provided the write is
   * bound to business + endpoint as well as the key, so a response can never
   * land on a row owned by a different tenant or route.
   */
  static async storeResponse(
    key: string,
    statusCode: number,
    responseBody: any,
    scope?: { businessId: string; endpoint: string }
  ): Promise<void> {
    try {
      if (scope) {
        await prisma.idempotencyKey.updateMany({
          where: { key, businessId: scope.businessId, endpoint: scope.endpoint },
          data: { statusCode, responseBody },
        })
      } else {
        await prisma.idempotencyKey.update({
          where: { key },
          data: {
            statusCode,
            responseBody,
          },
        })
      }
    } catch (error) {
      console.error('[Idempotency] Failed to store response:', error)
    }
  }

  /**
   * Canonical payload comparison, mirroring the checkAndLock rule: a stored
   * NULL requestBody or an absent incoming payload cannot disprove identity,
   * so they match; otherwise canonical JSON must be equal.
   */
  static payloadsMatch(storedRequestBody: any, requestBody: any): boolean {
    if (storedRequestBody == null || requestBody === undefined) return true
    return canonical(storedRequestBody) === canonical(requestBody)
  }

  /**
   * Release an in-flight idempotency lock after a failed request (or recover
   * a stale one) so a legitimate retry is not blocked for the full 24h TTL.
   *
   * The delete is a single conditional statement and ALWAYS requires: the
   * key, the owning business and endpoint, no stored response, and no
   * stamped Sale (`saleId: null`). Pass `rowId` to additionally bind the
   * delete to one exact row (e.g. the row this request locked) so a
   * concurrent request's fresh re-lock of the same key is never touched.
   * A committed order's row is therefore never deleted — if a concurrent
   * transaction stamps the row first, the predicate no longer matches and
   * nothing is deleted. Pass `olderThan` for stale-lock recovery to
   * additionally require `createdAt < olderThan`.
   *
   * @returns the number of rows deleted (0 = nothing released).
   */
  static async release(
    key: string,
    businessId: string,
    endpoint: string,
    opts?: { olderThan?: Date; rowId?: string }
  ): Promise<number> {
    try {
      const result = await prisma.idempotencyKey.deleteMany({
        where: {
          key,
          businessId,
          endpoint,
          saleId: null,
          responseBody: { equals: Prisma.DbNull },
          ...(opts?.rowId ? { id: opts.rowId } : {}),
          ...(opts?.olderThan ? { createdAt: { lt: opts.olderThan } } : {}),
        },
      })
      return result.count
    } catch (error) {
      console.error('[Idempotency] Failed to release key:', error)
      return 0
    }
  }

  /**
   * Re-read an idempotency row, scoped to the caller's business and
   * endpoint. Used after a zero-row stale release to find out whether a
   * concurrent transaction stamped a Sale or stored a response.
   */
  static async find(key: string, businessId: string, endpoint: string) {
    const row = await prisma.idempotencyKey.findUnique({ where: { key } })
    if (!row || row.businessId !== businessId || row.endpoint !== endpoint) return null
    return row
  }

  /**
   * Generate idempotency key from request
   */
  static generateKey(
    businessId: string,
    endpoint: string,
    uniqueId: string
  ): string {
    return `${businessId}:${endpoint}:${uniqueId}`
  }

  /**
   * Extract idempotency key from request headers or body
   */
  static extractKey(req: NextApiRequest): string | null {
    // Check header first (recommended)
    const headerKey = req.headers['idempotency-key'] as string
    if (headerKey) return headerKey

    // Check body as fallback
    const bodyKey = (req.body as any)?.idempotencyKey
    if (bodyKey) return bodyKey

    return null
  }

  /**
   * Cleanup expired idempotency keys (run periodically)
   */
  static async cleanupExpired(): Promise<number> {
    try {
      const result = await prisma.idempotencyKey.deleteMany({
        where: {
          expiresAt: {
            lt: new Date(),
          },
        },
      })

      return result.count
    } catch (error) {
      console.error('[Idempotency] Cleanup failed:', error)
      return 0
    }
  }
}

/**
 * Middleware wrapper for idempotent endpoints
 */
export function withIdempotency(
  handler: (req: NextApiRequest, res: NextApiResponse) => Promise<void>
) {
  return async (req: NextApiRequest, res: NextApiResponse) => {
    // Only apply to mutation methods
    if (req.method !== 'POST' && req.method !== 'PATCH' && req.method !== 'PUT') {
      return handler(req, res)
    }

    const idempotencyKey = IdempotencyService.extractKey(req)

    if (!idempotencyKey) {
      // No idempotency key provided - proceed normally
      return handler(req, res)
    }

    // Extract business context (assumes it's in session or body)
    const businessId =
      (req as any).businessId ||
      req.body?.businessId ||
      ((req as any).session?.user as any)?.businessId

    if (!businessId) {
      return res.status(400).json({ error: 'Business context required for idempotency' })
    }

    const endpoint = req.url || 'unknown'

    // Check idempotency
    const result = await IdempotencyService.checkAndLock(
      idempotencyKey,
      businessId,
      endpoint,
      req.body
    )

    if (!result.isNew && result.existingResponse) {
      // Return cached response
      return res.status(result.existingResponse.statusCode).json(result.existingResponse.body)
    }

    // Intercept response to store it
    const originalJson = res.json.bind(res)
    const originalStatus = res.status.bind(res)

    let statusCode = 200
    let responseBody: any = null

    res.status = function (code: number) {
      statusCode = code
      return originalStatus(code)
    }

    res.json = function (body: any) {
      responseBody = body

      // Store response asynchronously
      IdempotencyService.storeResponse(idempotencyKey, statusCode, responseBody).catch(
        (err) => console.error('[Idempotency] Store failed:', err)
      )

      return originalJson(body)
    }

    // Execute handler
    return handler(req, res)
  }
}
