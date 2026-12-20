import type { Edge, Node } from '@xyflow/react'
import { expect, test } from 'vitest'
import { circuitFileToFlow } from '../src/renderer/App.tsx'
import {
  type CanvasEdgeLike,
  type CanvasNodeLike,
  flattenBlocks,
  groupSelection,
  ungroupBlock,
} from '../src/renderer/blocks.ts'
import {
  ACTIVE_MATRIX_PIXEL,
  NAND2_BLOCK,
  SEVEN_SEGMENT_BARE,
} from '../src/renderer/builtin-blocks.ts'
import {
  deserializeCircuit,
  maxIdSuffix,
  referencedLibrary,
  serializeCircuit,
} from '../src/renderer/circuit-file.ts'
import {
  emptyClipboard,
  latestItem,
  materializeItem,
  nextPasteNumber,
  snapshotSelection,
  withCopy,
  withCut,
} from '../src/renderer/clipboard.ts'
import { FOOTPRINT_0603 } from '../src/renderer/footprint.ts'
import { canvasWorld } from '../src/renderer/pipeline/canvas-world.ts'
import { bindProjectLibrary, restoreProjectIds } from '../src/renderer/project-library.ts'
import { userPartFromBlock } from '../src/renderer/user-part-draft.ts'
import { validateUserPart } from '../src/renderer/user-part-validate.ts'

type Canvas = { nodes: CanvasNodeLike[]; edges: CanvasEdgeLike[] }
const resistor = {
  definition: 'resistor',
  footprintId: 'R_1206_3216Metric',
  networkGroup: 'Amplifier',
  caveat: 'Imported approximation',
}
const conductor = { netName: 'PWR', gaugeAwg: 14, material: 'aluminum' }
const original: Canvas = {
  nodes: [
    { id: 'V1', position: { x: 0, y: 0 }, data: { definition: 'power_source' } },
    { id: 'R1', position: { x: 270, y: 0 }, data: resistor },
    {
      id: 'U1',
      position: { x: 490, y: 0 },
      data: { definition: 'block', block: NAND2_BLOCK, fidelity: 'transistor' },
    },
  ],
  edges: [
    {
      id: 'w1',
      source: 'V1',
      sourceHandle: 'terminal_positive',
      target: 'R1',
      targetHandle: 'terminal_a',
      data: conductor,
    },
    { id: 'w2', source: 'R1', sourceHandle: 'terminal_b', target: 'U1', targetHandle: 'v_dd' },
  ],
}
function reload({ nodes, edges }: Canvas): Canvas {
  const read = deserializeCircuit(JSON.stringify(serializeCircuit(nodes, edges)))
  if (!read.ok) throw new Error(read.reason)
  const flow = circuitFileToFlow(read.file)
  if (!flow.ok) throw new Error(flow.reason)
  return flow as unknown as Canvas
}
function paste(canvas: Canvas, cut = false) {
  const snapshot = snapshotSelection(
    canvas.nodes,
    canvas.edges,
    new Set(canvas.nodes.map((n) => n.id)),
  )
  if (!snapshot) throw new Error('Empty selection')
  const place = cut ? withCut : withCopy
  const item = latestItem(place(emptyClipboard(), snapshot))
  if (!item) throw new Error('Empty clipboard')
  const n = nextPasteNumber(maxIdSuffix(canvas.nodes), canvas.nodes, canvas.edges)
  return materializeItem(item, `p${n}`, { x: 1000, y: 500 })
}
function changed(result: Canvas | { reason: string }) {
  if ('reason' in result) throw new Error(result.reason)
  return result
}
function drawn(c: Canvas, id: string) {
  return canvasWorld(c.nodes as Node[], c.edges as Edge[]).drawn.get(id)
}

test('reopening and pasting the whole project twice cannot merge IDs or wire endpoints', () => {
  let current = original
  for (let pass = 0; pass < 2; pass++) {
    const copy = paste(current)
    const copiedIds = new Set(copy.nodes.map((n) => n.id))
    for (const wire of copy.edges) {
      expect(copiedIds.has(wire.source)).toBe(true)
      expect(copiedIds.has(wire.target)).toBe(true)
    }
    current = reload({
      nodes: [...current.nodes, ...copy.nodes],
      edges: [...current.edges, ...copy.edges],
    })
  }
  expect(new Set(current.nodes.map((n) => n.id)).size).toBe(12)
  expect(new Set(current.edges.map((w) => w.id)).size).toBe(8)
  expect(current.edges.find((w) => w.id === 'w1_p2_0')).toMatchObject({
    source: 'V1_p2',
    target: 'R1_p2',
  })
  const flat = flattenBlocks(current.nodes, current.edges)
  expect(new Set(flat.nodes.map((n) => n.id)).size).toBe(flat.nodes.length)
  expect(new Set(flat.edges.map((w) => w.id)).size).toBe(flat.edges.length)
})

test('a wire or inner part can reserve a paste suffix even when the original paste has been edited', () => {
  const nested = {
    ...NAND2_BLOCK,
    nodes: [{ id: 'V1_p2', definition: 'power_source', x: 0, y: 0 }],
    edges: [],
    ports: [],
  }
  expect(nextPasteNumber(0, [{ id: 'group', data: { block: nested } }], [{ id: 'w1_p1_0' }])).toBe(
    3,
  )
  expect(maxIdSuffix([{ id: 'V1_p2' }])).toBe(2)
})

test.each([
  'nodes',
  'wires',
] as const)('opening a file with duplicate %s refuses the ambiguous graph', (list) => {
  const file = serializeCircuit(original.nodes, original.edges)
  const [first, second] = file[list]
  if (!first || !second) throw new Error('Incomplete fixture')
  second.id = first.id
  const result = deserializeCircuit(JSON.stringify(file))
  expect(result.ok).toBe(false)
  if (!result.ok) expect(result.reason).toContain(first.id)
})

test.each([
  false,
  true,
])('paste keeps the import warning, names, package, wire data and simulation choice (cut %s)', (cut) => {
  const restored = reload(paste(original, cut))
  expect(restored.nodes[1]?.data).toMatchObject(resistor)
  expect(restored.nodes[2]?.data).toMatchObject({
    fidelity: 'transistor',
    block: { symbol: NAND2_BLOCK.symbol },
  })
  expect(restored.edges[0]?.data).toMatchObject(conductor)
})

test('nested grouping preserves conductor resistance, part properties and explicit simulation mode through save and ungroup', () => {
  const pair = changed(
    groupSelection(original.nodes, original.edges, new Set(['V1', 'R1']), 'pair', 'Pair'),
  )
  const grouped = changed(
    groupSelection(pair.nodes, pair.edges, new Set(['pair', 'U1']), 'outer', 'Outer'),
  )
  const loaded = reload(grouped)
  const flat = flattenBlocks(loaded.nodes, loaded.edges)
  expect(flat.nodes.find((n) => n.id === 'outer.pair.R1')?.data).toMatchObject(resistor)
  expect(flat.edges.find((e) => e.id === 'outer.pair.w1')?.data).toMatchObject(conductor)
  const before = drawn(original, 'w1')
  expect(before?.ohms).toBeGreaterThan(0)
  expect(drawn(loaded, 'outer.pair.w1')).toEqual(before)
  const restored = changed(ungroupBlock(loaded.nodes, loaded.edges, 'outer'))
  expect(restored.nodes.find((n) => n.id === 'U1')?.data.fidelity).toBe('transistor')
  const after = reload(changed(ungroupBlock(restored.nodes, restored.edges, 'pair')))
  expect(after.nodes.find((n) => n.id === 'R1')?.data).toMatchObject(resistor)
  expect(after.edges.find((e) => e.id === 'w1')?.data).toMatchObject(conductor)
  expect(drawn(after, 'w1')).toEqual(before)
})

test('a grouped part keeps its package through library conflicts and custom-part creation', () => {
  const pair = changed(
    groupSelection(original.nodes, original.edges, new Set(['V1', 'R1']), 'pair', 'Pair'),
  )
  const originalPackage = { ...FOOTPRINT_0603, id: 'package_a' }
  const otherPackage = {
    ...originalPackage,
    pads: originalPackage.pads.map((p) => ({ ...p, size: { ...p.size, w: p.size.w + 0.2 } })),
  }
  const block = pair.nodes.find((n) => n.id === 'pair')?.data.block
  const instance = block?.nodes.find((n) => n.id === 'R1')
  if (!block || !instance) throw new Error('No resistor')
  instance.footprintId = otherPackage.id
  expect(referencedLibrary(pair.nodes, [], [otherPackage]).footprints).toEqual([otherPackage])
  const custom = userPartFromBlock('Power pair', 'U', block)
  if (!custom.ok) throw new Error(custom.error)
  const part = validateUserPart(custom.part)
  if (!part) throw new Error('Invalid custom part')
  expect(part.internal?.nodes[1]).toMatchObject({ ...resistor, footprintId: otherPackage.id })
  expect(part.internal?.edges[0]).toMatchObject(conductor)
  expect(
    referencedLibrary([{ data: { definition: part.id } }], [part], [otherPackage]).footprints,
  ).toEqual([otherPackage])
  const file = {
    ...serializeCircuit(pair.nodes, pair.edges),
    userParts: [part],
    userFootprints: [otherPackage],
  }
  const scoped = bindProjectLibrary(file, [part], [originalPackage])
  const alias = scoped.ids.footprints.get(otherPackage.id)
  expect(alias).toBeDefined()
  expect(scoped.file.nodes.find((n) => n.id === 'pair')?.block?.nodes[1]?.footprintId).toBe(alias)
  expect(scoped.file.userParts?.[0]?.internal?.nodes[1]?.footprintId).toBe(alias)
  expect(restoreProjectIds(scoped.file, scoped.ids)).toEqual(file)
})

test('ungroup remaps colliding IDs and both inner and boundary wires', () => {
  const pair = changed(
    groupSelection(original.nodes, original.edges, new Set(['V1', 'R1']), 'pair', 'Pair'),
  )
  const nodes = pair.nodes.concat(original.nodes.slice(0, 2))
  const edges = pair.edges.concat(original.edges.slice(0, 1))
  const restored = reload(changed(ungroupBlock(nodes, edges, 'pair')))
  const inner = restored.edges.find((e) => e.id !== 'w1' && e.id !== 'w2')
  expect(inner?.target).not.toBe('R1')
  expect(inner?.source).not.toBe('V1')
  expect(restored.edges.find((e) => e.id === 'w2')?.source).toBe(inner?.target)
})

test('pasting a display preserves the local LED names used by its face', () => {
  const copy = paste({
    nodes: [
      {
        id: 'display',
        position: { x: 0, y: 0 },
        data: { definition: 'block', block: SEVEN_SEGMENT_BARE },
      },
    ],
    edges: [],
  })
  const display = copy.nodes[0]?.data.block
  expect(display?.display).toBe('seven_segment')
  expect(display?.nodes.some((n) => n.id === 'led_a')).toBe(true)
  expect(display?.nodes).not.toBe(SEVEN_SEGMENT_BARE.nodes)
})

test('ungrouping two active-matrix pixels advances placement beyond their restored LED IDs', () => {
  let canvas: Canvas = {
    nodes: [1, 2].map((n) => ({
      id: `active_matrix_pixel_${n}`,
      position: { x: n * 180, y: 0 },
      data: { definition: 'block', block: structuredClone(ACTIVE_MATRIX_PIXEL) },
    })),
    edges: [],
  }
  let counter = 2
  for (const node of canvas.nodes) {
    canvas = changed(ungroupBlock(canvas.nodes, canvas.edges, node.id))
    counter = Math.max(counter, maxIdSuffix(canvas.nodes))
  }
  expect(canvas.nodes.map((n) => n.id)).toContain('led_4')
  for (let i = 0; i < 2; i++)
    canvas.nodes.push({
      id: `led_${++counter}`,
      position: { x: 0, y: i * 160 },
      data: { definition: 'led' },
    })
  expect(reload(canvas).nodes.filter((n) => n.data.definition === 'led')).toHaveLength(4)
})

test('ungrouping reserves generated names already present in inner and outer scopes', () => {
  const grouped = changed(
    groupSelection(original.nodes, original.edges, new Set(['V1', 'R1']), 'pair', 'Pair'),
  )
  const nested = {
    name: 'Nested',
    nodes: [{ id: 'V1_1', definition: 'resistor', x: 0, y: 0 }],
    edges: [],
    origin: { x: 0, y: 0 },
    ports: [],
  }
  const collision = (id: string) => ({
    id,
    position: { x: 0, y: 0 },
    data: { definition: 'power_source' },
  })
  const restored = changed(
    ungroupBlock(
      [
        ...grouped.nodes,
        collision('V1'),
        collision('V1_2'),
        { id: 'nested', position: { x: 0, y: 0 }, data: { definition: 'block', block: nested } },
      ],
      grouped.edges,
      'pair',
    ),
  )
  expect(restored.edges.find((e) => e.id === 'w1')?.source).toBe('V1_3')
})
