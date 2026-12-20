/**
 * Worst-case tolerance analysis tests (S21-v3-10). Sweep each toleranced part's
 * band and confirm the min/max envelope of every reading is the EXACT corner
 * value (computed by hand from the divider / Ohm's-law math), and that the worst
 * case is crossed against the part's rating.
 */

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, test, vi } from 'vitest'
import { solveDC } from '../src/dc-solver.ts'
import { solveWithRelays } from '../src/relay.ts'
import { type CanvasNode, canvasToWorld } from '../src/renderer/canvas-to-world.ts'
import {
  type MonteCarloResult,
  monteCarloAnalysis,
  monteCarloSteps,
} from '../src/renderer/monte-carlo.ts'
import { defaultParameters } from '../src/renderer/part-defaults.ts'
import { partReadings } from '../src/renderer/part-readings.ts'
import {
  deratingDashboard,
  marginProblem,
  scheduleSweep,
  toleranceParts,
  worstCaseAnalysis,
  worstCaseSteps,
} from '../src/renderer/worst-case.ts'
import { WorstCasePanel } from '../src/renderer/worst-case-panel.tsx'

const scalar = (amount: number, unit: string) => ({ value: { kind: 'scalar', amount, unit } })

/** 9 V (ideal) → R1 → R2 → ground, both resistors ±tol%. */
function divider(r1: number, r2: number, tol: number) {
  const nodes: CanvasNode[] = [
    {
      id: 'src',
      definition: 'power_source',
      parameters: { nominal_voltage: scalar(9, 'volt'), internal_resistance: scalar(0, 'ohm') },
    },
    {
      id: 'r1',
      definition: 'resistor',
      parameters: { resistance: scalar(r1, 'ohm'), tolerance_percent: scalar(tol, 'percent') },
    },
    {
      id: 'r2',
      definition: 'resistor',
      parameters: { resistance: scalar(r2, 'ohm'), tolerance_percent: scalar(tol, 'percent') },
    },
    { id: 'gnd', definition: 'ground' },
  ]
  const edges = [
    { source: 'src', sourceHandle: 'terminal_positive', target: 'r1', targetHandle: 'terminal_a' },
    { source: 'r1', sourceHandle: 'terminal_b', target: 'r2', targetHandle: 'terminal_a' },
    { source: 'r2', sourceHandle: 'terminal_b', target: 'src', targetHandle: 'terminal_negative' },
    {
      source: 'gnd',
      sourceHandle: 'reference_terminal',
      target: 'src',
      targetHandle: 'terminal_negative',
    },
  ]
  return canvasToWorld(nodes, edges)
}

const entry = (result: ReturnType<typeof worstCaseAnalysis>, partId: string, q: string) =>
  result.entries.find((e) => e.partId === partId && e.quantity === q)

const panel = (
  result: ReturnType<typeof worstCaseAnalysis> | null,
  monteCarlo: MonteCarloResult | null = null,
  monteCarloRunning = false,
) =>
  renderToStaticMarkup(
    createElement(WorstCasePanel, {
      result,
      derating: result?.derating ?? null,
      monteCarlo,
      monteCarloRunning,
      onRunMonteCarlo: () => {},
      onClose: () => {},
      light: false,
    }),
  )

describe('device checks at every DC point', () => {
  // A safe 4.7 kΩ resistor in parallel with a polarized 16 V capacitor.
  function board(volts: number, reversed = false) {
    const nodes = [
      {
        id: 'src',
        definition: 'power_source',
        parameters: {
          nominal_voltage: scalar(volts, 'volt'),
          internal_resistance: scalar(0, 'ohm'),
        },
      },
      {
        id: 'r',
        definition: 'resistor',
        parameters: {
          resistance: scalar(4700, 'ohm'),
          tolerance_percent: scalar(5, 'percent'),
          power_rating: scalar(0.25, 'watt'),
        },
      },
      {
        id: 'c',
        definition: 'capacitor',
        parameters: { capacitance: scalar(100e-6, 'farad'), voltage_rating: scalar(16, 'volt') },
      },
      { id: 'gnd', definition: 'ground' },
    ]
    const wire = (target: string, targetHandle: string, positive = false) => ({
      source: 'src',
      sourceHandle: positive ? 'terminal_positive' : 'terminal_negative',
      target,
      targetHandle,
    })
    return canvasToWorld(nodes, [
      wire('gnd', 'reference_terminal'),
      wire('r', 'terminal_a', true),
      wire('r', 'terminal_b'),
      wire('c', 'terminal_a', !reversed),
      wire('c', 'terminal_b', reversed),
    ])
  }

  test('a 24 V supply exceeds the capacitor rating on every board', () => {
    const w = board(24)
    const result = worstCaseAnalysis(w, solveWithRelays)
    expect(result.unassessed).toEqual([])
    const sampled = monteCarloAnalysis(w, solveWithRelays)
    expect(result.failures).toMatchObject([
      { source: 'c', code: 'capacitor-overvoltage', measured: 24, rated: 16, count: 3 },
    ])
    expect(sampled.failedBoards).toBe(500)
    expect(sampled.failures[0]?.count).toBe(500)
    const html = panel(result, sampled)
    expect(html).toContain('capacitor overvoltage')
    expect(html).toContain('24.0 V exceeds 16.0 V')
    expect(html).toContain('500 of 500 sampled boards')
    expect(html).not.toContain('✓')
  })

  test('a capacitor can be the sole rated reading on a passing board', () => {
    const w = board(12)
    const resistor = w.instances.get('r')
    if (!resistor?.parameters) throw new Error('Missing resistor')
    delete resistor.parameters.power_rating
    const result = worstCaseAnalysis(w, solveWithRelays)
    const sampled = monteCarloAnalysis(w, solveWithRelays, { samples: 4 })
    expect(entry(result, 'c', 'voltage')).toMatchObject({
      rating: 16,
      worstFractionOfRating: 0.75,
      exceedsRating: false,
    })
    expect(sampled.failedBoards).toBe(0)
    expect(panel(result, sampled)).toContain('0 of 4 sampled boards')
  })

  test('near-limit forward voltage contributes to the derating and tight margin warnings', () => {
    const w = board(15.99)
    const result = worstCaseAnalysis(w, solveDC)
    expect(result.derating?.worstFraction).toBeCloseTo(15.99 / 16, 6)
    expect(deratingDashboard(w, solveDC(w)).worstFraction).toBeCloseTo(15.99 / 16, 6)
    expect(panel(result)).toContain('Tight margin')
    expect(panel(result)).not.toContain('✓')
  })

  test('reversed capacitors are assessed separately from forward overvoltage', () => {
    const w = board(24, true)
    const result = worstCaseAnalysis(w, solveDC)
    expect(entry(result, 'c', 'voltage')).toMatchObject({ nominal: -24, exceedsRating: false })
    expect(result.derating?.entries.some((e) => e.partId === 'c')).toBe(false)
    expect(panel(result)).toContain('-24.0 V')
    const sampled = monteCarloAnalysis(w, solveDC, { samples: 4 })
    expect(sampled.failedBoards).toBe(4)
    expect(sampled.failures.map((f) => f.code)).toEqual(['capacitor-reverse-polarity'])
    expect(sampled.stats.find((s) => s.partId === 'c' && s.quantity === 'voltage')).toMatchObject({
      mean: -24,
      exceedFraction: 0,
    })
  })

  test('a 12 V supply passes in the forward direction and fails in reverse', () => {
    const forward = board(12)
    const reverse = board(12, true)
    expect(monteCarloAnalysis(forward, solveDC, { samples: 10 }).failedBoards).toBe(0)
    expect(worstCaseAnalysis(forward, solveDC).failures).toEqual([])
    const sampled = monteCarloAnalysis(reverse, solveDC, { samples: 10 })
    expect(sampled.failedBoards).toBe(10)
    expect(sampled.failures).toMatchObject([{ code: 'capacitor-reverse-polarity', count: 10 }])
    expect(panel(worstCaseAnalysis(reverse, solveDC))).toContain('capacitor reverse polarity')
  })

  test('the displayed scope excludes AC and transient excursions', () => {
    const w = board(0)
    const params = w.instances.get('src')?.parameters
    if (!params) throw new Error('Missing source')
    params.ac_amplitude = scalar(30, 'volt')
    params.frequency = scalar(50, 'hertz')
    const html = panel(worstCaseAnalysis(w, solveDC))
    expect(html).toContain('DC operating point only')
    expect(html).toContain('AC signals, transients')
  })

  test('an additional declared limit without a check is named instead of giving an all-clear', () => {
    const w = board(12)
    const params = w.instances.get('r')?.parameters
    if (!params) throw new Error('Missing resistor')
    params.rated_voltage = scalar(10, 'volt')
    params.voltage_rating = scalar(10, 'volt')
    const result = worstCaseAnalysis(w, solveDC)
    const html = panel(result, monteCarloAnalysis(w, solveDC, { samples: 3 }))
    expect(result.unassessed).toEqual(['r · rated voltage', 'r · voltage rating'])
    expect(entry(result, 'r', 'voltage')?.rating).toBeUndefined()
    expect(html).toContain('Unassessed ratings')
    expect(html).not.toContain('✓')
  })
})

describe('power and directional current margins', () => {
  const source = (volts: number) => ({
    id: 'src',
    definition: 'power_source',
    parameters: { nominal_voltage: scalar(volts, 'volt'), internal_resistance: scalar(0, 'ohm') },
  })
  const resistor = (ohms: number, tolerance = 5) => ({
    id: 'r',
    definition: 'resistor',
    parameters: {
      resistance: scalar(ohms, 'ohm'),
      tolerance_percent: scalar(tolerance, 'percent'),
    },
  })
  const ground = { id: 'gnd', definition: 'ground' }
  const wire = (source: string, sourceHandle: string, target: string, targetHandle: string) => ({
    source,
    sourceHandle,
    target,
    targetHandle,
  })
  const reference = wire('src', 'terminal_negative', 'gnd', 'reference_terminal')
  const sample = (world: ReturnType<typeof canvasToWorld>) =>
    monteCarloAnalysis(world, solveWithRelays, { samples: 4, random: () => 0.5 })

  test.each([
    7.5, 6.5,
  ])('loaded wiper at %s V gives the same track power in either orientation', (volts) => {
    const pot = {
      id: 'pot',
      definition: 'potentiometer',
      parameters: { ...defaultParameters('potentiometer'), resistance: scalar(100, 'ohm') },
    }
    // The lower 50 Ω segment in parallel with a 50 Ω load puts the wiper at V/3.
    const watts = (((2 * volts) / 3) ** 2 + (volts / 3) ** 2) / 50
    for (const reversed of [false, true]) {
      const world = canvasToWorld(
        [source(volts), pot, resistor(50), ground],
        [
          wire('src', 'terminal_positive', 'pot', reversed ? 'terminal_b' : 'terminal_a'),
          wire('src', 'terminal_negative', 'pot', reversed ? 'terminal_a' : 'terminal_b'),
          wire('pot', 'wiper', 'r', 'terminal_a'),
          wire('r', 'terminal_b', 'src', 'terminal_negative'),
          reference,
        ],
      )
      const result = worstCaseAnalysis(world, solveWithRelays)
      const power = entry(result, 'pot', 'power')
      expect(power?.nominal).toBeCloseTo(watts, 8)
      expect(power?.rating).toBe(0.5)
      expect(power?.exceedsRating).toBe(watts > 0.5)
      expect(result.derating?.worstFraction).toBeCloseTo(watts / 0.5, 8)
      expect(sample(world).failedBoards).toBe(watts > 0.5 ? 4 : 0)
    }
  })

  function diodeBoard(
    diode: CanvasNode,
    volts: number,
    reverse: boolean,
    ohms: number,
    tolerance = 5,
  ) {
    return canvasToWorld(
      [source(volts), diode, resistor(ohms, tolerance), ground],
      [
        wire('src', 'terminal_positive', 'r', 'terminal_a'),
        wire('r', 'terminal_b', diode.id, reverse ? 'cathode' : 'anode'),
        wire(diode.id, reverse ? 'anode' : 'cathode', 'src', 'terminal_negative'),
        reference,
      ],
    )
  }

  test.each([
    true,
    false,
  ])('Zener power limit applies independently of current (reverse = %s)', (reverse) => {
    const parameters = defaultParameters('diode_zener_silicon')
    if (reverse) {
      parameters.zener_voltage = scalar(10, 'volt')
      parameters.max_zener_current = scalar(0.1, 'ampere')
    }
    const zener = { id: 'z', definition: 'diode_zener_silicon', parameters }
    const w = reverse ? diodeBoard(zener, 12, true, 17.8, 0.1) : diodeBoard(zener, 3, false, 1)
    const result = worstCaseAnalysis(w, solveWithRelays)
    expect(result.unassessed).toEqual([])
    expect(result.failures).toEqual([])
    expect(entry(result, 'z', 'power')).toMatchObject({ rating: 1, exceedsRating: true })
    expect(entry(result, 'z', 'power')?.min).toBeGreaterThan(1)
    expect(result.derating?.worstFraction).toBeGreaterThan(1)
    const sampled = sample(w)
    expect(sampled.failedBoards).toBe(4)
    expect(panel(result, sampled)).not.toContain('✓')
  })

  test('a declared Zener power limit with no valid rating is unassessed', () => {
    const parameters = {
      ...defaultParameters('diode_zener_silicon'),
      power_dissipation_max: scalar(0, 'watt'),
    }
    const w = diodeBoard({ id: 'z', definition: 'diode_zener_silicon', parameters }, 3, false, 100)
    expect(worstCaseAnalysis(w, solveWithRelays).unassessed).toEqual(['z · power dissipation max'])
  })

  test.each([true, false])('a tunnel diode has a forward-only limit (reverse = %s)', (reverse) => {
    const diode = {
      id: 'd',
      definition: 'diode_tunnel',
      parameters: defaultParameters('diode_tunnel'),
    }
    const w = diodeBoard(diode, 1, reverse, 100)
    const { solution } = solveWithRelays(w)
    const inspector = partReadings(w, solution).get('d')
    expect(inspector?.current).toBeGreaterThan(0.005)
    expect(inspector?.signedCurrent).toBe(solution.branches.get('d'))
    expect(inspector?.power).toBeGreaterThan(0)
    const result = worstCaseAnalysis(w, solveWithRelays)
    const current = entry(result, 'd', 'current')
    expect(current?.nominal).toBe(solution.branches.get('d'))
    expect(current?.rating).toBe(0.005)
    expect(current?.exceedsRating).toBe(!reverse)
    expect((result.derating?.worstFraction ?? 0) > 1).toBe(!reverse)
    if (reverse) expect(current?.worstFractionOfRating).toBe(0)
    const sampled = sample(w)
    expect(sampled.failedBoards).toBe(reverse ? 0 : 4)
    expect(
      sampled.stats.find((s) => s.partId === 'd' && s.quantity === 'current')?.exceedFraction,
    ).toBe(reverse ? 0 : 1)
  })
})

describe('interactive DC sweeps', () => {
  test('a refused canvas retains its specific block diagnostic', () => {
    const solution = solveDC(divider(100, 100, 5))
    const warning = 'Unknown terminal in U1'
    expect(
      marginProblem({
        ...solution,
        status: 'invalid-circuit',
        converged: false,
        warnings: [warning],
      }),
    ).toBe(warning)
  })

  test('both sweeps can be cancelled after work begins, before another solve', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let now = 0
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
    try {
      const w = divider(1000, 1000, 5)
      const solve = vi.fn((world: typeof w) => {
        now += 20
        return solveDC(world)
      })
      const complete = vi.fn()
      for (const steps of [worstCaseSteps(w, solve), monteCarloSteps(w, solve)]) {
        solve.mockClear()
        const cancel = scheduleSweep(steps, now + 1000, complete)
        vi.advanceTimersToNextTimer()
        expect(solve).toHaveBeenCalledTimes(1)
        cancel()
        vi.runAllTimers()
        expect(solve).toHaveBeenCalledTimes(1)
        expect(complete).not.toHaveBeenCalled()
      }
      expect(panel(null)).toContain('Cancel')
      expect(panel(worstCaseAnalysis(w, solveDC), null, true)).toContain('Cancel')
    } finally {
      clock.mockRestore()
      vi.useRealTimers()
    }
  })

  test('a whole sweep shares one deadline and publishes no partial answer', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let now = 0
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
    try {
      const w = divider(1000, 1000, 5)
      const solve = vi.fn((world: typeof w) => {
        now += 20
        return solveDC(world)
      })
      const complete = vi.fn()
      scheduleSweep(monteCarloSteps(w, solve), 35, complete)
      vi.runAllTimers()
      expect(solve).toHaveBeenCalledTimes(2)
      expect(complete).toHaveBeenCalledExactlyOnceWith(null)
    } finally {
      clock.mockRestore()
      vi.useRealTimers()
    }
  })
})

describe('toleranceParts', () => {
  test('finds resistors with a tolerance, with their nominal + band', () => {
    const parts = toleranceParts(divider(1000, 2000, 5))
    expect(parts.map((p) => p.id).sort()).toEqual(['r1', 'r2'])
    const r1 = parts.find((p) => p.id === 'r1')
    expect(r1?.param).toBe('resistance')
    expect(r1?.nominal).toBe(1000)
    expect(r1?.tolFraction).toBeCloseTo(0.05, 9)
  })

  test('a part with no tolerance is not swept', () => {
    const world = divider(1000, 2000, 5)
    // Strip r2's tolerance → only r1 is a tolerance part.
    const r2 = world.instances.get('r2')
    if (r2?.parameters) r2.parameters.tolerance_percent = undefined as never
    expect(toleranceParts(world).map((p) => p.id)).toEqual(['r1'])
  })
})

describe('worstCaseAnalysis — the divider envelope is the exact corner math', () => {
  const result = worstCaseAnalysis(divider(1000, 2000, 5), solveDC)

  test('the output voltage (across R2) spans its true min/max corners', () => {
    const v = entry(result, 'r2', 'voltage')
    expect(v?.nominal).toBeCloseTo(6.0, 6) // 9·2000/3000
    // max: R2 high (2100), R1 low (950) → 9·2100/3050
    expect(v?.max).toBeCloseTo((9 * 2100) / 3050, 6) // 6.1967 V
    // min: R2 low (1900), R1 high (1050) → 9·1900/2950
    expect(v?.min).toBeCloseTo((9 * 1900) / 2950, 6) // 5.7966 V
  })

  test('the loop current spans both-low (max) to both-high (min)', () => {
    const i = entry(result, 'r2', 'current')
    expect(i?.nominal).toBeCloseTo(0.003, 9) // 9/3000
    expect(i?.max).toBeCloseTo(9 / 2850, 9) // both at −5%: 3.158 mA
    expect(i?.min).toBeCloseTo(9 / 3150, 9) // both at +5%: 2.857 mA
  })

  test('a real sweep ran (swept = true, two parts)', () => {
    expect(result.swept).toBe(true)
    expect(result.toleranceParts.length).toBe(2)
  })
})

describe('worst-case crosses the rating — the question that matters', () => {
  /** 9 V (ideal) → one R (±5%) → ground, with a power rating. */
  function loaded(rOhms: number, tol: number, powerRating: number) {
    const nodes: CanvasNode[] = [
      {
        id: 'src',
        definition: 'power_source',
        parameters: { nominal_voltage: scalar(9, 'volt'), internal_resistance: scalar(0, 'ohm') },
      },
      {
        id: 'r',
        definition: 'resistor',
        parameters: {
          resistance: scalar(rOhms, 'ohm'),
          tolerance_percent: scalar(tol, 'percent'),
          power_rating: scalar(powerRating, 'watt'),
        },
      },
      { id: 'gnd', definition: 'ground' },
    ]
    const edges = [
      { source: 'src', sourceHandle: 'terminal_positive', target: 'r', targetHandle: 'terminal_a' },
      { source: 'r', sourceHandle: 'terminal_b', target: 'src', targetHandle: 'terminal_negative' },
      {
        source: 'gnd',
        sourceHandle: 'reference_terminal',
        target: 'src',
        targetHandle: 'terminal_negative',
      },
    ]
    return canvasToWorld(nodes, edges)
  }

  test('nominal is under the rating but the worst (low-R) corner exceeds it', () => {
    // P = 81/R. Nominal R=100 → 0.81 W. Rating 0.83 W → nominal SAFE.
    const result = worstCaseAnalysis(loaded(100, 5, 0.83), solveDC)
    const p = entry(result, 'r', 'power')
    expect(p?.nominal).toBeCloseTo(0.81, 6)
    // worst: R at −5% = 95 Ω → 81/95 = 0.8526 W
    expect(p?.max).toBeCloseTo(81 / 95, 5)
    expect(p?.rating).toBe(0.83)
    expect(p?.worstFractionOfRating).toBeCloseTo(81 / 95 / 0.83, 4) // ~1.03
    expect(p?.exceedsRating).toBe(true) // nominal passed, a corner does not
  })

  test('a generous rating is never exceeded across the band', () => {
    const result = worstCaseAnalysis(loaded(100, 5, 2), solveDC)
    const p = entry(result, 'r', 'power')
    expect(p?.exceedsRating).toBe(false)
    expect(p?.worstFractionOfRating).toBeCloseTo(81 / 95 / 2, 4)
  })

  test('a failed low corner cannot be replaced with the safe nominal result', () => {
    const result = worstCaseAnalysis(loaded(100, 5, 0.83), (world) => {
      const solved = solveDC(world)
      const r = world.instances.get('r')?.parameters?.resistance?.value as { amount: number }
      return r.amount < 100 ? { ...solved, status: 'did-not-converge', converged: false } : solved
    })
    expect(entry(result, 'r', 'power')?.exceedsRating).toBeUndefined()
    expect(result.problem).toMatch(/corner.*settle/i)
    const html = panel(result)
    expect(html).toContain(result.problem)
    expect(html).not.toContain('✓')
  })

  test('one toleranced resistor needs just nominal, high and low solves, including derating', () => {
    let calls = 0
    const result = worstCaseAnalysis(loaded(100, 5, 2), (world) => {
      calls++
      return solveDC(world)
    })
    expect(calls).toBe(3)
    expect(result.derating?.worstFraction).toBeCloseTo(0.81 / 2)
  })

  test('no rating means no green all-clear', () => {
    const world = divider(100, 100, 5)
    const result = worstCaseAnalysis(world, solveDC)
    const sampled = monteCarloAnalysis(world, solveDC, { samples: 2 })
    const html = panel(result, sampled)
    expect(html).not.toContain('✓')
    expect(html).toContain('No rated readings')
    expect(html).toContain('Yield requires at least one rated reading.')
  })

  test('the panel shows board counts, and replaces them with a clear stop reason on failure', () => {
    const world = loaded(100, 5, 0.5)
    const result = worstCaseAnalysis(world, solveWithRelays)
    const sampled = monteCarloAnalysis(world, solveWithRelays, { samples: 4 })
    expect(panel(result, sampled)).toContain('4 of 4 sampled boards (100.0%)')
    const failed = monteCarloAnalysis(world, (w) => ({
      ...solveWithRelays(w),
      thermalConverged: false,
    }))
    const html = panel(result, failed)
    expect(html).toContain('Stopped at sample 1')
    expect(html).toContain('temperatures did not reach a steady state')
    expect(html).not.toContain('sampled boards')
  })

  test('an unsettled nominal solution does not produce a derating scorecard or a sweep', () => {
    const result = worstCaseAnalysis(loaded(100, 5, 2), (w) => ({
      ...solveWithRelays(w),
      relaysSettled: false,
    }))
    expect(result.swept).toBe(false)
    expect(result.derating).toBeNull()
    expect(panel(result)).toContain('switching states did not settle')
  })
})

describe('no toleranced parts → nothing to sweep', () => {
  test('swept is false and every envelope collapses to nominal', () => {
    const result = worstCaseAnalysis(divider(1000, 2000, 0), solveDC) // 0% tolerance
    expect(result.swept).toBe(false)
    const v = entry(result, 'r2', 'voltage')
    expect(v?.min).toBeCloseTo(v?.nominal ?? -1, 9)
    expect(v?.max).toBeCloseTo(v?.nominal ?? -1, 9)
  })
})

describe('deratingDashboard — the margin scorecard', () => {
  /** 9 V (ideal) → one R → ground, with a power rating. P = 81/R W. */
  function loaded(rOhms: number, powerRating: number) {
    const nodes: CanvasNode[] = [
      {
        id: 'src',
        definition: 'power_source',
        parameters: { nominal_voltage: scalar(9, 'volt'), internal_resistance: scalar(0, 'ohm') },
      },
      {
        id: 'r',
        definition: 'resistor',
        parameters: {
          resistance: scalar(rOhms, 'ohm'),
          tolerance_percent: scalar(5, 'percent'),
          power_rating: scalar(powerRating, 'watt'),
        },
      },
      { id: 'gnd', definition: 'ground' },
    ]
    const edges = [
      { source: 'src', sourceHandle: 'terminal_positive', target: 'r', targetHandle: 'terminal_a' },
      { source: 'r', sourceHandle: 'terminal_b', target: 'src', targetHandle: 'terminal_negative' },
      {
        source: 'gnd',
        sourceHandle: 'reference_terminal',
        target: 'src',
        targetHandle: 'terminal_negative',
      },
    ]
    return canvasToWorld(nodes, edges)
  }
  const powerEntry = (powerRating: number) => {
    const w = loaded(100, powerRating)
    return deratingDashboard(w, solveDC(w)).entries.find(
      (e) => e.partId === 'r' && e.quantity === 'power',
    )
  }

  test('comfortably under the rating bands SAFE', () => {
    const p = powerEntry(2) // 0.81 W of 2 W → 41 %
    expect(p?.fraction).toBeCloseTo(0.81 / 2, 3)
    expect(p?.band).toBe('safe')
  })

  test('approaching the rating bands CAUTION; past ~90 % bands CRITICAL', () => {
    expect(powerEntry(1.0)?.band).toBe('caution') // 0.81 → 81 %
    const crit = powerEntry(0.83) // 0.81 / 0.83 → 98 %
    expect(crit?.band).toBe('critical')
    expect(crit?.fraction ?? 0).toBeGreaterThanOrEqual(0.9)
  })

  test('worstFraction is the highest fraction-of-a-rating on the board', () => {
    const w = loaded(100, 0.83)
    expect(deratingDashboard(w, solveDC(w)).worstFraction).toBeCloseTo(0.81 / 0.83, 3)
  })

  test('temperature margin uses board ambient unless the part has its own ambient', () => {
    const w = loaded(100, 2)
    const params = w.instances.get('r')?.parameters
    if (!params) throw new Error('Missing resistor')
    params.thermal_resistance_junction_ambient = scalar(10, 'kelvin_per_watt')
    params.max_operating_temperature = scalar(100, 'celsius')
    const thermal = (ambient: number) =>
      worstCaseAnalysis(w, solveDC, ambient).derating?.entries.find(
        (e) => e.quantity === 'temperature',
      )
    // The 810 mW resistor heats 8.1 °C above its ambient.
    expect(thermal(80)?.fraction).toBeCloseTo(8.1 / 20)
    const result = worstCaseAnalysis(w, solveDC, 80)
    expect(entry(result, 'r', 'temperature')?.worstFractionOfRating).toBeCloseTo(
      ((81 / 95) * 10) / 20,
    )
    expect(panel(result)).toContain('43% of thermal headroom')
    expect(panel(result)).not.toContain('Tight margin')
    expect(thermal(100)?.band).toBe('critical')
    params.ambient_temperature = scalar(60, 'celsius')
    expect(thermal(80)?.fraction).toBeCloseTo(8.1 / 40)
    expect(
      entry(worstCaseAnalysis(w, solveDC, 80), 'r', 'temperature')?.worstFractionOfRating,
    ).toBeCloseTo(((81 / 95) * 10) / 40)
  })
})
