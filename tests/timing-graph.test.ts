import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, test } from 'vitest'
import type { BlockData } from '../src/renderer/blocks.ts'
import {
  D_FLIPFLOP_BLOCK,
  D_LATCH_BLOCK,
  INVERTER_BLOCK,
  NAND2_BLOCK,
  NOR2_BLOCK,
} from '../src/renderer/builtin-blocks.ts'
import {
  characterizeGate,
  flipFlopTiming,
  forwardDepth,
  gateDelay,
  isClockedBlock,
  isSequentialBlock,
  traceTimingPaths,
} from '../src/renderer/timing-graph.ts'
import { TimingPanel } from '../src/renderer/timing-panel.tsx'
import { analyzeTiming, type RegisterTiming } from '../src/static-timing.ts'

describe('isSequentialBlock — registers are the timing endpoints', () => {
  test('flip-flops / latches / registers are sequential; gates are not', () => {
    expect(isSequentialBlock('logic_d_flipflop')).toBe(true)
    expect(isSequentialBlock('logic_register_4bit')).toBe(true)
    expect(isSequentialBlock('logic_sr_latch')).toBe(true)
    expect(isSequentialBlock('logic_nand')).toBe(false)
    expect(isSequentialBlock('logic_not')).toBe(false)
  })
})

describe('isClockedBlock — the canvas identifies registers by their clock pin', () => {
  test('the real D flip-flop has a clock pin → sequential; gates do not', () => {
    // dropped blocks carry data.definition "block", so identification is structural, not by id
    expect(isClockedBlock(D_FLIPFLOP_BLOCK)).toBe(true)
    expect(isClockedBlock(INVERTER_BLOCK)).toBe(false)
    expect(isClockedBlock(NAND2_BLOCK)).toBe(false)
  })
})

describe('characterizeGate — real R_on + input C from the gate transistors', () => {
  test('the inverter at 5 V: output R is the weaker PMOS pull-up; input C = both gates', () => {
    const c = characterizeGate(INVERTER_BLOCK, 5)
    // PMOS pull-up R_on = 1/(0.0062·(5−2.5)) ≈ 64.5 Ω — worse than the ~13 Ω NMOS pull-down
    expect(c.outputResistance).toBeCloseTo(64.5, 0)
    // the input drives both the PMOS and NMOS gate: 2 × 60 pF C_iss
    expect(c.inputCapacitance.get('in')).toBeCloseTo(120e-12, 13)
  })

  test('the NAND presents an input capacitance on each of its two input pins', () => {
    const c = characterizeGate(NAND2_BLOCK, 5)
    expect(c.inputCapacitance.get('a')).toBeCloseTo(120e-12, 13)
    expect(c.inputCapacitance.get('b')).toBeCloseTo(120e-12, 13)
  })

  test('a NOR sums its SERIES PMOS pull-up — ~2× the inverter pull-up', () => {
    // NOR pull-up = two PMOS in series → 2 × 64.5 Ω ≈ 129 Ω (the old single-transistor count gave 64.5)
    expect(characterizeGate(NOR2_BLOCK, 5).outputResistance).toBeCloseTo(129, 0)
  })
})

describe('gateDelay — a real gate delay on a real fan-out', () => {
  test('an inverter driving four gate-inputs (120 pF each) + 10 pF wire → ~22 ns', () => {
    const t = gateDelay(INVERTER_BLOCK, 5, [120e-12, 120e-12, 120e-12, 120e-12], 10e-12)
    // ln2 · 64.5 Ω · (480 + 10) pF ≈ 21.9 ns
    expect(t).toBeCloseTo(21.9e-9, 9)
  })
})

const mockRegister: BlockData = {
  name: 'FF',
  origin: { x: 0, y: 0 },
  nodes: [],
  edges: [],
  ports: [
    { id: 'd', label: 'D', side: 'left', inner: { nodeId: 'x', handleId: 'in' } },
    { id: 'clk', label: 'CLK', side: 'left', inner: { nodeId: 'x', handleId: 'clk' } },
    { id: 'q', label: 'Q', side: 'right', inner: { nodeId: 'x', handleId: 'out' } },
  ],
}
const node = (id: string, definition: string, block: BlockData) => ({
  id,
  data: { definition, block },
})
const TRACE = { supplyVoltage: 5, wireCapacitance: 0, defaultInputCapacitance: 120e-12 }

describe('traceTimingPaths — register → gates → register', () => {
  test('the timing panel withholds a hold pass when the supply cannot switch the gate', () => {
    const nodes = [
      node('FF1', 'block', D_FLIPFLOP_BLOCK),
      node('INV', 'block', INVERTER_BLOCK),
      node('FF2', 'block', D_FLIPFLOP_BLOCK),
    ]
    const edges = [
      { source: 'FF1', sourceHandle: 'q', target: 'INV', targetHandle: 'in' },
      { source: 'INV', sourceHandle: 'out', target: 'FF2', targetHandle: 'd' },
    ]
    const timing = (supplyVoltage: number) => {
      const options = { ...TRACE, supplyVoltage, wireCapacitance: 5e-12 }
      const paths = traceTimingPaths(nodes, edges, options)
      const report = analyzeTiming(paths, flipFlopTiming(supplyVoltage, options), 1e-6)
      const text = renderToStaticMarkup(
        createElement(TimingPanel, { report, clockDetected: true, light: false }),
      )
        .replace(/<[^>]+>/g, ' ')
        .replace(/ +/g, ' ')
      return { report, text }
    }
    expect(timing(5).text).toContain('Hold ok')
    const low = timing(1)
    expect(low.report.state).toBe('blocked')
    expect(low.report.why.explanations[0]?.cause?.kind).toBe('timing')
    expect(low.report.why.firstBlockedHop?.kind).toBe('device-state')
    expect(low.text).toContain('Hold unavailable')
    expect(low.text).not.toContain('Hold ok')
  })

  test('a flip-flop through two inverters to a flip-flop = one path, both gates, summed delay', () => {
    const nodes = [
      node('r1', 'logic_d_flipflop', mockRegister),
      node('g1', 'logic_not', INVERTER_BLOCK),
      node('g2', 'logic_not', INVERTER_BLOCK),
      node('r2', 'logic_d_flipflop', mockRegister),
    ]
    const edges = [
      { source: 'r1', sourceHandle: 'q', target: 'g1', targetHandle: 'in' },
      { source: 'g1', sourceHandle: 'out', target: 'g2', targetHandle: 'in' },
      { source: 'g2', sourceHandle: 'out', target: 'r2', targetHandle: 'd' },
    ]
    const paths = traceTimingPaths(nodes, edges, TRACE)
    expect(paths).toHaveLength(1)
    expect(paths[0]?.from).toBe('r1')
    expect(paths[0]?.to).toBe('r2')
    expect(paths[0]?.gates).toEqual(['g1', 'g2'])
    // each inverter ≈ ln2 · 64.5 Ω · 120 pF ≈ 5.37 ns → ~10.7 ns total
    expect(paths[0]?.logicDelayMax).toBeCloseTo(10.73e-9, 9)
  })

  test('a combinational loop is guarded (it stops, it does not hang)', () => {
    const nodes = [
      node('r1', 'logic_d_flipflop', mockRegister),
      node('g1', 'logic_not', INVERTER_BLOCK),
      node('g2', 'logic_not', INVERTER_BLOCK),
    ]
    const edges = [
      { source: 'r1', sourceHandle: 'q', target: 'g1', targetHandle: 'in' },
      { source: 'g1', sourceHandle: 'out', target: 'g2', targetHandle: 'in' },
      { source: 'g2', sourceHandle: 'out', target: 'g1', targetHandle: 'in' }, // loop back
    ]
    // no register downstream of the loop → no path, and crucially no infinite recursion
    expect(traceTimingPaths(nodes, edges, TRACE)).toHaveLength(0)
  })

  test('the traced path feeds analyzeTiming → a real max frequency', () => {
    const nodes = [
      node('r1', 'logic_d_flipflop', mockRegister),
      node('g1', 'logic_not', INVERTER_BLOCK),
      node('r2', 'logic_d_flipflop', mockRegister),
    ]
    const edges = [
      { source: 'r1', sourceHandle: 'q', target: 'g1', targetHandle: 'in' },
      { source: 'g1', sourceHandle: 'out', target: 'r2', targetHandle: 'd' },
    ]
    const paths = traceTimingPaths(nodes, edges, TRACE)
    const reg: RegisterTiming = { clockToQ: 5e-9, setup: 2e-9, hold: 1e-9 }
    const report = analyzeTiming(paths, reg, 50e-9)
    // T_min = 5 + ~5.4 + 2 ≈ 12.4 ns → f_max ≈ 80 MHz
    expect(report.maxFrequency).toBeGreaterThan(50e6)
    expect(report.maxFrequency).toBeLessThan(120e6)
    expect(report.setupViolated).toBe(false)
  })
})

describe('flip-flop timing traced from its real master-slave internals', () => {
  test('a D latch has a finite forward depth E→Q and D→Q — the cross-couple does not loop', () => {
    const eq = forwardDepth(D_LATCH_BLOCK, 'e', 'q')
    const dq = forwardDepth(D_LATCH_BLOCK, 'd', 'q')
    // a real path of a few NAND stages through the latch — feedback-guarded, so finite, not Infinity
    expect(eq).toBeGreaterThanOrEqual(2)
    expect(eq).toBeLessThanOrEqual(6)
    expect(dq).toBeGreaterThanOrEqual(2)
    expect(dq).toBeLessThanOrEqual(6)
  })

  test('an unreachable port pair has depth 0 (no path), not Infinity', () => {
    expect(forwardDepth(D_LATCH_BLOCK, 'q', 'd')).toBe(0)
  })

  test('flipFlopTiming gives real positive clock-to-Q / setup / hold from the NAND + inverter delays', () => {
    const t = flipFlopTiming(5, { wireCapacitance: 5e-12, defaultInputCapacitance: 120e-12 })
    expect(t.clockToQ).toBeGreaterThan(0)
    expect(t.setup).toBeGreaterThan(0)
    expect(t.hold).toBeGreaterThan(0)
    // depth × one real NAND delay → discrete-2N7000 ns-scale, not ps (IC) or ms (absurd)
    expect(t.clockToQ).toBeLessThan(1e-6)
    expect(t.clockToQ).toBeGreaterThan(1e-12)
    // clock-to-Q and setup are each (latch depth) × the SAME single NAND delay
    const nandFromCq = t.clockToQ / forwardDepth(D_LATCH_BLOCK, 'e', 'q')
    const nandFromSetup = t.setup / forwardDepth(D_LATCH_BLOCK, 'd', 'q')
    expect(nandFromCq).toBeCloseTo(nandFromSetup, 15)
  })
})
