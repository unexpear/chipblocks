import type { Node } from '@xyflow/react'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, test } from 'vitest'
import {
  BLOCK_MAX_DEPTH,
  BLOCK_TEST_MAX_COUNT,
  BLOCK_TEST_MAX_CYCLES,
  readSavedBlockTests,
  versionedBlockData,
} from '../src/renderer/block-persistence.ts'
import { createBlockTestCase, runBlockTest } from '../src/renderer/block-tests.ts'
import { blockStructureError } from '../src/renderer/block-validation.ts'
import type { BlockData } from '../src/renderer/blocks.ts'
import { NAND2_BLOCK } from '../src/renderer/builtin-blocks.ts'
import {
  CIRCUIT_FILE_FORMAT,
  CIRCUIT_FILE_VERSION,
  deserializeCircuit,
  serializeCircuit,
} from '../src/renderer/circuit-file.ts'
import { attachInternalCircuits } from '../src/renderer/pipeline/canvas-world.ts'
import { MAX_TRACE_CYCLES } from '../src/renderer/run-trace.ts'
import { SimulationTestBench } from '../src/renderer/simulation-test-bench.tsx'
import { importBlockTest } from '../src/renderer/simulation-test-import.ts'
import { runDigitalTestCopy } from '../src/renderer/simulation-test-runner.ts'
import { simulationTestInputKey } from '../src/renderer/simulation-test-world.ts'
import {
  deserializeUserLibrary,
  serializeUserLibrary,
  USER_LIBRARY_FORMAT,
  USER_LIBRARY_VERSION,
} from '../src/renderer/user-library.ts'
import { userPartFromBlock } from '../src/renderer/user-part-draft.ts'
import { validateUserPart } from '../src/renderer/user-part-validate.ts'
import { registerUserPart, setUserParts } from '../src/renderer/user-parts.ts'

const example = {
  id: 'high',
  name: 'Both high',
  cycles: 2,
  inputs: { a: 1, b: 1 },
  expected: { out: [0, 0] },
}
afterEach(() => setUserParts([]))

function wrap(child: BlockData): BlockData {
  return {
    name: 'Parent',
    origin: { x: 0, y: 0 },
    nodes: [{ id: 'stage', definition: 'block', x: 0, y: 0, block: child }],
    edges: [],
    ports: child.ports.map((port) => ({
      ...port,
      inner: { nodeId: 'stage', handleId: port.id },
    })),
  }
}

describe('versioned reusable block tests', () => {
  test('trace and persistence share the same cycle bound', () => {
    expect(MAX_TRACE_CYCLES).toBe(BLOCK_TEST_MAX_CYCLES)
  })

  test('the maximum number of saved vectors still fits the block format', () => {
    const tests = Array.from({ length: BLOCK_TEST_MAX_COUNT }, (_, i) => ({
      ...example,
      id: String(i),
    }))
    expect(readSavedBlockTests(tests)).toEqual(tests)
    expect(readSavedBlockTests([...tests, example])).toBeNull()
  })

  test('blank nested device ids, port ids and wire handles never reach runtime inspection', () => {
    for (const kind of ['part', 'pin', 'wire']) {
      const gate = structuredClone(NAND2_BLOCK)
      const part = gate.nodes[0]
      const pin = gate.ports[0]
      const wire = gate.edges[0]
      if (!part || !pin || !wire) throw new Error('Missing gate fixture')
      if (kind === 'part') part.id = ' '
      if (kind === 'pin') pin.id = ' '
      if (kind === 'wire') wire.targetHandle = ' '
      expect(blockStructureError(wrap(gate), 'gate')).toContain('gate/stage')
    }
  })

  test('accepts legacy blocks and rejects future versions at every nested level', () => {
    expect(blockStructureError(NAND2_BLOCK, 'gate')).toBeNull()
    expect(blockStructureError({ ...NAND2_BLOCK, version: 2 }, 'gate')).toContain(
      'unsupported format version',
    )
    const nested = {
      ...NAND2_BLOCK,
      nodes: [
        { id: 'child', definition: 'block', x: 0, y: 0, block: { ...NAND2_BLOCK, version: 2 } },
      ],
      ports: [],
      edges: [],
    }
    expect(blockStructureError(nested, 'gate')).toContain('gate/child')
    expect(() => versionedBlockData(nested as BlockData)).toThrow('Unsupported block format')
  })

  test.each([
    [{ version: 2 }, 'unsupported format version'],
    [{ tests: [null] }, 'saved tests'],
    [{ electricalTests: [{ version: 2 }] }, 'saved electrical tests'],
  ] as const)('refuses to discard embedded blocks with unreadable data %j during file reload', (change, message) => {
    const draft = userPartFromBlock('Portable chip', 'U', wrap(NAND2_BLOCK))
    if (!draft.ok) throw new Error(draft.error)
    const stage = draft.part.internal?.nodes[0]?.block
    if (!stage) throw new Error('Missing child block')
    Object.assign(stage, change)
    const userParts = [draft.part]
    const library = deserializeUserLibrary(
      JSON.stringify({ format: USER_LIBRARY_FORMAT, version: USER_LIBRARY_VERSION, userParts }),
    )
    const project = deserializeCircuit(
      JSON.stringify({
        format: CIRCUIT_FILE_FORMAT,
        version: CIRCUIT_FILE_VERSION,
        nodes: [],
        wires: [],
        userParts,
      }),
    )
    for (const result of [library, project]) {
      if (result.ok) throw new Error('A rewrite could silently discard the unreadable block')
      expect(result.reason).toContain(`${draft.part.id}/stage`)
      expect(result.reason).toContain(message)
    }
  })

  test.each([
    [
      'port name',
      { ports: NAND2_BLOCK.ports.map((port) => ({ ...port, name: 123 })) },
      'invalid name',
    ],
    [
      'wire waypoints',
      { edges: NAND2_BLOCK.edges.map((edge) => ({ ...edge, waypoints: 'bad' })) },
      'invalid waypoints',
    ],
    [
      'waypoint coordinates',
      { edges: NAND2_BLOCK.edges.map((edge) => ({ ...edge, waypoints: [{ id: 'w', x: 1 }] })) },
      'invalid waypoints',
    ],
    [
      'node metadata',
      { nodes: NAND2_BLOCK.nodes.map((node) => ({ ...node, fidelity: 'invalid' })) },
      'embedded circuit',
    ],
  ] as const)('a damaged %s cannot silently discard a nested part and its tests', (_, change, reason) => {
    const draft = userPartFromBlock(
      'Reusable gate',
      'U',
      wrap({ ...NAND2_BLOCK, tests: [example] }),
    )
    if (!draft.ok) throw new Error(draft.error)
    const stage = draft.part.internal?.nodes[0]?.block
    if (!stage) throw new Error('No nested gate')
    Object.assign(stage, change)
    const userParts = [draft.part]
    const library = deserializeUserLibrary(
      JSON.stringify({ format: USER_LIBRARY_FORMAT, version: USER_LIBRARY_VERSION, userParts }),
    )
    const project = deserializeCircuit(
      JSON.stringify({
        format: CIRCUIT_FILE_FORMAT,
        version: CIRCUIT_FILE_VERSION,
        userParts,
        nodes: [{ id: 'U1', definition: draft.part.id, x: 0, y: 0 }],
        wires: [],
      }),
    )
    for (const result of [library, project]) {
      if (result.ok) throw new Error('Accepted an unreadable embedded circuit')
      expect(result.reason).toContain(draft.part.id)
      expect(result.reason).toContain(reason)
    }
  })

  test('wrong pin ids cannot drop a structurally valid block from the library', () => {
    const draft = userPartFromBlock('Reusable gate', 'U', NAND2_BLOCK)
    if (!draft.ok) throw new Error(draft.error)
    const text = serializeUserLibrary([{ ...draft.part, pins: draft.part.pins.slice(1) }])
    expect(deserializeUserLibrary(text)).toEqual({
      ok: false,
      reason: expect.stringContaining(draft.part.id),
    })
  })

  test('a reusable part can save and reload at the same hierarchy limit as a circuit block', () => {
    let block = NAND2_BLOCK
    for (let i = 1; i < BLOCK_MAX_DEPTH; i++) block = wrap(block)
    expect(blockStructureError(block, 'root')).toBeNull()
    const draft = userPartFromBlock('Deep gate', 'U', block)
    if (!draft.ok) throw new Error(draft.error)
    const serialized = serializeUserLibrary([draft.part])
    expect(JSON.parse(serialized).version).toBe(5)
    const library = deserializeUserLibrary(serialized)
    if (!library.ok) throw new Error(library.reason)
    expect(library.parts[0]?.internal).toEqual(draft.part.internal)
    const tooDeep = wrap(block)
    expect(blockStructureError(tooDeep, 'root')).toContain('depth')
    expect(() => versionedBlockData(tooDeep)).toThrow('depth')
    expect(validateUserPart({ ...draft.part, internal: tooDeep })).toBeNull()
  })

  test('writes versions recursively without mutating the source', () => {
    const block: BlockData = {
      ...NAND2_BLOCK,
      nodes: [{ id: 'child', definition: 'block', x: 0, y: 0, block: NAND2_BLOCK }],
      edges: [],
      ports: [],
      tests: [example],
    }
    const saved = versionedBlockData(block)
    expect(saved.version).toBe(1)
    expect(saved.nodes[0]?.block?.version).toBe(1)
    expect(block.version).toBeUndefined()
    expect(saved.tests).toEqual(block.tests)
    expect(saved.tests).not.toBe(block.tests)
  })

  test.each([
    null,
    {},
    [null],
    [example, example],
    [{ ...example, cycles: 0 }],
    [{ ...example, cycles: 257 }],
    [{ ...example, expected: {} }],
    [{ ...example, expected: { out: [0] } }],
    [{ ...example, inputs: { a: NaN } }],
    [{ ...example, inputs: { a: -1 } }],
    [{ ...example, expected: { out: [0, 0.5] } }],
  ])('rejects malformed test definitions: %j', (raw) => {
    expect(readSavedBlockTests(raw)).toBeNull()
    expect(blockStructureError({ ...NAND2_BLOCK, tests: raw }, 'gate')).toContain('saved tests')
  })

  test('drops cached results from the persisted test definition', () => {
    expect(readSavedBlockTests([{ ...example, passed: true, reports: ['fake success'] }])).toEqual([
      example,
    ])
  })

  test('save-as-part and circuit reload preserve runnable tests without carrying instance ids', () => {
    const captured = createBlockTestCase(
      NAND2_BLOCK,
      'capture',
      'Both high',
      2,
      new Map([
        ['a', 1],
        ['b', 1],
      ]),
    )
    if (!captured) throw new Error('Capture failed')
    const source: BlockData = { ...NAND2_BLOCK, tests: [captured] }
    const draft = userPartFromBlock('Tested Nand', 'U', source)
    if (!draft.ok) throw new Error(draft.error)
    const file = serializeCircuit(
      [{ id: 'new_instance', position: { x: 0, y: 0 }, data: { definition: draft.part.id } }],
      [],
      undefined,
      undefined,
      undefined,
      [draft.part],
    )
    const loaded = deserializeCircuit(JSON.stringify(file))
    if (!loaded.ok) throw new Error(loaded.reason)
    const part = loaded.file.userParts?.[0]
    if (!part?.internal) throw new Error('Missing loaded internal block')
    registerUserPart(part)
    const nodes: Node[] = [
      { id: 'new_instance', position: { x: 0, y: 0 }, data: { definition: part.id } },
    ]
    const signature = simulationTestInputKey(nodes, [])
    const resolved = attachInternalCircuits(nodes)[0]?.data.block as BlockData
    const testCase = resolved.tests?.[0]
    if (!testCase) throw new Error('Missing saved test')
    expect(resolved.version).toBe(1)
    expect(runBlockTest(resolved, testCase).passed).toBe(true)
    const imported = importBlockTest(resolved, 'new_instance', testCase)
    if (!imported.ok) throw new Error(imported.reason)
    const report = runDigitalTestCopy(
      resolved,
      'new_instance',
      2,
      new Map(Object.entries(testCase.inputs)),
      imported.test.assertions,
    )
    expect(report.passed).toBe(true)
    const markup = renderToStaticMarkup(
      createElement(SimulationTestBench, {
        nodes,
        edges: [],
        tests: [],
        ambientC: 25,
        onChange: () => {},
        onClose: () => {},
        onSelect: () => {},
      }),
    )
    expect(markup).toContain('Both high')
    registerUserPart({
      ...part,
      internal: {
        ...part.internal,
        tests: [{ ...testCase, name: 'Changed expectation definition' }],
      },
    })
    expect(simulationTestInputKey(nodes, [])).not.toBe(signature)
    const nested = {
      ...source,
      nodes: [{ id: 'child', definition: 'block', x: 0, y: 0, block: source }],
      ports: source.ports.map((port) => ({
        ...port,
        inner: { nodeId: 'child', handleId: port.id },
      })),
      edges: [],
    }
    const nestedDraft = userPartFromBlock('Nested Tested Nand', 'U', nested)
    if (!nestedDraft.ok) throw new Error(nestedDraft.error)
    expect(validateUserPart(nestedDraft.part)?.internal?.nodes[0]?.block?.tests).toEqual([captured])
  })
})
