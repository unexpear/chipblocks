/**
 * Sweep selected DC operating points. Move one part at a time to its upper
 * tolerance, then combine those sensitivities to seek high and low readings.
 * Non-monotonic responses can have more extreme values between sampled points.
 */

import type { Instance, World } from '../cross-fk-validator.ts'
import type { Solution } from '../dc-solver.ts'
import { detectFailures, type Failure } from '../failure-detector.ts'
import { readScalarParam } from '../instance-params.ts'
import type { RelaySolveResult } from '../relay.ts'
import { pastDeadline, refusalHeadline } from '../solver-budget.ts'
import { thermalSeverity } from '../thermal-model.ts'
import { type PartReading, partReadings } from './part-readings.ts'

export type Quantity = 'current' | 'voltage' | 'power' | 'temperature'
export const QUANTITIES: Quantity[] = ['current', 'voltage', 'power', 'temperature']

/** Definitions whose declared VALUE carries the ±tolerance the sweep varies. */
const TOLERANCED_VALUE: Record<string, string> = {
  resistor: 'resistance',
  capacitor: 'capacitance',
  inductor: 'inductance',
}

export interface TolerancePart {
  id: string
  param: string
  nominal: number
  /** The value param's unit (ohm / farad / henry), for display. */
  unit: string
  /** The half-band as a fraction, e.g. 0.05 for ±5 %. */
  tolFraction: number
}

/** The toleranced parts in a world: those with both a value param and a tolerance_percent. */
export function toleranceParts(world: World): TolerancePart[] {
  const parts: TolerancePart[] = []
  for (const inst of world.instances.values()) {
    const param = TOLERANCED_VALUE[inst.definition]
    if (param === undefined) continue
    const nominal = readScalarParam(inst, param)
    const tolPct = readScalarParam(inst, 'tolerance_percent')
    if (nominal === undefined || nominal <= 0 || tolPct === undefined || tolPct <= 0) continue
    const unit = (inst.parameters?.[param] as { value?: { unit?: string } } | undefined)?.value
      ?.unit
    parts.push({ id: inst.id, param, nominal, unit: unit ?? '', tolFraction: tolPct / 100 })
  }
  return parts
}

/** A capacitor's signed voltage can be compared with its forward rating.
 * Other voltage limits need their own terminals and device-specific checks. */
const directLimits: Record<Quantity, string[]> = {
  temperature: ['max_operating_temperature'],
  power: ['power_rating', 'power_dissipation_max'],
  voltage: ['voltage_rating'],
  current: [
    'max_forward_current',
    'max_drain_current',
    'max_collector_current',
    'max_current',
    'rated_current',
    'current_rating',
  ],
}

function limitKey(inst: Instance, quantity: Quantity): string | undefined {
  if (quantity === 'voltage' && inst.definition !== 'capacitor') return
  return directLimits[quantity].find((key) => (readScalarParam(inst, key) ?? 0) > 0)
}

export function ratingFor(inst: Instance, quantity: Quantity): number | undefined {
  const key = limitKey(inst, quantity)
  return key ? readScalarParam(inst, key) : undefined
}

function marginReadings(
  world: World,
  solution: Solution,
  temperaturesC?: Map<string, number>,
  projectAmbientC?: number,
) {
  const readings = partReadings(world, solution, temperaturesC, projectAmbientC)
  // The inspector shows magnitudes. Preserve polarity for directional limits
  // after computing heat, which still depends on the full power in reverse.
  for (const [id, reading] of readings) {
    const inst = world.instances.get(id)
    if (reading.signedCurrent !== undefined) reading.current = reading.signedCurrent
    if (inst?.definition !== 'capacitor') continue
    const voltage = (terminal: string) => {
      const net = inst.connects?.find((c) => c.terminal === terminal)?.net
      return net === undefined ? undefined : solution.nodes.get(net)
    }
    const a = voltage('terminal_a')
    const b = voltage('terminal_b')
    if (a === undefined || b === undefined) delete reading.voltage
    else reading.voltage = a - b
  }
  return readings
}

export const readingOf = (reading: PartReading | undefined, q: Quantity): number | undefined =>
  q === 'current'
    ? reading?.current
    : q === 'voltage'
      ? reading?.voltage
      : q === 'power'
        ? reading?.power
        : reading?.temperatureC

/** Surface declared limits that have neither a usable reading nor a dedicated
 * DC check. In particular a fuse's voltage rating is not the voltage across
 * an intact fuse, and a MOSFET's drain rating is separate from its gate limit. */
function unassessedRatings(world: World, readings: Map<string, PartReading>): string[] {
  const skipped: string[] = []
  for (const inst of world.instances.values()) {
    const declared = Object.keys(inst.parameters ?? {}).filter((key) =>
      /^(max_|rated_|peak_inverse_voltage)|(_rating|_breakdown_voltage|_max)$/.test(key),
    )
    if (!declared.length) continue
    const reading = readings.get(inst.id)
    const checked = new Set<string>()
    for (const q of QUANTITIES) {
      if (readingOf(reading, q) === undefined) continue
      const key = limitKey(inst, q)
      if (key) checked.add(key)
    }
    if (reading?.voltage !== undefined) {
      if (inst.definition === 'led' || inst.definition === 'led_uv_algan')
        checked.add('reverse_breakdown_voltage')
      if (
        inst.definition === 'diode_silicon_rectifier' ||
        inst.definition === 'diode_schottky_al_si'
      )
        checked.add('peak_inverse_voltage')
      if (inst.definition.startsWith('transistor_bjt_'))
        checked.add('collector_emitter_breakdown_voltage')
      if (
        inst.definition.startsWith('transistor_mosfet_') &&
        inst.connects?.some((c) => c.terminal === 'gate')
      )
        checked.add('max_gate_source_voltage')
    }
    if (reading?.current !== undefined && inst.definition === 'diode_zener_silicon')
      checked.add('max_zener_current')
    if (
      reading?.power !== undefined &&
      ['vacuum_diode', 'triode', 'tetrode', 'pentode'].includes(inst.definition)
    )
      checked.add('max_plate_dissipation')
    for (const key of declared) {
      if (!checked.has(key) || (readScalarParam(inst, key) ?? 0) <= 0)
        skipped.push(`${inst.id} · ${key.replaceAll('_', ' ')}`)
    }
  }
  return skipped
}

/** A world with each listed part's value param set to amountOf(part) (undefined = leave
 *  it at nominal). The shared builder behind the worst-case corners AND the Monte-Carlo
 *  samples; units and structure are preserved. */
export function worldWithPartValues(
  world: World,
  parts: TolerancePart[],
  amountOf: (part: TolerancePart) => number | undefined,
): World {
  const instances = new Map(world.instances)
  for (const part of parts) {
    const amount = amountOf(part)
    if (amount === undefined) continue
    const inst = instances.get(part.id)
    const existing = inst?.parameters?.[part.param] as
      | { value?: { kind: string; amount: number; unit: string } }
      | undefined
    if (inst === undefined || existing?.value === undefined) continue
    instances.set(part.id, {
      ...inst,
      parameters: {
        ...inst.parameters,
        [part.param]: { ...existing, value: { ...existing.value, amount } },
      },
    })
  }
  return { ...world, instances }
}

/** A world with the listed parts moved to a corner: dir +1 = high end of the
 *  tolerance band, −1 = low end, 0 = nominal. Units/structure preserved. */
function worldAtCorner(world: World, parts: TolerancePart[], dirs: Map<string, number>): World {
  return worldWithPartValues(world, parts, (part) => {
    const dir = dirs.get(part.id) ?? 0
    return dir === 0 ? undefined : part.nominal * (1 + dir * part.tolFraction)
  })
}

export type ToleranceSolve = (world: World) => Solution | RelaySolveResult

/** Synchronous callers and the renderer consume the same sequence of solves. */
export function finishSweep<T>(steps: Generator<void, T>): T {
  let step = steps.next()
  while (!step.done) step = steps.next()
  return step.value
}

/** Give the UI time to paint and process Cancel between solves. The same deadline
 * also goes to the solver, so a single hard corner cannot restart the budget. */
export function scheduleSweep<T>(
  steps: Generator<void, T>,
  deadline: number,
  complete: (result: T | null) => void,
): () => void {
  const tick = () => {
    const yieldAt = performance.now() + 12
    while (!pastDeadline(deadline)) {
      const step = steps.next()
      if (step.done) return complete(pastDeadline(deadline) ? null : step.value)
      if (performance.now() >= yieldAt) {
        timer = setTimeout(tick, 0)
        return
      }
    }
    complete(null)
  }
  let timer = setTimeout(tick, 0)
  return () => clearTimeout(timer)
}

export function marginProblem(
  solution: Solution,
  thermal?: Pick<RelaySolveResult, 'thermalConverged' | 'relaysSettled'>,
): string | undefined {
  if (solution.status === 'no-ground') return 'Connect a ground reference to check margins.'
  if (solution.status !== 'solved' || !solution.converged) {
    return (
      solution.warnings[0] ||
      refusalHeadline(solution.status) ||
      'The electrical solve did not settle.'
    )
  }
  if (thermal && !thermal.relaysSettled) return 'The switching states did not settle.'
  if (thermal && !thermal.thermalConverged) return 'The temperatures did not reach a steady state.'
  return solution.warnings[0]
}

/** Keep the worst reading and the number of affected points for each device check.
 * The detector uses the actual terminals and polarity, e.g. V_GS rather than V_DS. */
export type MarginFailure = Failure & { count: number }

export function recordFailures(summary: Map<string, MarginFailure>, failures: Failure[]) {
  for (const failure of failures) {
    const key = `${failure.source}|${failure.code}`
    const previous = summary.get(key)
    const worst = previous && previous.measured > failure.measured ? previous : failure
    summary.set(key, { ...worst, count: (previous?.count ?? 0) + 1 })
  }
}

/** A failed solve cannot contribute nominal values to a corner or count as a passing draw.
 * Compare like-for-like readings across points so a missing branch never changes a denominator. */
export function tolerancePoint(
  world: World,
  solve: ToleranceSolve,
  projectAmbientC?: number,
  reference?: Map<string, PartReading>,
): { readings: Map<string, PartReading>; failures: Failure[] } | string {
  const result = solve(world)
  const thermal = 'solution' in result ? result : undefined
  const solution = 'solution' in result ? result.solution : result
  const problem = marginProblem(solution, thermal)
  if (problem) return problem
  const readings = marginReadings(world, solution, thermal?.temperaturesC, projectAmbientC)
  if (readings.size === 0) return 'No electrical readings are available to check.'
  if (reference && readings.size !== reference.size) return 'The set of measured parts changed.'
  for (const [partId, reading] of readings) {
    for (const q of QUANTITIES) {
      const value = readingOf(reading, q)
      if (value !== undefined && !Number.isFinite(value)) return `Invalid ${q} for ${partId}.`
      if (
        reference &&
        (value === undefined) !== (readingOf(reference.get(partId), q) === undefined)
      )
        return `Inconsistent ${q} readings for ${partId}.`
    }
  }
  const failures = detectFailures(world, solution, projectAmbientC, thermal?.temperaturesC)
  return { readings, failures }
}

export interface WorstCaseEntry {
  partId: string
  quantity: Quantity
  nominal: number
  min: number
  max: number
  /** The part's rating for this quantity, if any. */
  rating?: number
  /** worst (closest-to-rating) value as a fraction of the rating, if rated. */
  worstFractionOfRating?: number
  /** Does any corner exceed the rating? */
  exceedsRating?: boolean
}

export interface WorstCaseResult {
  entries: WorstCaseEntry[]
  failures: MarginFailure[]
  unassessed: string[]
  toleranceParts: TolerancePart[]
  /** A sweep requires a toleranced part and a complete set of corner readings. */
  swept: boolean
  problem?: string
  derating: DeratingResult | null
}

export function unavailableMargins(problem: string): WorstCaseResult {
  return {
    entries: [],
    failures: [],
    unassessed: [],
    toleranceParts: [],
    swept: false,
    problem,
    derating: null,
  }
}

export function worstCaseAnalysis(
  world: World,
  solve: ToleranceSolve,
  projectAmbientC?: number,
): WorstCaseResult {
  return finishSweep(worstCaseSteps(world, solve, projectAmbientC))
}

/** Reuse the nominal point for the derating scorecard and each distinct corner
 * for every reading it informs. Yield between solves and between sensitivity rows. */
export function* worstCaseSteps(
  world: World,
  solve: ToleranceSolve,
  projectAmbientC?: number,
): Generator<void, WorstCaseResult> {
  const parts = toleranceParts(world)
  const point = tolerancePoint(world, solve, projectAmbientC)
  if (typeof point === 'string') return { ...unavailableMargins(point), toleranceParts: parts }
  const nominal = point.readings
  const unassessed = unassessedRatings(world, nominal)
  const failures = new Map<string, MarginFailure>()
  recordFailures(failures, point.failures)
  const derating = deratingFromReadings(world, nominal, projectAmbientC)
  const incomplete = (reason: string): WorstCaseResult => ({
    entries: [],
    failures: [...failures.values()],
    unassessed,
    toleranceParts: parts,
    swept: false,
    problem: `Incomplete corner analysis. ${reason}`,
    derating,
  })
  yield

  const entries: WorstCaseEntry[] = []
  for (const [partId, reading] of nominal) {
    for (const quantity of QUANTITIES) {
      const value = readingOf(reading, quantity)
      if (value !== undefined)
        entries.push({ partId, quantity, nominal: value, min: value, max: value })
    }
  }

  // Only the sensitivity pass needs to keep full readings. Remember the directions of
  // every solved corner so other readings sharing that corner do not trigger new solves.
  const checked = new Set<string>()
  const perturbed = new Map<string, Map<string, PartReading>>()
  const checkCorner = (dirs: Map<string, number>, sensitivityPart?: string) => {
    if (dirs.size === 0) return
    const key = parts.map((p) => dirs.get(p.id) ?? 0).join(',')
    if (checked.has(key)) return
    const corner = worldAtCorner(world, parts, dirs)
    const point = tolerancePoint(corner, solve, projectAmbientC, nominal)
    if (typeof point === 'string') return point
    const { readings } = point
    recordFailures(failures, point.failures)
    checked.add(key)
    if (sensitivityPart !== undefined) perturbed.set(sensitivityPart, readings)
    // Keep every observed extreme, including those found while checking another part.
    for (const entry of entries) {
      const value = readingOf(readings.get(entry.partId), entry.quantity)
      if (value === undefined) continue
      entry.min = Math.min(entry.min, value)
      entry.max = Math.max(entry.max, value)
    }
  }

  for (const part of parts) {
    const problem = checkCorner(new Map([[part.id, 1]]), part.id)
    if (problem) return incomplete(problem)
    yield
  }

  for (const entry of entries) {
    const high = new Map<string, number>()
    const low = new Map<string, number>()
    for (const [id, readings] of perturbed) {
      const sample = readingOf(readings.get(entry.partId), entry.quantity)
      if (sample === undefined || sample === entry.nominal) continue
      const slope = Math.sign(sample - entry.nominal)
      high.set(id, slope)
      low.set(id, -slope)
    }
    for (const dirs of [high, low]) {
      const problem = checkCorner(dirs)
      if (problem) return incomplete(problem)
      yield
    }
  }

  for (const entry of entries) {
    const inst = world.instances.get(entry.partId)
    if (!inst) continue
    const rating = ratingFor(inst, entry.quantity)
    if (rating !== undefined && rating > 0) {
      entry.rating = rating
      entry.worstFractionOfRating = ratingFraction(
        inst,
        entry.quantity,
        entry.max,
        rating,
        projectAmbientC,
      )
      entry.exceedsRating = entry.max > rating
    }
  }
  return {
    entries,
    failures: [...failures.values()],
    unassessed,
    toleranceParts: parts,
    swept: parts.length > 0,
    derating,
  }
}

function ratingFraction(
  inst: Instance,
  quantity: Quantity,
  value: number,
  rating: number,
  projectAmbientC?: number,
): number {
  if (quantity !== 'temperature') return Math.max(0, value) / rating
  const ambient = readScalarParam(inst, 'ambient_temperature') ?? projectAmbientC
  // If the ambient itself meets the limit, there is no thermal headroom left.
  return Math.max(value >= rating ? 1 : 0, thermalSeverity(value, rating, ambient))
}

export type DeratingBand = 'safe' | 'caution' | 'critical'

/** Margin bands. Real reliability practice keeps parts well under their absolute limits;
 *  caution at 70 % matches the temp lens's warning fraction, critical at 90 % is the
 *  "running out of headroom" mark. */
export const DERATING_CAUTION_FRACTION = 0.7
export const DERATING_CRITICAL_FRACTION = 0.9

export interface DeratingEntry {
  partId: string
  quantity: Quantity
  value: number
  rating: number
  /** Fraction of the rating used: value / rating, or for temperature the rise as a
   *  fraction of ambient -> rated max (the same severity the temp lens bands on). */
  fraction: number
  band: DeratingBand
}

export interface DeratingResult {
  entries: DeratingEntry[]
  /** The single highest fraction-of-a-rating anywhere on the board. */
  worstFraction: number
}

function deratingBand(fraction: number): DeratingBand {
  if (fraction >= DERATING_CRITICAL_FRACTION) return 'critical'
  if (fraction >= DERATING_CAUTION_FRACTION) return 'caution'
  return 'safe'
}

/**
 * The derating dashboard: every part reading as a fraction of its OWN rating at the
 * nominal operating point, banded green / amber / red. No sweep and no re-solve -- it
 * reads the solution already in hand, so it is the always-cheap "how much margin is
 * left, everywhere" scorecard that sits beside the worst-case corners. projectAmbientC
 * is the board ambient the solution was solved at, so the temperature margin is read at
 * that ambient rather than the 25 °C fallback.
 */
export function deratingDashboard(
  world: World,
  solution: Solution,
  projectAmbientC?: number,
): DeratingResult {
  return deratingFromReadings(
    world,
    marginReadings(world, solution, undefined, projectAmbientC),
    projectAmbientC,
  )
}

function deratingFromReadings(
  world: World,
  readings: Map<string, PartReading>,
  projectAmbientC?: number,
): DeratingResult {
  const entries: DeratingEntry[] = []
  let worstFraction = 0
  for (const [partId, reading] of readings) {
    const inst = world.instances.get(partId)
    if (inst === undefined) continue
    for (const q of QUANTITIES) {
      const value = readingOf(reading, q)
      if (value === undefined) continue
      if ((q === 'voltage' || q === 'current') && value < 0) continue
      const rating = ratingFor(inst, q)
      if (rating === undefined || rating <= 0) continue
      const fraction = ratingFraction(inst, q, value, rating, projectAmbientC)
      entries.push({ partId, quantity: q, value, rating, fraction, band: deratingBand(fraction) })
      if (fraction > worstFraction) worstFraction = fraction
    }
  }
  return { entries, worstFraction }
}
