/**
 * Daily Briefing (pilot tenant surface of the shared intelligence spine)
 *
 * Shows what HIE derived from the business's own TicketEvent ledger and completed Sales,
 * as persisted in IntelligenceReport / KnowledgeEntry. Never shows invented data: with no
 * operational activity for the period it says so.
 */

import { useCallback, useEffect, useState } from 'react'
import type { GetServerSideProps } from 'next'
import Link from 'next/link'
import DashboardLayout from '@/components/DashboardLayout'
import { Sparkles, RefreshCw, AlertTriangle, CheckCircle, Lightbulb, Brain, ArrowRight } from 'lucide-react'
import type { DailyBriefingView, EvidenceItem } from '@/lib/daily-briefings/pilot-view'

const ALLOWED_ROLES = new Set(['OWNER', 'MANAGER', 'ADMIN', 'SUPERVISOR'])

export const getServerSideProps: GetServerSideProps = async (ctx) => {
  const { getServerSession } = await import('next-auth/next')
  const { authOptions } = await import('@/pages/api/auth/[...nextauth]')
  const session = await getServerSession(ctx.req as any, ctx.res as any, authOptions)
  if (!session?.user) return { redirect: { destination: '/login', permanent: false } }
  const roles: string[] = (session.user as any).roles || []
  if (!roles.some((r) => ALLOWED_ROLES.has(r))) return { redirect: { destination: '/dashboard', permanent: false } }
  return { props: {} }
}

const SEVERITY_STYLES: Record<string, string> = {
  critical: 'bg-red-100 text-red-800',
  high: 'bg-orange-100 text-orange-800',
  medium: 'bg-yellow-100 text-yellow-800',
  low: 'bg-slate-100 text-slate-700',
}

function Evidence({ items }: { items: EvidenceItem[] }) {
  if (!items.length) return null
  return (
    <ul className="mt-2 space-y-0.5 text-xs text-slate-500">
      {items.map((e) => (
        <li key={`${e.type}-${e.id}`}>
          Evidence ({e.type}): {e.description || e.id}
        </li>
      ))}
    </ul>
  )
}

export default function DailyBriefingPage() {
  const [period, setPeriod] = useState<'today' | 'yesterday'>('today')
  const [view, setView] = useState<DailyBriefingView | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(
    async (refresh = false) => {
      setLoading(true)
      setError(null)
      try {
        const res = await fetch(`/api/intelligence/daily-briefing?period=${period}${refresh ? '&refresh=1' : ''}`)
        const data = await res.json()
        if (!res.ok) throw new Error(data?.error || 'Failed to load briefing')
        setView(data)
      } catch (e: any) {
        setError(e.message || 'Failed to load briefing')
      } finally {
        setLoading(false)
      }
    },
    [period]
  )

  useEffect(() => {
    load()
  }, [load])

  return (
    <DashboardLayout>
      <div className="max-w-5xl mx-auto space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold text-slate-800 flex items-center gap-2">
              <Sparkles className="w-6 h-6 text-imboni-orange" /> Daily Briefing
            </h1>
            <p className="text-sm text-slate-500">Intelligence derived from your own orders, kitchen activity and payments.</p>
          </div>
          <div className="flex items-center gap-2">
            {(['today', 'yesterday'] as const).map((p) => (
              <button
                key={p}
                onClick={() => setPeriod(p)}
                className={`px-3 py-1.5 rounded-lg text-sm font-medium ${period === p ? 'bg-imboni-blue text-white' : 'bg-white border border-slate-200 text-slate-700'}`}
              >
                {p === 'today' ? 'Today' : 'Yesterday'}
              </button>
            ))}
            <button
              onClick={() => load(true)}
              disabled={loading}
              className="px-3 py-1.5 rounded-lg text-sm bg-white border border-slate-200 text-slate-700 flex items-center gap-1 disabled:opacity-50"
              title="Regenerate from the latest operational data"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} /> Refresh
            </button>
          </div>
        </div>

        {loading && !view && <div className="text-slate-500">Loading briefing…</div>}
        {error && <div className="p-4 rounded-lg bg-red-50 text-red-700 text-sm">{error}</div>}

        {view && view.status === 'NO_DATA' && (
          <div className="p-8 rounded-2xl bg-white border border-slate-200 text-center">
            <Brain className="w-10 h-10 mx-auto text-slate-300 mb-3" />
            <h2 className="font-semibold text-slate-800">No activity to analyse for {view.period.label.toLowerCase()}</h2>
            <p className="text-sm text-slate-500 mt-1">
              Once orders move through your kitchen and payments are completed, intelligence will appear here.
            </p>
          </div>
        )}

        {view && view.status === 'OK' && view.summary && (
          <>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
              {[
                ['Orders observed', view.summary.ordersObserved],
                ['Events analysed', view.summary.eventsAnalysed],
                ['Staff involved', view.summary.staffInvolved],
                ['Stations involved', view.summary.stationsInvolved],
                ['Avg order journey', view.summary.averageJourneyMinutes === null ? '—' : `${view.summary.averageJourneyMinutes} min`],
                ['Operational score', view.score ? Math.round(view.score.overall) : '—'],
                ['Issues', view.summary.issueCount],
                ['Highlights', view.summary.highlightCount],
              ].map(([label, value]) => (
                <div key={String(label)} className="p-4 rounded-xl bg-white border border-slate-200">
                  <div className="text-xs text-slate-500">{label}</div>
                  <div className="text-xl font-semibold text-slate-800">{value}</div>
                </div>
              ))}
            </div>

            {view.problems.length > 0 && (
              <section className="p-5 rounded-2xl bg-white border border-slate-200">
                <h2 className="font-semibold text-slate-800 flex items-center gap-2 mb-3">
                  <AlertTriangle className="w-5 h-5 text-orange-500" /> Needs attention
                </h2>
                <div className="space-y-3">
                  {view.problems.map((p) => (
                    <div key={p.id} className="p-3 rounded-lg bg-slate-50">
                      <div className="flex items-center gap-2">
                        <span className={`px-2 py-0.5 rounded text-xs font-medium ${SEVERITY_STYLES[p.severity] || SEVERITY_STYLES.low}`}>{p.severity}</span>
                        <span className="font-medium text-slate-800">{p.title}</span>
                      </div>
                      <p className="text-sm text-slate-600 mt-1">{p.description}</p>
                      {p.impact && <p className="text-xs text-slate-500 mt-1">Impact: {p.impact}</p>}
                      <Evidence items={p.evidence} />
                    </div>
                  ))}
                </div>
              </section>
            )}

            {view.highlights.length > 0 && (
              <section className="p-5 rounded-2xl bg-white border border-slate-200">
                <h2 className="font-semibold text-slate-800 flex items-center gap-2 mb-3">
                  <CheckCircle className="w-5 h-5 text-green-600" /> What went well
                </h2>
                <div className="space-y-3">
                  {view.highlights.map((h) => (
                    <div key={h.id}>
                      <div className="font-medium text-slate-800">{h.title}</div>
                      <p className="text-sm text-slate-600">{h.description}</p>
                      <Evidence items={h.evidence} />
                    </div>
                  ))}
                </div>
              </section>
            )}

            {view.recommendations.length > 0 && (
              <section className="p-5 rounded-2xl bg-white border border-slate-200">
                <h2 className="font-semibold text-slate-800 flex items-center gap-2 mb-3">
                  <Lightbulb className="w-5 h-5 text-yellow-500" /> Suggested actions
                </h2>
                <ul className="space-y-3">
                  {view.recommendations.map((r) => (
                    <li key={r.id}>
                      <div className="font-medium text-slate-800">{r.action}</div>
                      <div className="text-xs text-slate-500">
                        Priority: {r.priority} · {r.timeframe.replace('_', ' ')}
                      </div>
                      {r.rationale && <p className="text-sm text-slate-600 mt-0.5">{r.rationale}</p>}
                      <Evidence items={r.evidence} />
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {view.problems.length === 0 && view.highlights.length === 0 && view.recommendations.length === 0 && (
              <div className="p-4 rounded-lg bg-slate-50 text-sm text-slate-600">
                There was activity, but the analysis found nothing notable to report for this period.
              </div>
            )}

            <section className="p-5 rounded-2xl bg-white border border-slate-200">
              <h2 className="font-semibold text-slate-800 flex items-center gap-2 mb-2">
                <Brain className="w-5 h-5 text-imboni-blue" /> What we remember about your business
              </h2>
              {view.knowledge.totalRecords === 0 ? (
                <p className="text-sm text-slate-500">Nothing stored yet.</p>
              ) : (
                <>
                  <p className="text-sm text-slate-600 mb-2">{view.knowledge.totalRecords} knowledge records retained.</p>
                  <ul className="text-sm text-slate-600 space-y-1">
                    {view.knowledge.recent.map((k, i) => (
                      <li key={i}>
                        <span className="text-slate-400">{new Date(k.timestamp).toLocaleDateString()}</span> · {k.title}
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </section>

            <div className="text-xs text-slate-400 flex flex-wrap items-center gap-3">
              <span>
                Based on {view.source.operationalEvents} operational events ({view.source.origin}) · generated{' '}
                {view.generatedAt ? new Date(view.generatedAt).toLocaleTimeString() : ''}
                {view.confidence !== undefined ? ` · confidence ${Math.round(view.confidence * 100)}%` : ''}
              </span>
              <Link href="/dashboard/operations/service-replay" className="inline-flex items-center gap-1 text-imboni-blue hover:underline">
                Replay the service <ArrowRight className="w-3 h-3" />
              </Link>
            </div>
          </>
        )}
      </div>
    </DashboardLayout>
  )
}
