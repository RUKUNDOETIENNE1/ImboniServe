/**
 * Operations domain for HIE.
 *
 * The generic HIE engine is a framework: staff/kitchen/journey analysers always run, but
 * problem, highlight, pattern and recommendation detection only happen for detectors that a
 * consumer registers. This module registers the EXISTING generic detector classes against
 * the operational event vocabulary produced by operational-source.ts (lower-cased TicketEvent
 * types and ItemStatus states). No new algorithms: only wiring + explicit default thresholds.
 */

import { createIntelligenceEngineV2 } from './engine-v2'
import type { DomainEngines } from './types'
import { DelayDetector, FailureRateDetector } from './problems'
import { HighCompletionRateDetector, TopPerformerDetector } from './highlights'
import { DemandPatternDetector } from './patterns'
import { ProblemBasedRecommendationGenerator, DelayRecommendationRule } from './recommendations'
import { SERVICE_SCORING_CONFIG } from '@/lib/service-intelligence/v2/config'

/** Default policy thresholds (explicit, adjustable in one place). */
export const OPERATIONS_THRESHOLDS = {
  /** An item taking longer than this between PREPARING and READY counts as a prep delay. */
  prepDelaySeconds: 15 * 60,
  /** Cancellation rate (% of created orders) above which a problem is raised. */
  cancellationRatePercent: 5,
  /** Completion rate (%) at or above which a highlight is raised. */
  completionHighlightPercent: 98,
} as const

export function registerOperationsDomain(engines: DomainEngines): void {
  engines.problems.registerDetector(
    new DelayDetector('PREPARING', 'READY', OPERATIONS_THRESHOLDS.prepDelaySeconds, 'prep_delay')
  )
  engines.problems.registerDetector(
    new FailureRateDetector(
      'order_canceled',
      'order_created',
      OPERATIONS_THRESHOLDS.cancellationRatePercent,
      'order_cancellation_rate'
    )
  )

  engines.highlights.registerDetector(
    new HighCompletionRateDetector('order_completed', 'order_canceled', OPERATIONS_THRESHOLDS.completionHighlightPercent)
  )
  engines.highlights.registerDetector(new TopPerformerDetector())

  engines.patterns.registerDetector(new DemandPatternDetector())

  const problemBased = new ProblemBasedRecommendationGenerator()
  problemBased.registerRule('prep_delay', new DelayRecommendationRule())
  engines.recommendations.registerGenerator(problemBased)
}

/** The HIE engine used for live tenant intelligence. */
export function createOperationsEngine() {
  return createIntelligenceEngineV2({ ...SERVICE_SCORING_CONFIG, registerDomain: registerOperationsDomain })
}
