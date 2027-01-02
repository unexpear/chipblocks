import { describe, expect, test } from 'vitest'
import { deserializeCircuit, systemFile } from '../src/renderer/circuit-file.ts'
import { circuitFileToFlow } from '../src/renderer/circuit-flow.ts'
import { outlineRing } from '../src/renderer/pcb-board.ts'
import {
  buildManufacturingZip,
  FAB_FILE_NAMES,
  innerCopperFileName,
} from '../src/renderer/pcb-fab.ts'
import { DEFAULT_STACKUP_OPTIONS } from '../src/renderer/pcb-stackup.ts'
import { solveCanvasDispatch } from '../src/renderer/pipeline/solve-canvas.ts'
import { serializeSpiceNetlist } from '../src/renderer/spice-netlist.ts'
import { demoSystem } from '../src/renderer/system-demo.ts'
import { buildSystemZip, systemExportProblems } from '../src/renderer/system-export.ts'
import { systemBoardFab } from '../src/renderer/system-fab.ts'
import { systemOperatingPoint } from '../src/renderer/system-solve.ts'
import { crc32 } from '../src/zip-store.ts'

const WHEN = new Date('2026-09-12T00:00:00Z')
const decode = new TextDecoder()

// Walk the local headers independently of any entry list the exporter knows.
function unpack(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const files = new Map<string, Uint8Array>()
  let offset = 0
  while (view.getUint32(offset, true) === 0x04034b50) {
    expect(view.getUint16(offset + 8, true)).toBe(0)
    const start = offset + 30
    const end = start + view.getUint16(offset + 26, true)
    const name = decode.decode(bytes.subarray(start, end))
    expect(files.has(name)).toBe(false)
    const dataStart = end + view.getUint16(offset + 28, true)
    const dataEnd = dataStart + view.getUint32(offset + 18, true)
    const data = bytes.subarray(dataStart, dataEnd)
    expect(crc32(data)).toBe(view.getUint32(offset + 14, true))
    files.set(name, data)
    offset = dataEnd
  }
  expect(view.getUint32(offset, true)).toBe(0x02014b50)
  expect(view.getUint16(bytes.byteLength - 12, true)).toBe(files.size)
  return {
    names: [...files.keys()],
    text: (name: string) => decode.decode(files.get(name)),
    bytes: (name: string) => {
      const data = files.get(name)
      if (!data) throw new Error(`Missing ${name}`)
      return data
    },
  }
}

describe('Physical return on the standalone LED board', () => {
  function indicator(count: number, grounded = true) {
    const file = demoSystem().boards[1]?.circuit
    const supply = file?.nodes.find((n) => n.id === 'V1')
    if (!file || !supply) throw new Error('Missing supply')
    supply.parameters = {
      ...supply.parameters,
      terminal_count: { value: { kind: 'scalar', amount: count, unit: 'count' } },
    }
    if (count === 1) file.wires = file.wires.filter((w) => w.sourceHandle !== 'terminal_negative')
    if (!grounded) file.wires = file.wires.filter((w) => w.target !== 'G')
    const flow = circuitFileToFlow(file)
    if (!flow.ok) throw new Error(flow.reason)
    const solved = solveCanvasDispatch(flow.nodes, flow.edges)
    const inputs = systemBoardFab(file, { ...solved, cablePads: new Map() })
    const exported = buildManufacturingZip({
      ...inputs,
      when: WHEN,
      netlistText: serializeSpiceNetlist(file).netlist,
    })
    return { inputs, solved, exported }
  }

  test.each([1, 2])('exports the return trace and grounded SPICE source with %i leads', (count) => {
    const { inputs, solved, exported } = indicator(count)
    expect(solved.solution.branches.get('D1')).toBeCloseTo(0.02, 4)
    const net = inputs.ratsnest.padBoxes.find((p) => p.pad === 'V1/2')?.net
    expect(net).toBeDefined()
    expect(inputs.routing.traces.some((trace) => trace.net === net)).toBe(true)
    expect(exported.validation.problems).toEqual([])
    const files = unpack(exported.bytes)
    const copper = files.text(FAB_FILE_NAMES.topCopper)
    expect(copper).toContain(`%TO.P,V1,2*%\n%TO.N,${net}*%`)
    expect(copper).toContain(`%TO.P,D1,1*%\n%TO.N,${net}*%`)
    expect(files.text('netlist.cir')).toMatch(/^V1 \d+ 0 DC 5$/m)
  })

  test('a one-lead source with no ground path to its load blocks the ZIP', () => {
    const { exported } = indicator(1, false)
    expect(exported.validation.problems.join(' ')).toMatch(/physical ground return/)
    expect(exported.bytes.length).toBe(0)
  })
})

describe('Multi-board assembly export', () => {
  test('saving an equivalent custom outline cannot bypass scored-edge clearance on export', () => {
    const design = demoSystem()
    const file = design.boards[0]?.circuit
    const supply = systemOperatingPoint(design).boards.get('supply')
    if (!file || !supply) throw new Error('Missing supply')
    const { board } = systemBoardFab(file, supply)
    const { x, w } = board.outline
    // Right copper edge is 0.35 mm inside the boundary.
    file.traces = [
      {
        net: 'net_1',
        netPads: ['V1/2'],
        layer: 'top',
        widthMm: 0.2,
        points: [
          { x: 1.77, y: 1.28 },
          { x: x + w - 0.45, y: 1.28 },
        ],
      },
    ]
    file.vScoredSides = ['right']
    const exportSaved = () => {
      const loaded = deserializeCircuit(JSON.stringify(systemFile(design)))
      if (!loaded.ok || !loaded.file.system) throw new Error('Could not reload assembly')
      return buildSystemZip(loaded.file.system, WHEN)
    }
    expect(exportSaved().bytes).toHaveLength(0)
    file.boardProfile = { points: outlineRing(board) }
    const blocked = exportSaved()
    expect(blocked.bytes).toHaveLength(0)
    expect(blocked.problems.join(' ')).toContain('0.4 mm of the V-scored board edge (right)')
    file.vScoredSides = []
    expect(exportSaved().problems).toEqual([])
  })

  test('writes a deterministic archive with separate validated board ZIPs', () => {
    const design = demoSystem()
    const original = structuredClone(design)
    const point = systemOperatingPoint(design)
    expect(systemExportProblems(design, point.analysis, point.boards)).toEqual([])
    const result = buildSystemZip(design, WHEN)
    expect(result.problems).toEqual([])
    const archive = unpack(result.bytes)
    expect(archive.names).toEqual([
      'assembly.txt',
      'bom.csv',
      'wiring.csv',
      'wiring.svg',
      'cut-list.csv',
      'connector-pins.csv',
      'validation-report.txt',
      'assembly-fit.txt',
      'boards/B1.zip',
      'boards/B2.zip',
    ])
    for (const name of ['boards/B1.zip', 'boards/B2.zip']) {
      const pcb = unpack(archive.bytes(name))
      expect(pcb.names).toContain(FAB_FILE_NAMES.topCopper)
      expect(pcb.names).toContain(FAB_FILE_NAMES.drill)
      expect(pcb.text(FAB_FILE_NAMES.report)).toContain('STATUS: PASS')
    }
    expect(design).toEqual(original)
    expect(buildSystemZip(design, WHEN).bytes).toEqual(result.bytes)
  })

  function repeatedBoards() {
    const design = demoSystem()
    const socket = design.boards[0]?.connectors[0]
    const indicator = design.boards[1]
    if (!socket || !indicator) throw new Error('Missing demo board')
    socket.kind = 'terminal'
    const second = { ...structuredClone(indicator), id: 'indicator-copy' }
    design.boards.push(second)
    design.cables.push(
      ...design.cables.map((c) => ({ ...c, id: `${c.id}-2`, to: { ...c.to, boardId: second.id } })),
    )
    return { design, indicator, second }
  }

  test('each board and the combined BOM distinguish close resistor values after reload', () => {
    const { design, indicator, second } = repeatedBoards()
    for (const [board, amount] of [
      [indicator, 150.1],
      [second, 150.4],
    ] as const) {
      const resistor = board.circuit.nodes.find((node) => node.id === 'R1')
      if (!resistor) throw new Error('Missing resistor')
      resistor.parameters = {
        ...resistor.parameters,
        resistance: { value: { kind: 'scalar', amount, unit: 'ohm' } },
      }
    }
    const loaded = deserializeCircuit(JSON.stringify(systemFile(design)))
    if (!loaded.ok || !loaded.file.system) throw new Error('Could not reload assembly')
    const result = buildSystemZip(loaded.file.system, WHEN)
    expect(result.problems).toEqual([])
    const archive = unpack(result.bytes)
    for (const [ref, value] of [
      ['B2', '150.1 Ω'],
      ['B3', '150.4 Ω'],
    ] as const) {
      expect(archive.text('bom.csv')).toContain(`${value},${ref}.R1,R_0603_1608Metric,1,resistor`)
      expect(unpack(archive.bytes(`boards/${ref}.zip`)).text(FAB_FILE_NAMES.bom)).toContain(
        `${value},R1,`,
      )
    }
  })

  test('repeated boards retain separate references and produce identical files after reload', () => {
    const { design } = repeatedBoards()
    const result = buildSystemZip(design, WHEN)
    expect(result.problems).toEqual([])
    const archive = unpack(result.bytes)
    expect(archive.text('bom.csv')).toContain('150 Ω,"B2.R1,B3.R1",R_0603_1608Metric,2,resistor')
    expect(archive.text('validation-report.txt')).toContain('6 of 6 wired pins')
    expect(archive.names).toContain('boards/B3.zip')
    const loaded = deserializeCircuit(JSON.stringify(systemFile(design)))
    if (!loaded.ok || !loaded.file.system) throw new Error('Could not reload assembly')
    expect(buildSystemZip(loaded.file.system, WHEN).bytes).toEqual(result.bytes)
  })

  test('combined BOM counts shared packages and conductors, wiring maps both silk references to physical pads and signed readings', () => {
    const design = demoSystem()
    const archive = unpack(buildSystemZip(design, WHEN).bytes)
    const bom = archive.text('bom.csv')
    expect(bom).toMatch(/"B1.V1,B2.V1",PinHeader_1x02_.*?,2,power_source/)
    expect(bom).toContain('150 Ω,B2.R1')
    expect(bom).toMatch(/"W1,W2",—,2,Conductor/)
    const csv = archive.text('wiring.csv')
    expect(csv).toContain('"supply","V1","1","V1","terminal_positive"')
    expect(csv).toContain('"load","V1","1","V1","terminal_positive"')
    const rows = csv.trim().split('\n').slice(1)
    expect(rows).toHaveLength(2)
    const point = systemOperatingPoint(design)
    for (const [i, wire] of design.cables.entries()) {
      const reading = point.analysis.cables.get(wire.id)
      expect(rows[i]?.split(',').slice(-3).map(Number)).toEqual([
        reading?.resistanceOhm,
        reading?.currentA,
        reading?.dropV,
      ])
    }
    expect(archive.text('wiring.svg')).toContain('B2.V1 pad 2')
    expect(archive.text('assembly.txt')).toContain('B1.V1 pad 1 → B2.V1 pad 1')
    const report = archive.text('validation-report.txt')
    expect(report).toContain('STATUS: PASS')
    expect(report).toMatch(/W2 .* -[\d.]+ mA {2}-[\d.]+ µV/)
    expect(report).toContain('DC operating point')
    expect(report).not.toMatch(/NaN|undefined/)
  })

  test('reports missing pin ratings and refuses an exceeded current limit', () => {
    const design = demoSystem()
    const pin = design.boards[1]?.connectors[0]?.pins[0]
    if (!pin) throw new Error('Missing indicator pin')
    delete pin.maxCurrentA
    const archive = unpack(buildSystemZip(design, WHEN).bytes)
    expect(archive.text('validation-report.txt')).toContain(
      '3 of 4 wired pins have a current limit.',
    )
    expect(archive.text('wiring.csv')).toContain('To Pin limit (A)')
    expect(archive.text('wiring.csv')).not.toContain('undefined')
    pin.maxCurrentA = 0.001
    const blocked = buildSystemZip(design, WHEN)
    expect(blocked.problems.join(' ')).toMatch(/above .*rating/)
    expect(blocked.bytes.byteLength).toBe(0)
  })

  test('assembly instructions include model coverage, actual return, limits and revision by pad', () => {
    const design = demoSystem()
    const wire = design.cables[0],
      connector = design.boards[0]?.connectors[0]
    if (!wire || !connector) throw new Error('Missing demo wiring')
    connector.family = '=1+2'
    connector.pitchMm = 2.54
    Object.assign(wire, {
      contactOhm: 0.1,
      capacitanceF: 1e-9,
      capacitanceReturnId: 'return',
      maxCurrentA: 1,
      thermalCPerW: 30,
    })
    const archive = unpack(buildSystemZip(design, WHEN).bytes)
    expect(archive.text('cut-list.csv')).toMatch(
      /"W1".*"B1.V1 pad 1","B2.V1 pad 1",0.1,1,"",1e-9,"W2",30/,
    )
    expect(archive.text('connector-pins.csv')).toContain(`"B1",1,"J1","header","'=1+2",2.54,1`)
    expect(archive.text('validation-report.txt')).toContain(
      '1 of 2 conductors have a current limit.',
    )
    expect(archive.text('assembly-fit.txt')).toContain('unverified')
    expect(archive.text('assembly.txt')).toContain('cut-list.csv')
    wire.maxCurrentA = 0.001
    expect(buildSystemZip(design, WHEN).bytes).toHaveLength(0)
  })

  test('recomputes saved scenario results before publishing and blocks newly failed limits', () => {
    const design = demoSystem()
    const check = {
      mode: 'range' as const,
      channel: ['current', 'feed'] as ['current', string],
      min: 0,
      max: 0.1,
      startMs: 0,
      endMs: 1,
    }
    design.scenarios = [
      { id: 'bench', name: 'Bench check', durationMs: 1, steps: 10, events: [], checks: [check] },
    ]
    const first = buildSystemZip(design, WHEN)
    expect(first.problems).toEqual([])
    expect(unpack(first.bytes).text('system-tests.txt')).toContain('PASS')
    check.max = 0.001
    const blocked = buildSystemZip(design, WHEN)
    expect(blocked.bytes).toHaveLength(0)
    expect(blocked.problems.join(' ')).toContain('Bench check')
  })

  test('each archive follows its own saved board, layer stack and revision', () => {
    const design = demoSystem()
    const board = design.boards[1]
    if (!board) throw new Error('Missing indicator')
    board.revision = 7
    board.circuit.stackup = { ...DEFAULT_STACKUP_OPTIONS, copperLayers: 4 }
    const archive = unpack(buildSystemZip(design, WHEN).bytes)
    expect(archive.text('assembly.txt')).toContain('rev 7  boards/B2.zip')
    const supply = unpack(archive.bytes('boards/B1.zip'))
    const load = unpack(archive.bytes('boards/B2.zip'))
    expect(supply.names).not.toContain(innerCopperFileName(1))
    expect(load.names).toContain(innerCopperFileName(1))
    expect(load.text(FAB_FILE_NAMES.stackup)).toContain('4 copper')
    expect(load.text(FAB_FILE_NAMES.bom)).toContain('150 Ω,R1')
    expect(supply.text(FAB_FILE_NAMES.bom)).not.toContain('150 Ω')
  })

  test('treats names as plain data in archive paths, CSV, instructions and diagram', () => {
    const design = demoSystem()
    const cable = design.cables[0]
    if (!cable) throw new Error('Missing lead')
    cable.name = '=1+2'
    for (const board of design.boards) board.name = '../x, "<script>" &\ny'
    const archive = unpack(buildSystemZip(design, WHEN).bytes)
    expect(archive.names.filter((s) => s.endsWith('.zip'))).toEqual([
      'boards/B1.zip',
      'boards/B2.zip',
    ])
    const svg = archive.text('wiring.svg')
    expect(svg).toContain('&lt;script&gt;')
    expect(svg).not.toContain('<script>')
    expect(archive.text('wiring.csv')).toContain('"../x, ""<script>"" & y"')
    expect(archive.text('wiring.csv')).toContain('"\'=1+2"')
    expect(archive.text('assembly.txt')).not.toContain('&\ny')
  })

  test('rechecks for missing cables and stale pin assignments after a successful preflight', () => {
    const design = demoSystem()
    const { analysis, boards } = systemOperatingPoint(design)
    expect(systemExportProblems(design, analysis, boards)).toEqual([])
    const pin = design.boards[1]?.connectors[0]?.pins[0]
    if (!pin) throw new Error('Missing pin')
    pin.pad = '77'
    const stale = buildSystemZip(design, WHEN)
    expect(stale.problems.join(' ')).toMatch(/no longer matches/)
    expect(stale.bytes.byteLength).toBe(0)
    design.cables.pop()
    expect(buildSystemZip(design, WHEN).bytes.byteLength).toBe(0)
  })

  test('a failing manufacturing check on either board blocks the entire system', () => {
    const design = demoSystem()
    const [supply, load] = design.boards
    if (!supply || !load) throw new Error('Missing demo boards')
    supply.circuit.recesses = [{ x: 1, y: 1, w: 1, h: 1, depthMm: 0.2, side: 'top' }]
    load.circuit.traces = [
      {
        net: 'orphan',
        netPads: ['absent/1'],
        widthMm: 0.25,
        points: [
          { x: 1, y: 1 },
          { x: 2, y: 1 },
        ],
        layer: 'top',
      },
    ]
    const { analysis, boards } = systemOperatingPoint(design)
    expect(analysis.status).toBe('solved')
    const problems = systemExportProblems(design, analysis, boards)
    expect(problems.join(' ')).toMatch(/B1 .*?recess/)
    expect(problems.join(' ')).toMatch(/B2 .*?original pads/)
    expect(buildSystemZip(design, WHEN)).toEqual({ bytes: new Uint8Array(), problems })
  })

  test('preflight rejects incomplete readings and checks copper against the system solution', () => {
    const design = demoSystem()
    const { analysis, boards } = systemOperatingPoint(design)
    expect(systemExportProblems(design, { ...analysis, status: 'incomplete' }, boards)).not.toEqual(
      [],
    )
    expect(
      systemExportProblems(design, { ...analysis, pinVolts: new Map() }, boards).join(' '),
    ).toMatch(/voltage/)
    expect(
      systemExportProblems(design, { ...analysis, cables: new Map() }, boards).join(' '),
    ).toMatch(/incomplete cable/)
    const load = boards.get('indicator')
    if (!load) throw new Error('Missing board operating point')
    load.solution.branches.set('wire_w1', 8)
    expect(systemExportProblems(design, analysis, boards).join(' ')).toMatch(/rating/)
    load.solution.branches.clear()
    expect(systemExportProblems(design, analysis, boards).join(' ')).toMatch(
      /cover every wired pad/,
    )
  })
})
