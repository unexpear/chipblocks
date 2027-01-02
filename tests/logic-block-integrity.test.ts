import { expect, test } from 'vitest'
import { removeBlockPort } from '../src/renderer/block-contracts.ts'
import { overrideBlockParameter } from '../src/renderer/block-parameters.ts'
import { createBlockTestCase, runBlockTest } from '../src/renderer/block-tests.ts'
import { type BlockData, type BlockTestCase, groupSelection } from '../src/renderer/blocks.ts'
import { AND_BLOCK, NAND2_BLOCK } from '../src/renderer/builtin-blocks.ts'
import { deserializeCircuit, serializeCircuit } from '../src/renderer/circuit-file.ts'
import { circuitFileToFlow } from '../src/renderer/circuit-flow.ts'
import {
  blockIsLogicCompatible,
  characterizeBlock,
  logicGateName,
} from '../src/renderer/logic-sim.ts'
import { defaultParameters } from '../src/renderer/part-defaults.ts'
import { classifyCanvas } from '../src/renderer/pipeline/partition.ts'
import { solveCanvasDispatch } from '../src/renderer/pipeline/solve-canvas.ts'
import { runTrace } from '../src/renderer/run-trace.ts'
import { importBlockTest } from '../src/renderer/simulation-test-import.ts'
import { runDigitalTestCopy } from '../src/renderer/simulation-test-runner.ts'
import { exportVerilog } from '../src/renderer/verilog.ts'

const wrapped = (): BlockData => ({
  name: 'Wrapper',
  origin: { x: 0, y: 0 },
  nodes: [{ id: 'g1', definition: 'block', block: structuredClone(NAND2_BLOCK), x: 0, y: 0 }],
  edges: [],
  ports: NAND2_BLOCK.ports.map((p) => ({ ...p, inner: { nodeId: 'g1', handleId: p.id } })),
})

const vector: BlockTestCase = {
  id: 'both',
  name: 'Both high',
  cycles: 2,
  inputs: { a: 1, b: 1 },
  expected: { out: [0, 0] },
}
function checkBoth(block: BlockData, saved: BlockTestCase, pass: boolean) {
  const imported = importBlockTest(wrapped(), 'dut', saved)
  if (!imported.ok) throw new Error(imported.reason)
  const node = {
    id: 'dut',
    position: { x: 0, y: 0 },
    data: { definition: 'block', block: { ...block, tests: [saved] } },
  }
  const loaded = deserializeCircuit(JSON.stringify(serializeCircuit([node], [])))
  if (!loaded.ok) throw new Error(loaded.reason)
  const restored = loaded.file.nodes[0]?.block
  const original = restored?.tests?.[0]
  if (!restored || !original) throw new Error('Missing saved test')
  expect(runBlockTest(block, saved).passed).toBe(pass)
  expect(runBlockTest(restored, original).passed).toBe(pass)
  const result = runDigitalTestCopy(
    restored,
    'dut',
    original.cycles,
    new Map(Object.entries(original.inputs)),
    imported.test.assertions,
  )
  expect(result.passed).toBe(pass)
  return result
}

test('a missing gate pin cannot certify a low NAND output with A low', () => {
  const gate = structuredClone(NAND2_BLOCK)
  gate.ports = removeBlockPort(gate.ports, 'b')
  expect(createBlockTestCase(gate, 'x', 'Capture', 2, new Map([['a', 0]]))).toBeNull()
  checkBoth(gate, { ...vector, inputs: { a: 0 } }, false)
})

test('an open gate input propagates unknown except when the driven inputs force the result', () => {
  const gate = wrapped()
  gate.ports = removeBlockPort(gate.ports, 'b')
  const high = new Map([['a', 1]])
  expect(runTrace(gate, 2, new Map([['a', 0]]))?.cycles[0]?.values.get('out')).toBe(1)
  expect(runTrace(gate, 2, high)?.cycles[0]?.values.get('out')).toBeUndefined()
  expect(createBlockTestCase(gate, 'x', 'Capture', 2, high)).toBeNull()
  expect(characterizeBlock(gate)).toBeNull()
  checkBoth(gate, { ...vector, inputs: { a: 1 } }, false)
})

test('digital tests stop after inserting a real resistor in an input path', () => {
  const gate = wrapped()
  checkBoth(gate, vector, true)
  expect(blockIsLogicCompatible(gate)).toBe(true)
  gate.nodes.push({
    id: 'r',
    definition: 'resistor',
    x: 100,
    y: 0,
    parameters: defaultParameters('resistor'),
  })
  gate.edges.push({
    id: 'wire',
    source: 'g1',
    sourceHandle: 'b',
    target: 'r',
    targetHandle: 'terminal_a',
  })
  const pin = gate.ports.find((p) => p.id === 'b')
  if (!pin) throw new Error('missing input')
  pin.inner = { nodeId: 'r', handleId: 'terminal_b' }
  expect(blockIsLogicCompatible(gate)).toBe(false)
  expect(checkBoth(gate, vector, false).findings[0]?.code).toBe('unsupported-digital-block')
  expect(importBlockTest(gate, 'dut', vector).ok).toBe(false)
})

test('gate type follows the real circuit through renames, nested edits and reload', () => {
  const gate = wrapped()
  gate.name = 'AND'
  checkBoth(gate, vector, true)
  checkBoth(gate, { ...vector, expected: { out: [1, 1] } }, false)
  const renamed = { ...NAND2_BLOCK, name: 'AND' }
  expect(logicGateName(renamed)).toBe('NAND')
  expect(exportVerilog(renamed).verilog).toContain('nand g0')
  const modified = structuredClone(AND_BLOCK)
  modified.nodes[0]?.block?.edges.pop()
  expect(blockIsLogicCompatible(modified)).toBe(false)
})

const wire = (
  id: string,
  source: string,
  sourceHandle: string,
  target: string,
  targetHandle: string,
) => ({ id, source, sourceHandle, target, targetHandle })
const part = (definition: string, x: number) => ({
  id: definition,
  position: { x, y: 0 },
  data: { definition, parameters: defaultParameters(definition) },
})
const ground = part('ground', 0)

test('mixed simulation honors a declared output direction on a custom port without a drive setting', () => {
  const block = wrapped()
  const pin = block.ports.find((p) => p.id === 'out')
  if (!pin) throw new Error('missing output')
  pin.id = 'port_2'
  pin.direction = 'output'
  const nodes = [
    ground,
    { id: 'gate', position: { x: 100, y: 0 }, data: { definition: 'block', block } },
    part('resistor', 200),
  ]
  const edges = [
    wire('a', 'ground', 'reference_terminal', 'gate', 'a'),
    wire('b', 'ground', 'reference_terminal', 'gate', 'b'),
    wire('out', 'gate', 'port_2', 'resistor', 'terminal_a'),
    wire('return', 'resistor', 'terminal_b', 'ground', 'reference_terminal'),
  ]
  const result = solveCanvasDispatch(nodes, edges)
  expect(result.solution.status).toBe('solved')
  expect(result.terminalVolts.get('gate/port_2')).toBe(5)
  expect(result.terminalVolts.get('resistor/terminal_a')).toBeGreaterThan(4.9)
  expect(result.solution.branches.get('resistor')).toBeGreaterThan(0.01)
})

test('grouping and reloading preserve a nested transistor override and its analog readings', () => {
  const changed = overrideBlockParameter(NAND2_BLOCK, ['n_a'], 'threshold_voltage', 18, 'volt')
  if (!changed.ok) throw new Error(changed.reason)
  const gate = {
    id: 'gate',
    position: { x: 100, y: 0 },
    data: { definition: 'block', block: changed.block, fidelity: 'transistor' as const },
  }
  const nodes = [ground, gate, part('power_source', 200)]
  const edges = [
    ...['a', 'b', 'v_dd'].map((pin) => wire(pin, 'power_source', 'terminal_positive', 'gate', pin)),
    wire('g', 'gate', 'gnd', 'ground', 'reference_terminal'),
    wire('return', 'power_source', 'terminal_negative', 'ground', 'reference_terminal'),
  ]
  const grouped = groupSelection(nodes, edges, new Set(['power_source', 'gate']), 'cell', 'Cell')
  if ('reason' in grouped) throw new Error(grouped.reason)
  const opened = deserializeCircuit(JSON.stringify(serializeCircuit(grouped.nodes, grouped.edges)))
  if (!opened.ok) throw new Error(opened.reason)
  const restored = circuitFileToFlow(opened.file)
  if (!restored.ok) throw new Error(restored.reason)
  const baseline = solveCanvasDispatch(nodes, edges)
  expect(baseline.readings.size).toBeGreaterThan(0)
  for (const design of [grouped, restored]) {
    expect(classifyCanvas(design.nodes)).toBe('analog')
    const result = solveCanvasDispatch(design.nodes, design.edges)
    expect(result.solution.status).toBe('solved')
    expect(result.readings.size).toBe(baseline.readings.size)
  }
})
