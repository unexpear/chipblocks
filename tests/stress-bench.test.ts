/** @vitest-environment jsdom */
import type { Edge, Node } from '@xyflow/react'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import { MAX_STRESS_STEPS, runStressSweep } from '../src/renderer/stress-bench.ts'
import { StressBench } from '../src/renderer/stress-bench-panel.tsx'

const scalar = (amount: number, unit: string) => ({ value: { kind: 'scalar', amount, unit } })
const node = (id: string, definition: string, parameters?: Record<string, unknown>): Node =>
  ({
    id,
    position: { x: 0, y: 0 },
    data: { definition, ...(parameters ? { parameters } : {}) },
  }) as unknown as Node

// Battery → 100 Ω resistor → back to battery, with ground. Power in the resistor = (V/101)^2 · 100, so a
// 0.25 W resistor crosses its rating at V ≈ 5.05 V.
const nodes: Node[] = [
  node('bat', 'power_source', {
    nominal_voltage: scalar(1, 'volt'),
    internal_resistance: scalar(1, 'ohm'),
  }),
  node('r1', 'resistor', { resistance: scalar(100, 'ohm'), power_rating: scalar(0.25, 'watt') }),
  node('gnd', 'ground'),
]
const edges: Edge[] = [
  {
    id: 'e1',
    source: 'bat',
    sourceHandle: 'terminal_positive',
    target: 'r1',
    targetHandle: 'terminal_a',
  },
  {
    id: 'e2',
    source: 'r1',
    sourceHandle: 'terminal_b',
    target: 'bat',
    targetHandle: 'terminal_negative',
  },
  {
    id: 'e3',
    source: 'gnd',
    sourceHandle: 'reference_terminal',
    target: 'bat',
    targetHandle: 'terminal_negative',
  },
] as unknown as Edge[]

const supplyAxis = {
  kind: 'param' as const,
  targets: [{ nodeId: 'bat', param: 'nominal_voltage' }],
}

describe('stress-bench sweep', () => {
  it('ramps the supply and finds where the resistor overpowers', () => {
    const r = runStressSweep(nodes, edges, supplyAxis, 1, 20, 20, 25)
    expect(r.values.length).toBe(20)
    expect(r.values[0]).toBeCloseTo(1, 6)
    expect(r.values[r.values.length - 1]).toBeCloseTo(20, 6)

    const r1 = r.failingParts.find((p) => p.partId === 'r1')
    expect(r1).toBeDefined()
    if (!r1) return
    expect(r1.worstCode).toBe('resistor-overpower')
    // crosses ~5.05 V — first failing sweep point is just above that
    expect(r1.firstFailValue).toBeGreaterThan(4)
    expect(r1.firstFailValue).toBeLessThan(7)
    // it's safe from the bottom of the range up to the failure boundary
    expect(r1.safeFrom).toBeCloseTo(1, 5)
    expect((r1.safeTo ?? 99) < r1.firstFailValue).toBe(true)
    // the circuit's overall safe window starts at the low end
    expect(r.safeWindow?.from).toBeCloseTo(1, 5)
  })

  it('reports no failures across a benign range', () => {
    const r = runStressSweep(nodes, edges, supplyAxis, 1, 4, 8, 25)
    expect(r.failingParts).toEqual([])
    expect(r.totalParts).toBeGreaterThan(0)
    expect(r.noFailure).toBe(r.totalParts)
    // the whole swept range is safe
    expect(r.safeWindow?.from).toBeCloseTo(1, 6)
    expect(r.safeWindow?.to).toBeCloseTo(4, 6)
  })

  it('reports the first failure in SWEEP ORDER, not the numeric minimum (descending sweep)', () => {
    // 20 → 1 V: the resistor overpowers at the HIGH end, which comes first in this sweep.
    const r = runStressSweep(nodes, edges, supplyAxis, 20, 1, 20, 25)
    const r1 = r.failingParts.find((p) => p.partId === 'r1')
    expect(r1?.firstFailValue).toBeGreaterThan(15)
  })

  it('warns (and doesn’t claim safe) when the swept parameter isn’t on the target', () => {
    const bogus = { kind: 'param' as const, targets: [{ nodeId: 'r1', param: 'not_a_param' }] }
    const r = runStressSweep(nodes, edges, bogus, 1, 20, 10, 25)
    expect(r.warning).toBeDefined()
    expect(r.safeWindow).toBeNull()
    expect(r.points).toEqual([])
    const partial = { ...bogus, targets: [...supplyAxis.targets, ...bogus.targets] }
    expect(runStressSweep(nodes, edges, partial, 1, 20, 10, 25).safeWindow).toBeNull()
  })

  it.each([
    [100000, MAX_STRESS_STEPS],
    [3.5, 4],
    [-1, 2],
    [Number.NaN, 2],
  ])('keeps both endpoints for %s steps', (steps, count) => {
    const r = runStressSweep(nodes, edges, supplyAxis, 20, 0.1, steps, 25)
    expect(r.values).toHaveLength(count)
    expect(r.values[0]).toBe(20)
    expect(r.values.at(-1)).toBe(0.1)
  })

  it('reports a missing ground without calling it thermal runaway or showing a safe window', () => {
    const r = runStressSweep(nodes.slice(0, 2), edges.slice(0, 2), supplyAxis, 1, 20, 3, 25)
    expect(r.points).toHaveLength(3)
    expect(r.points.every((p) => !p.converged && p.reason?.includes('ground'))).toBe(true)
    expect(r.safeWindow).toBeNull()
    expect(r.totalParts).toBe(0)
  })

  it('cannot certify an unconnected target using readings from another circuit', () => {
    const loose = node('r2', 'resistor', { resistance: scalar(10, 'ohm') })
    const axis = { kind: 'param' as const, targets: [{ nodeId: 'r2', param: 'resistance' }] }
    const r = runStressSweep([...nodes, loose], edges, axis, 1, 100, 3, 25)
    expect(r.safeWindow).toBeNull()
    expect(r.points[0]?.reason).toContain('r2')
  })

  it('explains an unsupported device instead of showing a passing sweep', () => {
    const unknown = nodes.map((n) => (n.id === 'r1' ? node('r1', 'unknown_device') : n))
    const r = runStressSweep(unknown, edges, supplyAxis, 1, 5, 3, 25)
    expect(r.safeWindow).toBeNull()
    expect(r.points[0]?.reason).toMatch(/unsupported/i)
  })

  it('retains the failure when a resistor burns open but excludes the unsettled point', () => {
    const burning = nodes.map((n) =>
      n.id === 'r1'
        ? node('r1', 'resistor', {
            resistance: scalar(100, 'ohm'),
            temperature_coefficient: scalar(-5e-4, 'per_kelvin'),
            thermal_resistance_junction_ambient: scalar(340, 'kelvin_per_watt'),
            max_operating_temperature: scalar(155, 'celsius'),
            power_rating: scalar(0.25, 'watt'),
          })
        : n,
    )
    const r = runStressSweep(burning, edges, supplyAxis, 1, 25, 2, 25)
    expect(r.points[1]?.reason).toContain('temperatures')
    expect(r.points[1]?.failures.some((f) => f.code === 'part-overtemperature')).toBe(true)
    expect(r.safeWindow).toEqual({ from: 1, to: 1 })
  })

  it('uses the routed resistance for the failure boundary', () => {
    // At 50 mA the bare loop needs 5.05 V. Adding 900 mm of AWG 22 drops about 2.4 mV.
    const route = new Map([
      [
        'e1',
        [
          { x: 0, y: 0 },
          { x: 900, y: 0 },
        ],
      ],
    ])
    const straight = runStressSweep(nodes, edges, supplyAxis, 5.051, 5.06, 2, 25)
    const routed = runStressSweep(nodes, edges, supplyAxis, 5.051, 5.06, 2, 25, route)
    expect(straight.failingParts[0]?.firstFailValue).toBe(5.051)
    expect(routed.failingParts[0]?.firstFailValue).toBe(5.06)
  })
})

it('shows the actual refusal, hides outdated readings, and validates step counts', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.createElement('div')
  const root = createRoot(container)
  const render = (sheet: Node[], wiring: Edge[], baseAmbientC = 25) =>
    act(() => {
      root.render(
        createElement(StressBench, {
          nodes: sheet,
          edges: wiring,
          baseAmbientC,
          onClose: () => {},
        }),
      )
    })
  try {
    render([], [])
    const button = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Sweep'),
    )
    const steps = container.querySelector('input[max]')
    if (!button || !steps) throw new Error('Missing sweep controls')
    act(() => button.click())
    expect(container.textContent).toContain('ground')
    expect(container.textContent).not.toMatch(/✓|runaway/)
    render(nodes, edges)
    act(() => button.click())
    expect(container.textContent).toContain('✓')
    render(
      nodes.map((n) => ({ ...n, selected: true })),
      edges,
    )
    expect(container.textContent).toContain('✓')
    render(nodes, edges, 50)
    expect(container.textContent).toContain('Run the sweep again')
    expect(container.textContent).not.toContain('✓')
    act(() => button.click())
    expect(container.textContent).toContain('✓')
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(steps, '2.5')
      steps.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(button.disabled).toBe(true)
    expect(container.textContent).toContain('whole number')
    expect(container.textContent).not.toContain('✓')
  } finally {
    act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})
