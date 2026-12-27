/**
 * Intelligence Knowledge Base (IKB) - Durable Store
 *
 * Persists KnowledgeRecords in the existing `KnowledgeEntry` table so knowledge survives
 * requests and serverless invocations. Query semantics are NOT re-implemented: records are
 * hydrated (per business) into the in-memory KnowledgeStore which already implements the
 * IKB indexes, timelines and insight histories.
 *
 *   KnowledgeRecord  <->  KnowledgeEntry
 *     id             ->   metadata.recordId (original record id)
 *     (natural key)  ->   id (deterministic, so re-ingesting a period upserts, never duplicates)
 *     businessId     ->   businessId
 *     category       ->   category
 *     record (full)  ->   content
 *     confidence     ->   confidence
 *     evidence/src   ->   sources  (source report reference + preserved evidence)
 *
 * Tenant isolation: every read and write is scoped by an explicit businessId.
 */

import { createHash } from 'crypto'
import { prisma } from '@/lib/prisma'
import { KnowledgeStore } from './store'
import type { IKnowledgeStore } from './store'
import type {
  KnowledgeRecord,
  KnowledgeQuery,
  KnowledgeQueryResult,
  KnowledgeTimeline,
  InsightHistory,
  StorageStatistics,
  IntegrityStatus,
} from './types'

type KnowledgeDb = Pick<typeof prisma, 'knowledgeEntry'>

export interface PrismaKnowledgeStoreOptions {
  /** Max rows hydrated per business per read (newest first). Default 2000. */
  maxRecordsPerBusiness?: number
  /** Max rows hydrated for global operations (statistics/integrity/export). Default 5000. */
  maxRecordsGlobal?: number
}

/**
 * Deterministic persistence id for a record. Ingestion ids contain Date.now() for some
 * record kinds, so identity is derived from what the record *means* instead.
 */
export function knowledgeNaturalId(record: KnowledgeRecord): string {
  const content = (record.content ?? {}) as unknown as Record<string, unknown>
  const label = String(content.title ?? content.metric ?? content.name ?? content.subject ?? '')
  const range = record.sourceReport?.timeRange
  const key = [
    record.businessId,
    record.category,
    record.type,
    range?.start ?? '',
    range?.end ?? '',
    label,
  ].join('|')
  return 'ik_' + createHash('sha1').update(key).digest('hex').slice(0, 30)
}

export class PrismaKnowledgeStore implements IKnowledgeStore {
  private readonly maxPerBusiness: number
  private readonly maxGlobal: number

  constructor(
    private readonly db: KnowledgeDb = prisma,
    options: PrismaKnowledgeStoreOptions = {}
  ) {
    this.maxPerBusiness = options.maxRecordsPerBusiness ?? 2000
    this.maxGlobal = options.maxRecordsGlobal ?? 5000
  }

  async store(record: KnowledgeRecord): Promise<void> {
    if (!record.businessId) throw new Error('KnowledgeRecord requires businessId')
    const id = knowledgeNaturalId(record)
    const data = {
      businessId: record.businessId,
      category: record.category,
      content: record as unknown as object,
      confidence: record.confidence,
      sources: {
        sourceReport: record.sourceReport,
        evidence: record.evidence,
      } as unknown as object,
      metadata: {
        recordId: record.id,
        type: record.type,
        version: record.version,
        recordTimestamp: record.timestamp,
      },
    }
    await this.db.knowledgeEntry.upsert({
      where: { id },
      create: { id, ...data },
      update: data,
    })
  }

  async storeMany(records: KnowledgeRecord[]): Promise<void> {
    for (const record of records) await this.store(record)
  }

  async query(query: KnowledgeQuery): Promise<KnowledgeQueryResult> {
    const inner = await this.hydrate(query.businessId)
    return inner.query(query)
  }

  async getTimeline(businessId: string, limit?: number): Promise<KnowledgeTimeline> {
    return (await this.hydrate(businessId)).getTimeline(businessId, limit)
  }

  async getInsightHistory(businessId: string, insightType: string): Promise<InsightHistory | null> {
    return (await this.hydrate(businessId)).getInsightHistory(businessId, insightType)
  }

  async getInsightHistories(businessId: string): Promise<InsightHistory[]> {
    return (await this.hydrate(businessId)).getInsightHistories(businessId)
  }

  async getStatistics(): Promise<StorageStatistics> {
    return (await this.hydrateAll()).getStatistics()
  }

  async checkIntegrity(): Promise<IntegrityStatus> {
    return (await this.hydrateAll()).checkIntegrity()
  }

  /** Destructive global clear is intentionally unsupported on the durable store. */
  async clear(): Promise<void> {
    throw new Error('PrismaKnowledgeStore.clear() is not supported: durable knowledge is never bulk-deleted')
  }

  async export(): Promise<KnowledgeRecord[]> {
    return (await this.hydrateAll()).export()
  }

  async import(records: KnowledgeRecord[]): Promise<void> {
    await this.storeMany(records)
  }

  // ───────────────────────────────────────────────────────────────────────────

  private async hydrate(businessId: string): Promise<KnowledgeStore> {
    if (!businessId) throw new Error('Knowledge reads require an explicit businessId')
    const rows = await this.db.knowledgeEntry.findMany({
      where: { businessId },
      orderBy: { createdAt: 'desc' },
      take: this.maxPerBusiness,
    })
    return this.toStore(rows)
  }

  private async hydrateAll(): Promise<KnowledgeStore> {
    const rows = await this.db.knowledgeEntry.findMany({
      orderBy: { createdAt: 'desc' },
      take: this.maxGlobal,
    })
    return this.toStore(rows)
  }

  private async toStore(rows: Array<{ businessId: string; content: unknown }>): Promise<KnowledgeStore> {
    const inner = new KnowledgeStore()
    // oldest first so timelines are built in chronological insertion order
    for (const row of [...rows].reverse()) {
      const record = row.content as KnowledgeRecord | null
      // defence in depth: never surface a record whose embedded tenant differs from the row's tenant
      if (!record || record.businessId !== row.businessId) continue
      await inner.store(record)
    }
    return inner
  }
}
