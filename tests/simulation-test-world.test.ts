import { expect, test } from 'vitest'
import { readScalarParam } from '../src/instance-params.ts'
import { sensorIlluminance } from '../src/light.ts'
import { type CanvasEdgeLike, type CanvasNodeLike, groupSelection } from '../src/renderer/blocks.ts'
import { deserializeCircuit, serializeCircuit } from '../src/renderer/circuit-file.ts'
import { circuitFileToFlow } from '../src/renderer/circuit-flow.ts'
import type { Point } from '../src/renderer/net-edge.tsx'
import { defaultParameters } from '../src/renderer/part-defaults.ts'
import { canvasWorld } from '../src/renderer/pipeline/canvas-world.ts'
import { solveCanvasDispatch } from '../src/renderer/pipeline/solve-canvas.ts'
import { runElectricalTestCopy } from '../src/renderer/simulation-test-runner.ts'
import {
  simulationTestInputKey,
  simulationTestWorld,
} from '../src/renderer/simulation-test-world.ts'
import type { DeviceNodeData } from '../src/renderer/symbols.tsx'
import { registerUserPart, setUserParts } from '../src/renderer/user-parts.ts'

function fixture() {
  const nodes: CanvasNodeLike[] = ['power_source', 'photoresistor', 'ground', 'light_source'].map(
    (definition, index) => ({
      id: definition,
      position: { x: index * 100, y: 0 },
      data: { definition, parameters: defaultParameters(definition) },
    }),
  )
  const connections = [
    ['power_source', 'terminal_positive', 'photoresistor', 'terminal_a'],
    ['photoresistor', 'terminal_b', 'ground', 'reference_terminal'],
    ['power_source', 'terminal_negative', 'ground', 'reference_terminal'],
  ]
  const edges: CanvasEdgeLike[] = connections.map((connection, index) => ({
    id: `edge${index}`,
    source: connection[0] ?? '',
    sourceHandle: connection[1] ?? '',
    target: connection[2] ?? '',
    targetHandle: connection[3] ?? '',
  }))
  const routes = new Map<string, Point[]>([
    [
      'edge0',
      [
        { x: 0, y: 0 },
        { x: 0, y: 500 },
        { x: 100, y: 500 },
        { x: 100, y: 0 },
      ],
    ],
  ])
  return { nodes, edges, routes }
}

test('report freshness ignores selection and display measurements but tracks physical edits', () => {
  const { nodes, edges, routes } = fixture()
  const original = simulationTestInputKey(nodes, edges, routes)
  const selected = nodes.map((node) => ({ ...node, selected: true }))
  const rendered = edges.map((edge) => ({ ...edge, selected: true, data: { amps: 0.5 } }))
  expect(simulationTestInputKey(selected, rendered, routes)).toBe(original)
  const moved = selected.map((node) => ({
    ...node,
    position: { ...node.position, x: node.position.x + 1 },
  }))
  expect(simulationTestInputKey(moved, rendered, routes)).not.toBe(original)
  expect(simulationTestInputKey(selected, rendered)).not.toBe(original)
  const changed = structuredClone(nodes)
  const sensor = changed.find((node) => node.id === 'photoresistor')
  if (!sensor) throw new Error('Missing sensor')
  sensor.data.parameters = {}
  expect(simulationTestInputKey(changed, edges, routes)).not.toBe(original)
})

test('test preparation uses the live pipeline light and routed-wire inputs', () => {
  const { nodes, edges, routes } = fixture()
  const prepared = simulationTestWorld(nodes, edges, routes)
  const actual = solveCanvasDispatch(nodes, edges, 25, routes)
  expect(actual.solution.status).toBe('solved')
  expect(prepared.instances).toEqual(actual.world.instances)
  expect(prepared.nets).toEqual(actual.world.nets)
  const sensor = prepared.instances.get('photoresistor')
  expect(sensor).toBeDefined()
  if (!sensor) return
  expect(sensorIlluminance(sensor)).toBeCloseTo(350, 6)
  const straight = simulationTestWorld(nodes, edges)
  const routedWire = prepared.instances.get('wire_edge0')
  const straightWire = straight.instances.get('wire_edge0')
  expect(routedWire).toBeDefined()
  expect(straightWire).toBeDefined()
  if (!routedWire || !straightWire) return
  expect(readScalarParam(routedWire, 'resistance')).toBeCloseTo(
    (0.9144 / 0.1) * (readScalarParam(straightWire, 'resistance') ?? Number.NaN),
    8,
  )
})

test('preparation and preview preserve nested live canvas data and route geometry', () => {
  const { nodes, edges, routes } = fixture()
  const before = structuredClone({ nodes, edges, routes })
  const world = simulationTestWorld(nodes, edges, routes)
  const preview = runElectricalTestCopy(world, { kind: 'dc', projectAmbientC: 25 }, [])
  expect(preview.signals.size).toBeGreaterThan(0)
  expect({ nodes, edges, routes }).toEqual(before)
  const sensor = world.instances.get('photoresistor')
  if (!sensor) throw new Error('Missing sensor')
  sensor.parameters = { ambient_illuminance: { value: { kind: 'scalar', amount: 0, unit: 'lux' } } }
  world.nets.clear()
  expect({ nodes, edges, routes }).toEqual(before)
})

test.each([
  ['photoresistor', 'not_a_terminal', 'unknown terminal photoresistor/not_a_terminal'],
  ['deleted', 'terminal_a', 'missing part deleted'],
  ['ground', null, 'unknown terminal ground/(missing)'],
] as const)('a file with a damaged %s wire opens for repair but cannot pass a saved check', (source, sourceHandle, problem) => {
  const { nodes, edges } = fixture()
  const file = serializeCircuit(
    nodes.map((node) => ({ ...node, data: node.data as DeviceNodeData })),
    edges,
  )
  file.wires.push({
    id: 'broken',
    source,
    sourceHandle,
    target: 'power_source',
    targetHandle: 'terminal_positive',
  })
  const loaded = deserializeCircuit(JSON.stringify(file))
  if (!loaded.ok) throw new Error('Damaged circuit must open for repair')
  const flow = circuitFileToFlow(loaded.file)
  if (!flow.ok) throw new Error(flow.reason)
  expect(() => simulationTestWorld(flow.nodes, flow.edges)).toThrow(`Wire broken: ${problem}`)
  expect(solveCanvasDispatch(flow.nodes, flow.edges).solution.status).toBe('invalid-circuit')
})

test('junctions and net labels remain valid through test preparation', () => {
  const { nodes, edges } = fixture()
  const position = { x: 0, y: 0 }
  nodes.push(
    { id: 'J', position, data: { definition: 'junction' } },
    {
      id: 'L',
      position,
      data: { definition: 'net_label', parameters: defaultParameters('net_label') },
    },
  )
  edges.push(
    {
      id: 'a',
      source: 'ground',
      sourceHandle: 'reference_terminal',
      target: 'J',
      targetHandle: 'tie',
    },
    { id: 'b', source: 'J', sourceHandle: 'tie', target: 'L', targetHandle: 'reference_terminal' },
  )
  const world = simulationTestWorld(nodes, edges)
  expect(world.tiePoints?.get('J')?.terminal).toBe('tie')
  expect(world.tiePoints?.get('L')?.terminal).toBe('reference_terminal')
})

test('a drawn wire dropped by a custom part pin mapping blocks saved checks', () => {
  expect(
    registerUserPart({
      id: 'three_pins',
      name: 'Three pins',
      designatorPrefix: 'R',
      pins: [
        { id: 'input', name: 'In', side: 'left', electrical: 'passive' },
        { id: 'output', name: 'Out', side: 'right', electrical: 'passive' },
        { id: 'extra', name: 'Extra', side: 'right', electrical: 'passive' },
      ],
      behavesAs: {
        definition: 'resistor',
        terminals: { terminal_a: 'input', terminal_b: 'output' },
      },
    }),
  ).toBe(true)
  try {
    const { nodes, edges } = fixture()
    nodes.push({ id: 'R', position: { x: 0, y: 0 }, data: { definition: 'three_pins' } })
    edges.push({
      id: 'extra',
      source: 'R',
      sourceHandle: 'extra',
      target: 'ground',
      targetHandle: 'reference_terminal',
    })
    expect(() => simulationTestWorld(nodes, edges)).toThrow('Wire extra has no modeled connection')
  } finally {
    setUserParts([])
  }
})

function groupSensor(manual = false) {
  const { nodes, edges } = fixture()
  const [internal, external] = edges
  if (!internal || !external) throw new Error('Missing sensor wires')
  internal.data = { waypoints: [{ id: 'inside', x: 50, y: 100 }] }
  if (manual) external.data = { waypoints: [{ id: 'outside', x: 150, y: 100 }] }
  const group = groupSelection(
    nodes,
    edges,
    new Set(['power_source', 'photoresistor']),
    'cell',
    'Cell',
  )
  if ('reason' in group) throw new Error(group.reason)
  return group
}

test('lighting uses expanded positions for sensors and lamps, even across nested blocks', () => {
  const group = groupSensor()
  const nested = groupSelection(
    group.nodes,
    group.edges,
    new Set(['cell', 'light_source']),
    'outer',
    'Pair',
  )
  if ('reason' in nested) throw new Error(nested.reason)
  for (const [circuit, id, shift, lux] of [
    [group, 'cell.photoresistor', 0, 350],
    [group, 'cell.photoresistor', -200, 162.5],
    [nested, 'outer.cell.photoresistor', 420, 350],
  ] as const) {
    const block = circuit.nodes.find((n) => n.data.block)
    if (!block) throw new Error('Missing sensor block')
    block.position.x = shift
    const live = solveCanvasDispatch(circuit.nodes, circuit.edges, 25)
    const tests = simulationTestWorld(circuit.nodes, circuit.edges)
    expect(live.solution.status).toBe('solved')
    for (const world of [live.world, tests]) {
      const sensor = world.instances.get(id)
      if (!sensor) throw new Error('Missing photoresistor')
      expect(sensorIlluminance(sensor)).toBeCloseTo(lux, 6)
    }
  }
})

test.each([
  false,
  true,
])('moving a block moves internal bends but stretches external leads (manual %s)', (manual) => {
  const { nodes, edges } = groupSensor(manual)
  const block = nodes.find((n) => n.id === 'cell')
  if (!block) throw new Error('Missing sensor block')
  const original = canvasWorld(nodes, edges).drawn
  block.position.x = -200
  const moved = canvasWorld(nodes, edges).drawn
  expect(moved.get('cell.edge0')?.lengthM).toBeCloseTo((2 * Math.hypot(50, 100)) / 1000)
  expect(moved.get('cell.edge0')).toEqual(original.get('cell.edge0'))
  const expected = manual ? (Math.hypot(250, 100) + Math.hypot(50, 100)) / 1000 : 0.3
  expect(moved.get('edge1')?.lengthM).toBeCloseTo(expected, 8)
  const wire = simulationTestWorld(nodes, edges).instances.get('wire_edge1')
  if (!wire) throw new Error('Missing outer wire')
  expect(readScalarParam(wire, 'resistance')).toEqual(moved.get('edge1')?.ohms)
})
