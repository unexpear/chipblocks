import { describe, expect, it } from 'vitest'
import { VDIVIDER_BLOCK } from '../src/renderer/builtin-blocks.ts'
import { availablePins } from '../src/renderer/system-boards.ts'
import { demoSystem } from '../src/renderer/system-demo.ts'
import { buildSystemZip } from '../src/renderer/system-export.ts'
import { endpointKey } from '../src/renderer/system-model.ts'
import { solveSystem, systemOperatingPoint } from '../src/renderer/system-solve.ts'
import { awgAreaM2, COPPER_RESISTIVITY_OHM_M } from '../src/renderer/wire-length.ts'

function example() {
  const design = demoSystem()
  const [supply, indicator] = design.boards
  const [feed, ground] = design.cables
  const source = supply?.circuit.nodes.find((n) => n.definition === 'power_source')
  const input = indicator?.circuit.nodes.find((n) => n.definition === 'power_source')
  const resistor = indicator?.circuit.nodes.find((n) => n.definition === 'resistor')
  const socket = supply?.connectors[0]
  const positive = socket?.pins[0]
  const load = indicator?.connectors[0]?.pins[0]
  const negative = indicator?.connectors[0]?.pins[1]
  if (
    !supply ||
    !indicator ||
    !feed ||
    !ground ||
    !source ||
    !input ||
    !resistor ||
    !positive ||
    !socket ||
    !load ||
    !negative
  )
    throw new Error('Missing example fixture')
  return {
    design,
    supply,
    indicator,
    feed,
    ground,
    positive,
    socket,
    load,
    negative,
    source,
    input,
    resistor,
  }
}
const scalar = (amount: number, unit: string) => ({ value: { kind: 'scalar', amount, unit } })

describe('System DC', () => {
  it('uses one physical supply and the entire LED circuit with local IDs and a resistive return', () => {
    const { design, feed, ground } = example()
    const before = structuredClone(design)
    const { analysis, boards } = systemOperatingPoint(design)
    expect(analysis.diagnostics).toEqual([])
    expect(analysis.status).toBe('solved')
    const current = analysis.cables.get(feed.id)?.currentA
    if (current === undefined) throw new Error('Missing feed')
    expect(current).toBeCloseTo(0.02, 4)
    expect(analysis.cables.get(ground.id)?.currentA).toBeCloseTo(-current, 11)
    expect(analysis.pinVolts.get(endpointKey(ground.from))).toBeCloseTo(0, 12)
    const drop = (current * COPPER_RESISTIVITY_OHM_M * feed.lengthM) / awgAreaM2(feed.gaugeAwg)
    expect(analysis.pinVolts.get(endpointKey(ground.to))).toBeCloseTo(drop, 11)
    expect(analysis.cables.get(ground.id)?.dropV).toBeCloseTo(-drop, 11)
    expect(analysis.cables.get(feed.id)?.dropV).toBeCloseTo(drop, 11)
    expect(analysis.supplyWatts.get('supply')).toBeCloseTo(current * (5 - current * 1.7), 10)
    expect(analysis.supplyWatts.has('indicator')).toBe(false)
    expect(boards.get('supply')?.solution.branches.get('V1')).toBeCloseTo(-current, 11)
    const led = boards.get('indicator')
    expect(led?.solution.branches.has('V1')).toBe(false)
    expect(led?.solution.branches.get('D1')).toBeCloseTo(current, 9)
    expect(led?.solution.branches.get('wire_w1')).toBeCloseTo(current, 9)
    expect([...(led?.world.instances.keys() ?? [])].some((id) => id.includes('system_pin_'))).toBe(
      false,
    )
    expect(design).toEqual(before)
  })

  it('keeps the same source reference when the board order and wire directions change', () => {
    const { design, feed } = example()
    const original = solveSystem(design)
    design.boards.reverse()
    const from = feed.from
    feed.from = feed.to
    feed.to = from
    const reversed = solveSystem(design)
    expect(reversed.status).toBe('solved')
    for (const [key, value] of original.pinVolts)
      expect(reversed.pinVolts.get(key)).toBeCloseTo(value, 10)
    expect(reversed.cables.get('feed')?.currentA).toBeCloseTo(
      -(original.cables.get('feed')?.currentA ?? Number.NaN),
      10,
    )
  })

  it('solves bare resistor pads directly, including long cable resistance at different gauges', () => {
    const { design, indicator, resistor, load, negative, feed, ground } = example()
    resistor.parameters = { resistance: scalar(250, 'ohm') }
    indicator.circuit.nodes = [resistor]
    indicator.circuit.wires = []
    const pins = availablePins(indicator)
    Object.assign(
      load,
      pins.find((p) => p.terminal === 'terminal_a'),
    )
    Object.assign(
      negative,
      pins.find((p) => p.terminal === 'terminal_b'),
    )
    feed.lengthM = 400
    feed.gaugeAwg = 30
    ground.lengthM = 30
    ground.gaugeAwg = 16
    const solved = solveSystem(design)
    expect(solved.diagnostics).toEqual([])
    const wireR = COPPER_RESISTIVITY_OHM_M * (400 / awgAreaM2(30) + 30 / awgAreaM2(16))
    expect(solved.cables.get('feed')?.currentA).toBeCloseTo(5 / (250 + 1.7 + wireR), 10)
  })

  it('counts parallel boards sharing a terminal against the total supply rating', () => {
    const { design, indicator, socket, positive } = example()
    const extra = structuredClone(indicator)
    extra.id = 'indicator-2'
    design.boards.push(extra)
    socket.kind = 'terminal'
    positive.maxCurrentA = 0.03
    design.cables.push(
      ...design.cables.map((c) => ({ ...c, id: `${c.id}-2`, to: { ...c.to, boardId: extra.id } })),
    )
    const result = solveSystem(design)
    expect(result.diagnostics.map((d) => d.code)).toEqual(['supply-overload'])
    expect(result.status).toBe('invalid')
    expect(result.supplyWatts.get('supply')).toBeGreaterThan(0.19)
  })

  it('resolves grouped package ports and honors the individual board ambient', () => {
    const { design, indicator, load, negative } = example()
    indicator.circuit.nodes = [
      { id: 'U', definition: 'block', block: VDIVIDER_BLOCK, x: 10, y: 15 },
    ]
    indicator.circuit.wires = []
    const pins = availablePins(indicator)
    Object.assign(
      load,
      pins.find((p) => p.terminal === 'in'),
    )
    Object.assign(
      negative,
      pins.find((p) => p.terminal === 'gnd'),
    )
    const point = systemOperatingPoint(design)
    expect(point.analysis.diagnostics).toEqual([])
    expect(point.boards.get(indicator.id)?.solution.branches.get('U.r2')).toBeCloseTo(0.00025, 6)
    indicator.circuit.projectAmbientC = 85
    const warm = solveSystem(design)
    expect(warm.cables.get('feed')?.currentA).toBeGreaterThan(0.00025)
  })

  it('checks board component limits at the system operating point', () => {
    const { design, resistor } = example()
    resistor.parameters = { resistance: scalar(60, 'ohm') }
    const result = solveSystem(design)
    expect(result.status).toBe('invalid')
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'led-overloaded', boardId: 'indicator' }),
    )
  })

  it('refuses crossed polarity, missing return, driver contention and incompatible voltage', () => {
    const { design, feed, ground, load } = example()
    const check = (code: string) => {
      const result = solveSystem(design)
      expect(result.status).toBe('invalid')
      expect(result.diagnostics.map((d) => d.code)).toContain(code)
      expect(result.cables.get(feed.id)?.currentA).toBeUndefined()
      expect(result.pinVolts.size).toBe(0)
    }
    const leads = [feed.to, ground.to] as const
    feed.to = leads[1]
    ground.to = leads[0]
    check('reversed-power')
    feed.to = leads[0]
    ground.to = leads[1]
    design.cables = [feed]
    check('missing-return')
    design.cables.push(ground)
    load.role = 'supply'
    check('incompatible-direction')
    load.role = 'load'
    load.voltageV = 3.3
    check('voltage-mismatch')
    load.voltageV = 5
    feed.lengthM = 0
    check('cable-geometry')
    feed.lengthM = 0.3
    feed.gaugeAwg = 11
    check('cable-geometry')
  })

  it('blocks export after a load revision until the virtual source, physical source and pins agree', () => {
    const { design, indicator, input, source, load, positive } = example()
    const when = new Date('2026-01-01T00:00:00Z')
    indicator.revision++
    input.parameters = { ...input.parameters, nominal_voltage: scalar(3.3, 'volt') }
    const changed = solveSystem(design)
    expect(changed.diagnostics.map((d) => d.code)).toContain('voltage-mismatch')
    expect(changed.pinVolts.size).toBe(0)
    expect(buildSystemZip(design, when).bytes.byteLength).toBe(0)
    source.parameters = { ...source.parameters, nominal_voltage: scalar(3.3, 'volt') }
    expect(solveSystem(design).status).toBe('invalid')
    for (const pin of [load, positive]) {
      pin.voltageV = 3.3
      pin.label = '+3.3 V'
    }
    const repaired = solveSystem(design)
    expect(repaired.diagnostics).toEqual([])
    expect(repaired.cables.get('feed')?.currentA).toBeLessThan(0.012)
    expect(buildSystemZip(design, when).bytes.byteLength).toBeGreaterThan(0)
  })

  it('keeps AC and missing nominal input voltage visible even though the local supply is removed', () => {
    const { design, input } = example()
    const settings = input.parameters
    input.parameters = { ...settings, ac_amplitude: scalar(1, 'volt') }
    expect(solveSystem(design).diagnostics).toContainEqual(
      expect.objectContaining({ code: 'unsupported-ac', boardId: 'indicator' }),
    )
    input.parameters = {}
    expect(solveSystem(design).diagnostics.map((d) => d.code)).toContain('missing-input-voltage')
  })

  it('rejects an old two-pad assignment after changing the source lead count', () => {
    const { design, input, source, resistor } = example()
    resistor.parameters = { resistance: scalar(1000, 'ohm') }
    for (const part of [input, source]) {
      const original = part.parameters
      for (const count of [1, 3]) {
        part.parameters = { ...original, terminal_count: scalar(count, 'count') }
        expect(solveSystem(design).diagnostics.map((d) => d.code)).toContain('unsupported-header')
      }
      part.parameters = { ...original }
    }
    expect(solveSystem(design).status).toBe('solved')
  })

  it('never publishes a solved DC answer from an AC or partially modeled circuit', () => {
    const { design, source, resistor } = example()
    const original = source.parameters
    source.parameters = { ...original, ac_amplitude: scalar(1, 'volt') }
    expect(solveSystem(design).diagnostics.map((d) => d.code)).toContain('unsupported-ac')
    source.parameters = { ...original }
    resistor.definition = 'missing_model'
    const result = solveSystem(design)
    expect(result.status).toBe('incomplete')
    expect(result.diagnostics.map((d) => d.code)).toContain('partial-model')
    expect(result.pinVolts.size).toBe(0)
    expect(result.supplyWatts.size).toBe(0)
  })

  it('rejects skipped branches, broken wires and power drivers relabeled as passive', () => {
    const { design, indicator, resistor, load } = example()
    load.role = 'passive'
    expect(solveSystem(design).diagnostics.map((d) => d.code)).toContain('incompatible-direction')
    load.role = 'load'
    const original = resistor.definition
    resistor.definition = 'transistor_bjt_npn'
    expect(solveSystem(design).diagnostics.map((d) => d.code)).toContain('partial-model')
    resistor.definition = original
    indicator.circuit.wires.push({
      id: 'broken',
      source: 'missing',
      sourceHandle: 'terminal_a',
      target: 'R1',
      targetHandle: 'terminal_b',
    })
    expect(solveSystem(design).diagnostics.map((d) => d.code)).toContain('unmodeled-wire')
  })

  it('refuses invalid board wire resistance and reports a malformed device without throwing', () => {
    const { design, indicator, resistor } = example()
    const wire = indicator.circuit.wires[0]
    if (!wire) throw new Error('Missing board wire')
    wire.gaugeAwg = 99999
    expect(solveSystem(design).diagnostics.map((d) => d.code)).toContain('invalid-wire-resistance')
    wire.gaugeAwg = 22
    // Simulate a malformed model in an open board, before file validation.
    Object.assign(resistor, { parameters: { resistance: null } })
    const point = systemOperatingPoint(design)
    expect(point.analysis.status).toBe('invalid')
    expect(point.analysis.diagnostics.map((d) => d.code)).toContain('invalid-board-model')
    expect(point.boards.size).toBe(0)
    expect(point.analysis.cables.size).toBe(0)
    expect(buildSystemZip(design, new Date()).bytes.byteLength).toBe(0)
  })
})
