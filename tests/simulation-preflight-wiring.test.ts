import type { Edge, Node } from '@xyflow/react'
import { expect, test } from 'vitest'
import { defaultParameters } from '../src/renderer/part-defaults.ts'
import { runElectricalTestCopy } from '../src/renderer/simulation-test-runner.ts'
import { simulationTestWorld } from '../src/renderer/simulation-test-world.ts'
import type { SimulationAssertion } from '../src/simulation-assertions.ts'
import { simulationPreflight } from '../src/simulation-preflight.ts'

const groundCheck: SimulationAssertion = {
  id: 'reference',
  label: 'Reference voltage',
  signal: 'voltage:ground',
  measurement: { kind: 'point', at: 0 },
  expected: { kind: 'near', value: 0, absolute: 0.01, relative: 0 },
  unit: 'volt',
  provenance: { kind: 'analytic', description: 'Ground defines the voltage reference' },
  probe: { kind: 'terminal-voltage', blockId: 'G', terminalId: 'reference_terminal' },
}
const dc = { kind: 'dc', projectAmbientC: 25 } as const
const node = (id: string, definition: string, x: number, y = 0): Node => ({
  id,
  position: { x, y },
  data: { definition, parameters: defaultParameters(definition) },
})

function circuit(path: 'wire' | 'ground' | 'junction' | 'labels', load: boolean) {
  const nodes = [node('V', 'power_source', 0), node('G', 'ground', 0, 180)]
  const edges: Edge[] = []
  const connect = (source: string, sourceHandle: string, target: string, targetHandle: string) =>
    edges.push({ id: `e${edges.length}`, source, sourceHandle, target, targetHandle })
  connect('V', 'terminal_negative', 'G', 'reference_terminal')
  if (load) {
    nodes.push(node('R', 'resistor', 300))
    connect('R', 'terminal_b', 'V', 'terminal_negative')
  }
  const end = load ? 'R' : 'V'
  const pin = load ? 'terminal_a' : 'terminal_negative'
  if (path === 'wire') connect('V', 'terminal_positive', end, pin)
  if (path === 'ground') connect('V', 'terminal_positive', 'G', 'reference_terminal')
  if (path === 'junction') {
    nodes.push(node('J', 'junction', 150))
    connect('V', 'terminal_positive', 'J', 'tie')
    connect('J', 'tie', end, pin)
  }
  if (path === 'labels') {
    nodes.push(node('L1', 'net_label', 100), node('L2', 'net_label', 200))
    connect('V', 'terminal_positive', 'L1', 'reference_terminal')
    connect('L2', 'reference_terminal', end, pin)
  }
  return simulationTestWorld(nodes, edges)
}

test.each([
  'wire',
  'ground',
  'junction',
  'labels',
] as const)('a valid ground assertion cannot hide a voltage source short through %s', (path) => {
  const result = runElectricalTestCopy(circuit(path, false), dc, [groundCheck])
  expect(result.passed).toBe(false)
  expect(result.signals.size).toBe(0)
  expect(result.findings).toMatchObject([
    {
      code: 'source-shorted',
      severity: 'error',
      targets: [{ blockId: 'V' }, { netId: expect.any(String) }],
    },
  ])
})

test.each([
  'wire',
  'junction',
  'labels',
] as const)('the same loop through %s contains a load and passes preflight', (path) => {
  const world = circuit(path, true)
  const result = runElectricalTestCopy(world, dc, [groundCheck])
  expect(result.findings).toEqual([])
  expect(result.passed).toBe(true)
  const tie = world.tiePoints?.values().next().value
  if (path === 'wire') return
  expect(tie).toBeDefined()
  const transient = runElectricalTestCopy(
    world,
    { kind: 'transient', projectAmbientC: 25, duration: 2e-5, timeStep: 1e-5 },
    [
      {
        ...groundCheck,
        measurement: { kind: 'point', at: 1e-5 },
      },
    ],
  )
  expect(transient.findings).toEqual([])
  const samples = transient.signals.get(`kcl:${tie?.net}`)?.samples
  expect(samples?.length).toBeGreaterThan(0)
  for (const sample of samples ?? []) expect(sample.value).toBeCloseTo(0, 8)
})

test('only the recorded tie point on its original net can omit a solver instance', () => {
  const world = circuit('junction', true)
  const ground = [...world.nets.values()].find((net) => net.type === 'ground')
  if (!ground) throw new Error('Missing test ground')
  ground.members.push(
    { instance: 'J', terminal: 'tie' },
    { instance: 'unknown', terminal: 'reference_terminal' },
  )
  const junction = world.nets.get(world.tiePoints?.get('J')?.net ?? '')
  junction?.members.push({ instance: 'J', terminal: 'invalid' })
  expect(simulationPreflight(world).map((f) => f.code)).toEqual([
    'orphan-member',
    'orphan-member',
    'orphan-member',
  ])
})
