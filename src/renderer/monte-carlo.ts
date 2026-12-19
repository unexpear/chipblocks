/**
 * Monte Carlo estimates the spread of DC operating points and counts the
 * sampled boards that fail any of the modeled device or rating checks.
 *
 * Distribution: manufactured values are modeled as Gaussian centered on nominal with the
 * tolerance as the 3-sigma bound (~99.7 % land in band), clamped to the band since a
 * part is guaranteed within its tolerance. A real population can differ -- bimodal if the
 * tight parts are sorted out -- so this is the standard "typical spread" assumption, not a
 * measured one. No new physics: it re-runs the existing solver with sampled values, the
 * same plumbing the worst-case sweep uses.
 */

import type { World } from '../cross-fk-validator.ts'
import type { PartReading } from './part-readings.ts'
import {
  finishSweep,
  type MarginFailure,
  QUANTITIES,
  type Quantity,
  ratingFor,
  readingOf,
  recordFailures,
  type TolerancePart,
  type ToleranceSolve,
  toleranceParts,
  tolerancePoint,
  worldWithPartValues,
} from './worst-case.ts'

export interface MonteCarloStat {
  partId: string
  quantity: Quantity
  mean: number
  stdDev: number
  min: number
  max: number
  /** 1st and 99th percentile -- where all but the tails of boards land. */
  p1: number
  p99: number
  rating?: number
  /** Share of samples whose reading breached the rating (0..1) -- the failure rate. */
  exceedFraction?: number
}

export interface MonteCarloResult {
  stats: MonteCarloStat[]
  failures: MarginFailure[]
  samples: number
  toleranceParts: TolerancePart[]
  /** True once a real run sampled tolerances (>= 1 toleranced part); false = nothing to vary. */
  swept: boolean
  /** Count each sampled board at most once, even if multiple ratings were exceeded.
   * Undefined when the run was incomplete or there were no rated readings. */
  failedBoards?: number
  problem?: string
}

export const MONTE_CARLO_DEFAULT_SAMPLES = 500

/** One standard-normal draw (Box-Muller) from a uniform [0,1) source. */
function gaussian(random: () => number): number {
  const u1 = Math.max(1e-12, random()) // avoid log(0)
  const u2 = random()
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2)
}

/** Value at percentile p (0..1) of an already-ascending-sorted array. */
function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return Number.NaN
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.round(p * (sorted.length - 1))))
  return sorted[idx] as number
}

/** Summarize the recorded samples for one (part, quantity) against its rating. */
function summarize(
  partId: string,
  quantity: Quantity,
  values: number[],
  rating: number | undefined,
  failed: Set<number>,
): MonteCarloStat {
  const n = values.length
  const mean = values.reduce((a, b) => a + b, 0) / n
  const variance = values.reduce((a, b) => a + (b - mean) ** 2, 0) / n
  const sorted = [...values].sort((a, b) => a - b)
  const stat: MonteCarloStat = {
    partId,
    quantity,
    mean,
    stdDev: Math.sqrt(variance),
    min: sorted[0] as number,
    max: sorted[n - 1] as number,
    p1: percentile(sorted, 0.01),
    p99: percentile(sorted, 0.99),
  }
  if (rating !== undefined && rating > 0) {
    stat.rating = rating
    let over = 0
    for (const [i, value] of values.entries()) {
      // Capacitor voltage and Celsius temperatures are signed. Reverse polarity
      // is checked separately by the device failure detector.
      if (value > rating) {
        failed.add(i)
        over++
      }
    }
    stat.exceedFraction = over / n
  }
  return stat
}

/**
 * Run the Monte-Carlo sweep. `solve` is the project's real heat-aware solve, injected so
 * this stays decoupled and testable; `random` is injectable too so a seeded source makes a
 * run reproducible (defaults to Math.random). projectAmbientC is the board ambient solve was
 * bound to, so each sample's temperature reading lands at that ambient, not the 25 °C fallback.
 */
export function monteCarloAnalysis(
  world: World,
  solve: ToleranceSolve,
  options?: { samples?: number; random?: () => number },
  projectAmbientC?: number,
): MonteCarloResult {
  return finishSweep(monteCarloSteps(world, solve, options, projectAmbientC))
}

export function* monteCarloSteps(
  world: World,
  solve: ToleranceSolve,
  options?: { samples?: number; random?: () => number },
  projectAmbientC?: number,
): Generator<void, MonteCarloResult> {
  const parts = toleranceParts(world)
  const count = options?.samples ?? MONTE_CARLO_DEFAULT_SAMPLES
  const samples = parts.length === 0 || !Number.isFinite(count) ? 1 : Math.max(1, Math.floor(count))
  const random = options?.random ?? Math.random

  // Accumulate every reading across the runs, keyed by part + quantity.
  const series = new Map<string, { partId: string; quantity: Quantity; values: number[] }>()
  const failures = new Map<string, MarginFailure>()
  const failed = new Set<number>()
  let reference: Map<string, PartReading> | undefined
  for (let s = 0; s < samples; s++) {
    const sampled =
      parts.length === 0
        ? world
        : worldWithPartValues(world, parts, (part) => {
            const sigma = (part.tolFraction / 3) * part.nominal
            const bound = part.tolFraction * part.nominal
            const offset = Math.max(-bound, Math.min(bound, gaussian(random) * sigma))
            return part.nominal + offset
          })
    const point = tolerancePoint(sampled, solve, projectAmbientC, reference)
    if (typeof point === 'string') {
      return {
        stats: [],
        failures: [],
        samples: s,
        toleranceParts: parts,
        swept: false,
        problem: `Stopped at sample ${s + 1} of ${samples}. ${point}`,
      }
    }
    const { readings } = point
    if (point.failures.length) {
      failed.add(s)
      recordFailures(failures, point.failures)
    }
    reference ??= readings
    for (const [partId, reading] of readings) {
      for (const q of QUANTITIES) {
        const v = readingOf(reading, q)
        if (v === undefined) continue
        const key = `${partId}|${q}`
        const bucket = series.get(key)
        if (bucket === undefined) series.set(key, { partId, quantity: q, values: [v] })
        else bucket.values.push(v)
      }
    }
    yield
  }

  const stats: MonteCarloStat[] = []
  for (const { partId, quantity, values } of series.values()) {
    const inst = world.instances.get(partId)
    if (inst === undefined) continue
    stats.push(summarize(partId, quantity, values, ratingFor(inst, quantity), failed))
    yield
  }

  return {
    stats,
    failures: [...failures.values()],
    samples,
    toleranceParts: parts,
    swept: parts.length > 0,
    ...(failed.size || stats.some((stat) => stat.rating !== undefined)
      ? { failedBoards: failed.size }
      : {}),
  }
}
