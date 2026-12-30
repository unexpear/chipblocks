import { expect, test } from 'vitest'
import {
  electricalPortProblem,
  runBlockElectricalTest,
} from '../src/renderer/block-electrical-test.ts'
import { readElectricalTests } from '../src/renderer/block-persistence.ts'
import { blockStructureError } from '../src/renderer/block-validation.ts'
import type { BlockElectricalTest } from '../src/renderer/blocks.ts'
import { type BlockData, cloneBlockData } from '../src/renderer/blocks.ts'
import { bodeOutputs } from '../src/renderer/bode-panel.tsx'
import { RC_LOWPASS_BLOCK, VDIVIDER_BLOCK } from '../src/renderer/builtin-blocks.ts'
import { serializeCircuit } from '../src/renderer/circuit-file.ts'
import { terminalNets } from '../src/renderer/meter.tsx'
import { userPartAliases } from '../src/renderer/pipeline/canvas-world.ts'
import { deserializeUserLibrary, serializeUserLibrary } from '../src/renderer/user-library.ts'
import { userPartFromBlock } from '../src/renderer/user-part-draft.ts'
import { deserializeUserTemplates, serializeUserTemplates } from '../src/renderer/user-templates.ts'

// The capacitor declares tan δ = 0.2. Its series impedance is (tan δ − j) / ωC.
const scaled = (2 * Math.PI * 1000 * 1e-7 * 1600) / (1 + 0.2 ** 2)
const gain = 1 / Math.hypot(1 + 1600 / 1e6 + 0.2 * scaled, scaled)
const check: BlockElectricalTest = {
  version: 1,
  id: 'gain',
  name: 'RC corner',
  input: 'in',
  output: 'out',
  ground: 'gnd',
  loadOhms: 1e6,
  driveV: 0,
  ambientC: 25,
  expected: gain,
  tolerance: 0.00001,
  run: { kind: 'ac', frequencyHz: 1000 },
  reference: 'Loaded RC divider with capacitor loss tangent 0.2',
}

test('measures gain with a known load and the saved DC bias', () => {
  const result = runBlockElectricalTest(RC_LOWPASS_BLOCK, check)
  expect(
    result.passed,
    JSON.stringify([result.findings, result.reports.map((r) => [r.status, r.actual])]),
  ).toBe(true)
  expect(result.reports[0]?.actual).toBeCloseTo(gain, 5)
})

test('checks a divider under a resistive load', () => {
  const definition: BlockElectricalTest = {
    ...check,
    driveV: 3,
    loadOhms: 10000,
    expected: 1,
    tolerance: 0.001,
    reference: 'equal parallel load gives one third',
    run: { kind: 'dc' },
  }
  const result = runBlockElectricalTest(VDIVIDER_BLOCK, definition)
  expect(
    result.passed,
    JSON.stringify([result.findings, result.reports.map((r) => [r.status, r.actual])]),
  ).toBe(true)
  expect(runBlockElectricalTest(VDIVIDER_BLOCK, { ...definition, expected: 1.5 }).passed).toBe(
    false,
  )
})

test('checks the time response at an exact sample', () => {
  const definition: BlockElectricalTest = {
    ...check,
    driveV: 3,
    loadOhms: 10000,
    expected: 1,
    tolerance: 0.001,
    reference: 'equal parallel load gives one third',
    run: { kind: 'transient', stepS: 0.00001, sampleS: 0.0001 },
  }
  const result = runBlockElectricalTest(VDIVIDER_BLOCK, definition)
  expect(
    result.passed,
    JSON.stringify([result.findings, result.reports.map((r) => [r.status, r.actual])]),
  ).toBe(true)
})

test('copied port checks use the new inner identities and current component values', () => {
  const source = { ...RC_LOWPASS_BLOCK, electricalTests: [check] }
  const copy = cloneBlockData(source, 'copy')
  const test = copy.electricalTests?.[0]
  if (!test) throw new Error('Missing copied check')
  expect(test).not.toBe(check)
  expect(runBlockElectricalTest(copy, test).passed).toBe(true)
  const resistor = copy.nodes.find((node) => node.definition === 'resistor')
  if (!resistor?.parameters) throw new Error('Missing resistor')
  resistor.parameters.resistance = { value: { kind: 'scalar', amount: 3200, unit: 'ohm' } }
  const changed = runBlockElectricalTest(copy, test)
  expect(changed.passed).toBe(false)
  expect(changed.reports[0]?.actual).toBeCloseTo(0.419985, 5)
  expect(runBlockElectricalTest(source, check).passed).toBe(true)
})

test('refuses missing and incompatible ports and unsupported transient models', () => {
  expect(() => runBlockElectricalTest(VDIVIDER_BLOCK, { ...check, input: 'old' })).toThrow(
    'missing',
  )
  const block = structuredClone(VDIVIDER_BLOCK)
  const first = block.ports[0]
  if (!first) throw new Error('Missing input pin')
  first.unit = 'ampere'
  expect(() => runBlockElectricalTest(block, check)).toThrow('voltage')
  const result = runBlockElectricalTest(RC_LOWPASS_BLOCK, {
    ...check,
    run: { kind: 'transient', stepS: 0.001, sampleS: 0.01 },
  })
  expect(result.passed).toBe(false)
  expect(result.findings.map((f) => f.code)).toContain('unsupported-transient-capacitor-loss')
})

test('respects declared fixture pin directions through nested aliases and library reload', () => {
  const child = structuredClone(RC_LOWPASS_BLOCK)
  const input = child.ports.find((p) => p.id === 'in')
  const output = child.ports.find((p) => p.id === 'out')
  if (!input || !output) throw new Error('Missing filter pins')
  const wrapper: BlockData = {
    name: 'Filter',
    origin: { x: 0, y: 0 },
    nodes: [{ id: 'child', x: 0, y: 0, definition: 'block', block: child }],
    edges: [],
    ports: child.ports.map((p) => ({ ...p, inner: { nodeId: 'child', handleId: p.id } })),
    electricalTests: [check],
  }
  input.direction = 'input'
  output.direction = 'output'
  expect(runBlockElectricalTest(wrapper, check).passed).toBe(true)
  output.direction = 'input'
  expect(electricalPortProblem(wrapper, check)).toContain('Choose an output')
  expect(() => runBlockElectricalTest(wrapper, check)).toThrow('Choose an output')
  input.direction = 'output'
  const draft = userPartFromBlock('Checked filter', 'U', wrapper)
  if (!draft.ok) throw new Error(draft.error)
  const loaded = deserializeUserLibrary(serializeUserLibrary([draft.part]))
  if (!loaded.ok) throw new Error(loaded.reason)
  const part = loaded.parts[0]?.internal
  const saved = part?.electricalTests?.[0]
  if (!part || !saved) throw new Error('Missing saved test')
  expect(electricalPortProblem(part, saved)).toContain('Choose an input')
  expect(() => runBlockElectricalTest(part, saved)).toThrow('Choose an input')
})

test.each([
  { version: 2 },
  { tolerance: -1 },
  { driveV: Infinity },
  { expected: NaN },
  { loadOhms: 0 },
  { ambientC: -274 },
  { reference: ' ' },
  { input: 'gnd' },
  { run: { kind: 'ac', frequencyHz: 0 } },
  { run: { kind: 'transient', stepS: 0.001, sampleS: 0.0015 } },
  { run: { kind: 'other' } },
])('refuses invalid fixture data %j', (change) => {
  expect(readElectricalTests([{ ...check, ...change }])).toBeNull()
  expect(
    blockStructureError(
      { ...VDIVIDER_BLOCK, electricalTests: [{ ...check, ...change }] },
      'host/child',
    ),
  ).toContain('host/child')
})

test('keeps definitions without cached results, duplicate IDs or excessive list sizes', () => {
  expect(readElectricalTests([{ ...check, passed: true, reports: [{}] }])).toEqual([check])
  expect(readElectricalTests([check, check])).toBeNull()
  expect(
    readElectricalTests(
      Array.from({ length: 257 }, (_, index) => ({ ...check, id: String(index) })),
    ),
  ).toBeNull()
})

test('nested checks survive a standalone library, circuit and template with older readers protected', () => {
  const block = { ...RC_LOWPASS_BLOCK, electricalTests: [check] }
  const wrapper: BlockData = {
    name: 'wrapper',
    origin: { x: 0, y: 0 },
    nodes: [{ id: 'filter', definition: 'block', x: 0, y: 0, block }],
    edges: [],
    ports: block.ports.map((port) => ({ ...port, inner: { nodeId: 'filter', handleId: port.id } })),
    electricalTests: [check],
  }
  const draft = userPartFromBlock('Checked filter', 'U', wrapper)
  if (!draft.ok) throw new Error(draft.error)
  const library = serializeUserLibrary([draft.part])
  expect(JSON.parse(library).version).toBe(5)
  const loaded = deserializeUserLibrary(library)
  if (!loaded.ok) throw new Error(loaded.reason)
  const node = { id: 'filter1', position: { x: 0, y: 0 }, data: { definition: draft.part.id } }
  const circuit = serializeCircuit([node], [], undefined, undefined, undefined, loaded.parts)
  expect(circuit.version).toBe(2)
  const templates = serializeUserTemplates([
    { id: 't', name: 'Reusable filter', circuit, workspace: 'schematic', createdAt: 1 },
  ])
  expect(JSON.parse(templates).version).toBe(2)
  const reopened = deserializeUserTemplates(templates)
  if (!reopened.ok) throw new Error(reopened.reason)
  const part = reopened.templates[0]?.circuit.userParts?.[0]?.internal
  if (!part) throw new Error('Missing embedded custom part')
  expect(part.nodes[0]?.block?.electricalTests).toEqual([check])
  expect(part.electricalTests).toEqual([check])
  expect(runBlockElectricalTest(part, check).passed).toBe(true)
  expect(serializeCircuit([], []).version).toBe(1)
})

test('frequency measurements show an exposed output before internal nets and preserve its user name', () => {
  const block = structuredClone(RC_LOWPASS_BLOCK)
  const port = block.ports.find((p) => p.id === 'out')
  if (!port) throw new Error('Missing output')
  port.name = 'Filtered'
  const world = runBlockElectricalTest(block, check).inputSnapshot
  if (!world || !('nets' in world)) throw new Error('Missing solve')
  const nets = terminalNets(world)
  const nodes = [{ id: 'dut', position: { x: 0, y: 0 }, data: { definition: 'block', block } }]
  for (const alias of userPartAliases(nodes)) {
    const net = nets.get(alias.inner)
    if (net) nets.set(alias.outer, net)
  }
  expect(bodeOutputs(world, nodes, nets)[0]).toEqual({
    id: nets.get('dut.r1/terminal_b'),
    label: 'dut · Filtered',
  })
})
