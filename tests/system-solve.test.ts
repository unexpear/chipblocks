import { describe, expect, it } from 'vitest'
import { VDIVIDER_BLOCK } from '../src/renderer/builtin-blocks.ts'
import { deserializeCircuit, systemFile } from '../src/renderer/circuit-file.ts'
import { availablePins } from '../src/renderer/system-boards.ts'
import { demoSystem } from '../src/renderer/system-demo.ts'
import { buildSystemZip } from '../src/renderer/system-export.ts'
import { systemBoardFab } from '../src/renderer/system-fab.ts'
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

function resistorLoad(ohms: number) {
  const demo = example()
  const { indicator, resistor, load, negative } = demo
  resistor.parameters = { resistance: scalar(ohms, 'ohm') }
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
  return demo
}

function reload(design: ReturnType<typeof demoSystem>) {
  const loaded = deserializeCircuit(JSON.stringify(systemFile(design)))
  if (!loaded.ok || !loaded.file.system) throw new Error('Could not reload system')
  return loaded.file.system
}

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
    const { design, feed, ground } = resistorLoad(250)
    feed.lengthM = 400
    feed.gaugeAwg = 30
    ground.lengthM = 30
    ground.gaugeAwg = 16
    const solved = solveSystem(design)
    expect(solved.diagnostics).toEqual([])
    const wireR = COPPER_RESISTIVITY_OHM_M * (400 / awgAreaM2(30) + 30 / awgAreaM2(16))
    expect(solved.cables.get('feed')?.currentA).toBeCloseTo(5 / (250 + 1.7 + wireR), 10)
  })

  it.each([5, 100])('checks voltage clearance on cable-only pads after reload at %i V', (volts) => {
    const { design, source, positive, load } = resistorLoad(1e6)
    source.parameters = { ...source.parameters, nominal_voltage: scalar(volts, 'volt') }
    positive.voltageV = load.voltageV = volts
    const saved = reload(design)
    const point = systemOperatingPoint(saved)
    expect(point.analysis.diagnostics).toEqual([])
    for (const board of saved.boards) {
      const readings = point.boards.get(board.id)
      if (!readings) throw new Error('Missing board solution')
      const inputs = systemBoardFab(board.circuit, readings)
      expect(inputs.routing.traces).toEqual([])
      expect(inputs.voltageEvaluated).toBe(true)
      expect(inputs.drc.some((f) => f.code === 'voltage-clearance')).toBe(volts === 100)
      const pin = readings.cablePads.get(board.id === 'supply' ? 'V1/1' : 'R1/1')
      if (!pin) throw new Error('Missing cable reading')
      expect(pin.voltageV).toBeCloseTo(volts, 3)
      pin.voltageV = undefined
      const incomplete = systemBoardFab(board.circuit, readings)
      expect(incomplete.voltageEvaluated).toBe(false)
      expect(incomplete.connectionProblems?.join(' ')).toMatch(/cover every wired pad/)
    }
    const archive = buildSystemZip(saved, new Date())
    expect(archive.bytes.length > 0).toBe(volts === 5)
    if (volts === 100) {
      expect(archive.problems.some((p) => p.startsWith('B1 '))).toBe(true)
      expect(archive.problems.some((p) => p.startsWith('B2 '))).toBe(true)
    }
  })

  it('requires a real source on a power rail even through a passive terminal', () => {
    const { design, supply, positive, load } = resistorLoad(1000)
    supply.circuit = example().indicator.circuit
    load.role = 'passive'
    expect(buildSystemZip(design, new Date()).problems).toEqual([])
    positive.role = 'load'
    expect(solveSystem(design).diagnostics.map((d) => d.code)).toContain('missing-supply')
    expect(buildSystemZip(design, new Date()).bytes.length).toBe(0)
    // A passive terminal physically wired to a real source on the same rail works.
    const extra = example().supply
    extra.id = 'extra'
    design.boards.push(extra)
    const socket = design.boards[1]?.connectors[0]
    if (!socket) throw new Error('Missing connector')
    socket.kind = 'terminal'
    design.cables.push(
      ...design.cables.map((c) => ({
        ...c,
        id: `${c.id}-extra`,
        from: { ...c.from, boardId: extra.id },
      })),
    )
    expect(solveSystem(design).diagnostics).toEqual([])
    expect(buildSystemZip(design, new Date()).bytes.length).toBeGreaterThan(0)
  })

  it('follows a series resistor to the source without following the shared return', () => {
    const { design, supply, positive } = example()
    supply.circuit.nodes.push({
      id: 'Rs',
      definition: 'resistor',
      x: 300,
      y: 220,
      parameters: { resistance: scalar(1, 'ohm') },
    })
    const series = {
      id: 'series',
      source: 'V1',
      sourceHandle: 'terminal_positive',
      target: 'Rs',
      targetHandle: 'terminal_a',
    }
    supply.circuit.wires.push(series)
    Object.assign(
      positive,
      availablePins(supply).find((p) => p.terminal === 'terminal_b'),
    )
    expect(solveSystem(design).diagnostics).toEqual([])
    series.source = 'G'
    series.sourceHandle = 'reference_terminal'
    expect(solveSystem(design).diagnostics.map((d) => d.code)).toContain('missing-supply')
  })

  it.each(['ohm', 'volt'])('validates embedded block parameter units on reload (%s)', (unit) => {
    const { design, indicator, resistor } = example()
    const inner = { ...resistor, id: 'R', parameters: { resistance: scalar(150, unit) } }
    delete resistor.parameters
    resistor.definition = 'block'
    resistor.footprintId = 'R_0805_2012Metric'
    resistor.block = {
      origin: { x: 0, y: 0 },
      name: 'Group',
      nodes: [inner],
      edges: [],
      ports: ['terminal_a', 'terminal_b'].map((id, index) => ({
        id,
        label: id,
        side: index ? 'right' : 'left',
        inner: { nodeId: 'R', handleId: id },
      })),
    }
    indicator.circuit.version = 3
    const saved = reload(design)
    const result = solveSystem(saved)
    expect(result.status).toBe(unit === 'ohm' ? 'solved' : 'invalid')
    if (unit === 'volt')
      expect(result.diagnostics).toContainEqual(
        expect.objectContaining({
          boardId: indicator.id,
          message: expect.stringMatching(/R1\/R.*ohm/),
        }),
      )
    expect(buildSystemZip(saved, new Date()).bytes.length > 0).toBe(unit === 'ohm')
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

  it('checks an optional power input fed through a second pad on the same rail', () => {
    const { design, indicator, input, load, feed } = example()
    input.parameters = { ...input.parameters, nominal_voltage: scalar(3.3, 'volt') }
    load.required = false
    load.voltageV = 3.3
    const target = availablePins(indicator).find(
      (pin) => pin.partId === 'R1' && pin.terminal === 'terminal_a',
    )
    if (!target) throw new Error('Missing alternate pad')
    indicator.connectors.push({
      id: 'J2',
      name: 'J2',
      kind: 'header',
      pins: [{ ...target, id: '1', required: false, role: 'passive', label: 'Feed' }],
    })
    const original = endpointKey(feed.to)
    for (const connector of ['J1', 'J2']) {
      feed.to.connectorId = connector
      const saved = reload(design)
      expect(solveSystem(saved).diagnostics.map((d) => d.code)).toContain('voltage-mismatch')
      expect(buildSystemZip(saved, new Date()).bytes).toHaveLength(0)
    }
    delete load.voltageV
    expect(solveSystem(design).diagnostics.map((d) => d.code)).toContain('voltage-mismatch')
    input.parameters.nominal_voltage = scalar(5, 'volt')
    const repaired = solveSystem(reload(design))
    expect(repaired.status).toBe('solved')
    expect(repaired.pinVolts.has(original)).toBe(false)
    expect(buildSystemZip(design, new Date()).problems).toEqual([])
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
    const invalid = solveSystem(design)
    expect(invalid.status).toBe('invalid')
    expect(invalid.diagnostics.map((d) => d.code)).toContain('unmodeled-wire')
    expect(invalid.pinVolts.size).toBe(0)
    resistor.definition = 'resistor'
    resistor.parameters = {}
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
    expect(solveSystem(design).diagnostics.map((d) => d.code)).toContain('unmodeled-wire')
    const [first, second] = indicator.circuit.wires
    if (!first || !second) throw new Error('Missing resistor wires')
    first.targetHandle = 'collector'
    second.sourceHandle = 'emitter'
    expect(solveSystem(design).diagnostics.map((d) => d.code)).toContain('partial-model')
    first.targetHandle = 'terminal_a'
    second.sourceHandle = 'terminal_b'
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
