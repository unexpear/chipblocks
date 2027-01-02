import { describe, expect, test } from 'vitest'
import { type BlockData, groupSelection } from '../src/renderer/blocks.ts'
import { INVERTER_BLOCK } from '../src/renderer/builtin-blocks.ts'
import { deserializeCircuit, serializeCircuit } from '../src/renderer/circuit-file.ts'
import { circuitFileToFlow } from '../src/renderer/circuit-flow.ts'
import { inspectNet } from '../src/renderer/net-inspector.ts'
import {
  networkIslands,
  networkOverview,
  networkWirePath,
} from '../src/renderer/network-overview.ts'
import {
  detectOutputContention,
  endpointKey,
  handleOfEndpoint,
  nodeOfEndpoint,
} from '../src/renderer/output-contention.ts'
import { defaultParameters } from '../src/renderer/part-defaults.ts'
import { buildManufacturingZip } from '../src/renderer/pcb-fab.ts'
import {
  solveCanvasDispatch,
  solveTransientDispatch,
} from '../src/renderer/pipeline/solve-canvas.ts'
import { simulationTestWorld } from '../src/renderer/simulation-test-world.ts'
import { systemBoardFab } from '../src/renderer/system-fab.ts'
import { exportVerilog } from '../src/renderer/verilog.ts'

const wire = (
  id: string,
  source: string,
  sourceHandle: string,
  target: string,
  targetHandle: string,
) => ({ id, source, sourceHandle, target, targetHandle })
const label = (id: string, value: string, x: number) => ({
  id,
  position: { x, y: 120 },
  data: { definition: 'net_label', label: id, parameters: { net_name: { value } } },
})
function piece(id: string, x: number, output: boolean) {
  const block: BlockData = {
    name: 'Group',
    origin: { x: 0, y: 0 },
    nodes: [
      { id: 'R', definition: 'resistor', x: 0, y: 0, parameters: defaultParameters('resistor') },
    ],
    edges: [],
    ports: [
      {
        id: 'in',
        label: 'In',
        side: 'left',
        drive: 'input',
        inner: { nodeId: 'R', handleId: 'terminal_a' },
      },
      {
        id: 'out',
        label: 'Out',
        side: 'right',
        drive: output ? 'push_pull' : 'input',
        unit: output ? 'volt' : 'ampere',
        inner: { nodeId: 'R', handleId: 'terminal_b' },
      },
    ],
  }
  return {
    id,
    position: { x, y: 120 },
    data: { definition: 'block', label: id, footprintId: 'R_0805_2012Metric', block },
  }
}
const links = [
  wire('a', 'R1', 'out', 'L1', 'reference_terminal'),
  wire('b', 'L2', 'reference_terminal', 'R2', 'out'),
]
const symbols = [label('L1', ' BUS ', 230), label('L2', 'BUS', 290)]
const outputs = [piece('R1', 100, true), piece('R2', 400, true), ...symbols]

describe('electrical connections through named labels and ground symbols', () => {
  test('a label joining mismatched pins fails for DC, transient and saved checks, including across a block boundary', () => {
    const nodes = [piece('R1', 100, true), piece('R2', 400, false), ...symbols]
    const grouped = groupSelection(nodes, links, new Set(['R1', 'L1']), 'pair', 'Pair')
    if ('reason' in grouped) throw new Error(grouped.reason)
    for (const drawing of [{ nodes, edges: links }, grouped]) {
      const dc = solveCanvasDispatch(drawing.nodes, drawing.edges)
      expect(dc.solution.status).toBe('invalid-circuit')
      expect(dc.solution.warnings.join(' ')).toMatch(/unit .*cannot connect/)
      expect(
        solveTransientDispatch(drawing.nodes, drawing.edges, { timeStep: 1e-6, duration: 1e-5 })
          .result.status,
      ).toBe('invalid-circuit')
      expect(() => simulationTestWorld(drawing.nodes, drawing.edges)).toThrow(
        /unit .*cannot connect/,
      )
      const inspected = inspectNet(drawing.nodes, drawing.edges, 'R2 out')
      expect(inspected?.diagnostics[0]?.code).toBe('incompatible-connection')
      expect(inspected?.why.explanations[0]?.cause?.kind).toBe('incompatible-connection')
      const row = networkOverview(drawing.nodes, drawing.edges, new Map())[0]
      expect(row?.id).toBe(inspected?.root)
      expect(row?.drivers).toHaveLength(1)
      expect(row?.topology).toBe('attention')
    }
  })

  test('reloaded names with spaces, slashes or literal escapes keep distinct pin identities', () => {
    const names = [
      ['a b', 'c'],
      ['a', 'b c'],
      ['a%20b', 'c'],
      ['U1', 'OUT/Z [0]'],
      ['A/1', 'out'],
      ['A', '1/out'],
      ['A%2F1', 'out'],
    ] as const
    const nodes = names.map(([node, pin], index) => {
      const part = piece(node, index * 100, true)
      const output = part.data.block.ports[1]
      if (!output) throw new Error('Missing pin')
      output.id = pin
      return part
    })
    const labels = names.map((_, index) => label(`label${index}`, `name${index}`, index * 100))
    const edges = names.map(([node, pin], index) =>
      wire(`e${index}`, node, pin, `label${index}`, 'reference_terminal'),
    )
    const saved = serializeCircuit([...nodes, ...labels], edges)
    const reopened = deserializeCircuit(JSON.stringify(saved))
    if (!reopened.ok) throw new Error('Could not reopen named pins')
    const flow = circuitFileToFlow(reopened.file)
    if (!flow.ok) throw new Error(flow.reason)
    expect(detectOutputContention(flow.nodes, flow.edges)).toEqual([])
    expect(networkOverview(flow.nodes, flow.edges, new Map())).toHaveLength(names.length)
    expect(() => simulationTestWorld(flow.nodes, flow.edges)).not.toThrow()
    expect(endpointKey('U1', 'OUT/Z [0]')).toBe('U1 OUT/Z [0]')
    names.forEach(([node, pin], index) => {
      const key = endpointKey(node, pin)
      expect(nodeOfEndpoint(key)).toBe(node)
      expect(handleOfEndpoint(key)).toBe(pin)
      const result = inspectNet(flow.nodes, flow.edges, key)
      expect(result?.drivers).toMatchObject([{ nodeId: node, portId: pin }])
      expect(result?.passives).toMatchObject([{ portLabel: `name${index}` }])
    })
  })

  test('slash-containing IDs survive grouping, save, expansion and probing of both ends of a divider', () => {
    const high = piece('A/1', 100, true)
    const low = piece('A', 400, true)
    const port = low.data.block.ports[1]
    if (!port) throw new Error('Missing pin')
    port.id = '1/out'
    const devices = [
      high,
      low,
      ...['power_source', 'ground'].map((definition, i) => ({
        id: definition,
        data: { definition, parameters: defaultParameters(definition) },
        position: { x: 200 * i, y: 250 },
      })),
    ]
    const wires = [
      wire('a1', 'power_source', 'terminal_positive', 'A/1', 'out'),
      wire('b1', 'A/1', 'in', 'A', 'in'),
      wire('c1', 'A', '1/out', 'power_source', 'terminal_negative'),
      wire('d1', 'ground', 'reference_terminal', 'power_source', 'terminal_negative'),
    ]
    const grouped = groupSelection(devices, wires, new Set(['A/1', 'A']), 'pair', 'Pair')
    if ('reason' in grouped) throw new Error(grouped.reason)
    expect(grouped.nodes.find((node) => node.id === 'pair')?.data.block?.ports).toHaveLength(2)
    for (const drawing of [{ nodes: devices, edges: wires }, grouped]) {
      const file = serializeCircuit(drawing.nodes, drawing.edges)
      const saved = deserializeCircuit(JSON.stringify(file))
      if (!saved.ok) throw new Error(saved.reason)
      const flow = circuitFileToFlow(saved.file)
      if (!flow.ok) throw new Error(flow.reason)
      const { nodes, edges } = flow
      const dc = solveCanvasDispatch(nodes, edges)
      expect(dc.solution.status).toBe('solved')
      const prefix = drawing === grouped ? 'pair.' : ''
      expect(dc.world.instances.get(`${prefix}A/1.R`)?.connects).toHaveLength(2)
      expect(dc.terminalVolts.get(`${prefix}A/1.R/terminal_a`)).toBeCloseTo(4.49, 2)
      if (!prefix) {
        const hi = inspectNet(nodes, edges, 'A/1 out')?.drivers.find((d) => d.nodeId === 'A/1')
          ?.runtime.id
        const lo = inspectNet(nodes, edges, 'A 1/out')?.drivers.find((d) => d.nodeId === 'A')
          ?.runtime.id
        if (!hi || !lo) throw new Error('Missing divider endpoints')
        expect(hi).not.toBe(lo)
        expect(dc.terminalVolts.get(hi)).toBeGreaterThan(8.9)
        expect(dc.terminalVolts.get(lo)).toBeLessThan(0.01)
        const rows = networkOverview(nodes, edges, dc.terminalVolts)
        expect(rows.find((row) => row.endpoints.includes('A 1/out'))?.voltageMax).toBeLessThan(0.01)
      }
    }
  })

  test('the overview, inspector and path selector see the same bus with only its two actual wires', () => {
    const inspected = inspectNet(outputs, links, 'R1 out')
    expect(inspected?.status).toBe('contended')
    expect(inspected?.drivers).toHaveLength(2)
    const rows = networkOverview(outputs, links, new Map())
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      id: inspected?.root,
      wireIds: ['a', 'b'],
      topology: 'attention',
    })
    expect(networkWirePath(links, 'R1 out', 'R2 out', outputs)).toEqual(['a', 'b'])
    expect(networkIslands(outputs, links)).toEqual([['L1', 'L2', 'R1', 'R2']])
  })

  test('ground symbols tie outputs but blank labels and lookalike names stay separate', () => {
    const ground = (id: string) => ({ id, data: { definition: 'ground' } })
    const parts = outputs.slice(0, 2)
    expect(detectOutputContention([...parts, ground('L1'), ground('L2')], links)[0]?.code).toBe(
      'output-contention',
    )
    for (const pair of [
      [label('L1', ' ', 1), label('L2', '', 2)],
      [label('L1', 'Bus', 1), label('L2', 'BUS', 2)],
      [ground('L1'), label('L2', 'GND', 2)],
    ]) {
      expect(detectOutputContention([...parts, ...pair], links)).toEqual([])
    }
  })

  test('grouping a label and its driver cannot hide a conflict or invent a second driver', () => {
    const grouped = groupSelection(outputs, links, new Set(['R1', 'L1']), 'pair', 'Pair')
    if ('reason' in grouped) throw new Error(grouped.reason)
    const findings = detectOutputContention(grouped.nodes, grouped.edges)
    expect(findings[0]?.code).toBe('output-contention')
    expect(inspectNet(grouped.nodes, grouped.edges, 'R2 out')?.status).toBe('contended')
    const rows = networkOverview(grouped.nodes, grouped.edges, new Map(), findings)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      wireIds: ['b'],
      topology: 'attention',
      drivers: ['R2 out', 'pair.R1 out'],
    })
    expect(networkWirePath(grouped.edges, 'pair.R1 out', 'R2 out', grouped.nodes)).toEqual(['b'])
    expect(networkIslands(grouped.nodes, grouped.edges)).toEqual([['L2', 'R2', 'pair']])
    const link = wire('bus', 'R1', 'out', 'R2', 'in')
    const one = groupSelection(outputs, [link], new Set(['R1', 'L1']), 'pair', 'Pair')
    if ('reason' in one) throw new Error(one.reason)
    expect(detectOutputContention(one.nodes, one.edges)).toEqual([])
    expect(networkOverview(one.nodes, one.edges, new Map())[0]?.drivers).toHaveLength(1)
  })

  test('Verilog preserves the connection through a named rail between two gates', () => {
    const gates: BlockData = {
      name: 'Pair',
      origin: { x: 0, y: 0 },
      nodes: [
        ...['A', 'B'].map((id) => ({ id, definition: 'block', x: 0, y: 0, block: INVERTER_BLOCK })),
        ...symbols.map(({ id, data, position }) => ({ id, ...data, ...position })),
      ],
      ports: [
        {
          id: 'in',
          label: 'In',
          side: 'left',
          drive: 'input',
          inner: { nodeId: 'A', handleId: 'in' },
        },
        {
          id: 'out',
          label: 'Out',
          side: 'right',
          drive: 'push_pull',
          inner: { nodeId: 'B', handleId: 'out' },
        },
      ],
      edges: [
        wire('w1', 'A', 'out', 'L1', 'reference_terminal'),
        wire('w2', 'L2', 'reference_terminal', 'B', 'in'),
      ],
    }
    const result = exportVerilog(gates)
    expect(result.warnings).toEqual([])
    expect(result.verilog).toMatch(/not g0\((w\d+), in\);\s+not g1\(out, \1\);/)
  })

  test.each([
    false,
    true,
  ])('reopened boards refuse push-pull contention with labels = %s', (named) => {
    const devices = ['power_source', 'ground'].map((definition, i) => ({
      id: i ? 'G' : 'V1',
      position: { x: 0, y: i * 200 },
      data: { definition, label: definition, parameters: defaultParameters(definition) },
    }))
    const circuit = serializeCircuit(
      [...devices, ...outputs],
      [
        wire('drive', 'V1', 'terminal_positive', 'R1', 'in'),
        wire('return', 'V1', 'terminal_negative', 'G', 'reference_terminal'),
        wire('toG', 'R2', 'in', 'G', 'reference_terminal'),
        ...(named ? links : [wire('ab', 'R1', 'out', 'R2', 'out')]),
      ],
    )
    const reopened = deserializeCircuit(JSON.stringify(circuit))
    if (!reopened.ok) throw new Error(reopened.reason)
    const flow = circuitFileToFlow(reopened.file)
    if (!flow.ok) throw new Error(flow.reason)
    expect(() => simulationTestWorld(flow.nodes, flow.edges)).toThrow('push-pull')
    const point = solveCanvasDispatch(flow.nodes, flow.edges)
    expect(point.solution.status).toBe('solved')
    const input = systemBoardFab(reopened.file, { ...point, cablePads: new Map() })
    const result = buildManufacturingZip({
      ...input,
      when: new Date(),
      netlistText: '* test\n.end\n',
    })
    expect(result.bytes.length).toBe(0)
    expect(result.validation.problems.join(' ')).toContain('push-pull')
  })
})
