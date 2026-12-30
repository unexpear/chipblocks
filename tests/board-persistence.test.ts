import { expect, test } from 'vitest'
import { VDIVIDER_BLOCK } from '../src/renderer/builtin-blocks.ts'
import {
  CIRCUIT_WITH_BOARD_VERSION,
  deserializeCircuit,
  serializeCircuit,
} from '../src/renderer/circuit-file.ts'
import type { Recess } from '../src/renderer/pcb-board.ts'
import type { CopperTrace } from '../src/renderer/pcb-route.ts'
import { DEFAULT_STACKUP_OPTIONS } from '../src/renderer/pcb-stackup.ts'
import { userPartFromBlock } from '../src/renderer/user-part-draft.ts'
import {
  deserializeUserTemplates,
  serializeUserTemplates,
  templatesAfterDelete,
  templatesAfterSave,
} from '../src/renderer/user-templates.ts'

const resistor = { id: 'R1', position: { x: 0, y: 0 }, data: { definition: 'resistor' } }
const spot = { id: 'R1', x: 1, y: 2, rotation: 90 }
const side = { x: -1, y: 2, w: 3, h: 4, depthMm: 0.4, side: 'bottom' } as const
const trace: CopperTrace = {
  net: 'GND',
  widthMm: 0.25,
  layer: 'top',
  points: [
    { x: 0, y: 0 },
    { x: 0, y: 5 },
  ],
}
const via = { net: 'GND', at: { x: 0, y: 0 }, diameterMm: 0.6, drillMm: 0.4 }
const profile = {
  points: [
    { x: 0, y: 0 },
    { x: 4, y: 0 },
    { x: 4, y: 3 },
    { x: 0, y: 3 },
  ],
}

function withCuts(recesses: readonly Recess[]) {
  return serializeCircuit(
    [resistor],
    [],
    undefined,
    undefined,
    [],
    [],
    undefined,
    [],
    [],
    DEFAULT_STACKUP_OPTIONS,
    [],
    undefined,
    [],
    [],
    recesses,
  )
}

test('only explicit board edits require the new file version', () => {
  expect(withCuts([]).version).toBe(1)
  const placement = serializeCircuit([resistor], [], undefined, undefined, [spot])
  const choice = serializeCircuit(
    [{ ...resistor, data: { ...resistor.data, footprintId: 'R_0805_2012Metric' } }],
    [],
  )
  for (const file of [placement, choice, withCuts([side])]) {
    expect(file.version).toBe(CIRCUIT_WITH_BOARD_VERSION)
    expect(deserializeCircuit(JSON.stringify(file))).toEqual({ ok: true, file })
  }
})

test('nested package choices travel with their group or used module, unrelated modules stay out', () => {
  const block = structuredClone(VDIVIDER_BLOCK)
  const inner = block.nodes[0]
  if (!inner) throw new Error('Missing divider resistor')
  inner.footprintId = 'R_0805_2012Metric'
  const draft = userPartFromBlock('Packaged divider', 'U', block)
  if (!draft.ok) throw new Error(draft.error)
  const unrelated = serializeCircuit([resistor], [], undefined, undefined, undefined, [draft.part])
  expect(unrelated.version).toBe(1)
  expect(unrelated.userParts).toBeUndefined()
  const grouped = serializeCircuit([{ ...resistor, data: { definition: 'block', block } }], [])
  const packaged = serializeCircuit(
    [{ ...resistor, data: { definition: draft.part.id } }],
    [],
    undefined,
    undefined,
    undefined,
    [draft.part],
  )
  for (const file of [grouped, packaged]) {
    expect(file.version).toBe(CIRCUIT_WITH_BOARD_VERSION)
    const read = deserializeCircuit(JSON.stringify(file))
    if (!read.ok) throw new Error(read.reason)
    const restored = read.file.nodes[0]?.block ?? read.file.userParts?.[0]?.internal
    expect(restored?.nodes[0]?.footprintId).toBe(inner.footprintId)
    const damaged = JSON.parse(JSON.stringify(file))
    const bad = damaged.nodes[0].block ?? damaged.userParts[0].internal
    bad.nodes[0].footprintId = 3
    expect(deserializeCircuit(JSON.stringify(damaged)).ok).toBe(false)
  }
})

test('manual routes retain their pad identities even while an inner layer is inactive', () => {
  const netPads = ['R1/1', 'R2/2']
  const top = { ...trace, netPads }
  const inner = { ...trace, netPads, layer: 'inner1' as const }
  const plated = { ...via, netPads }
  const circuit = serializeCircuit(
    [resistor, { ...resistor, id: 'R2' }],
    [],
    undefined,
    undefined,
    [],
    [],
    undefined,
    [top, inner],
    [plated],
  )
  expect(circuit.version).toBe(CIRCUIT_WITH_BOARD_VERSION)
  const loaded = deserializeCircuit(JSON.stringify(circuit))
  if (!loaded.ok) throw new Error(loaded.reason)
  expect(loaded.file.traces).toEqual([top, inner])
  expect(loaded.file.vias).toEqual([plated])
})

test.each([
  ['missing board', { recesses: undefined }],
  [
    'invalid footprint choice',
    { nodes: [{ id: 'R1', definition: 'resistor', x: 0, y: 0, footprintId: 12 }] },
  ],
  ['duplicate placement', { placements: [spot, spot] }],
  ['missing part', { placements: [{ ...spot, id: 'R2' }] }],
  ['invalid rotation', { placements: [{ ...spot, rotation: 13 }] }],
  ['partial outline', { boardProfile: { points: [...profile.points, { x: 3, y: null }] } }],
  ['missing face', { recesses: [side, { ...side, side: undefined }] }],
  ['negative width', { recesses: [{ ...side, w: -1 }] }],
  ['through cut', { stackup: { ...DEFAULT_STACKUP_OPTIONS, thicknessMm: 0.4 } }],
  ['bad trace', { traces: [trace, { ...trace, layer: 'missing' }] }],
  ['duplicate trace pad', { traces: [{ ...trace, netPads: ['R1/1', 'R1/1'] }] }],
  ['malformed via pad', { vias: [{ ...via, netPads: ['R1/1', 42] }] }],
  ['broken via', { vias: [via, { ...via, drillMm: 1 }] }],
  ['invalid stack-up', { stackup: { ...DEFAULT_STACKUP_OPTIONS, copperLayers: 3 } }],
  ['lost layer count', { stackup: { ...DEFAULT_STACKUP_OPTIONS, copperLayers: undefined } }],
  ['damaged custom part', { userParts: [{ id: 'bad' }] }],
  ['bad edge', { vScoredSides: ['top', 'missing'] }],
])('refuses a damaged board (%s) instead of loading a partial design', (_, damage) => {
  const loaded = deserializeCircuit(JSON.stringify({ ...withCuts([side]), ...damage }))
  expect(loaded.ok).toBe(false)
  if (!loaded.ok) expect(loaded.reason).toMatch(/board/i)
})

test('a through cut or invalid rotation cannot be saved as a valid board', () => {
  expect(() => withCuts([{ ...side, depthMm: 1.6 }])).toThrow(/recess/)
  expect(() =>
    serializeCircuit([{ ...resistor, data: { ...resistor.data, footprintId: '' } }], []),
  ).toThrow(/footprint/)
  expect(() =>
    serializeCircuit([resistor], [], undefined, undefined, [{ ...spot, rotation: 77 }]),
  ).toThrow(/placement/)
})

test('a board template keeps its cuts on rewrite and refuses destructive edits to a damaged library', () => {
  const template = {
    id: 'board',
    name: 'Recessed board',
    workspace: 'board',
    createdAt: 100,
    circuit: withCuts([side]),
  } as const
  const plain = { ...template, id: 'plain', name: 'Plain', createdAt: 0, circuit: withCuts([]) }
  const file = serializeUserTemplates([template])
  expect(JSON.parse(file).version).toBe(3)
  const saved = templatesAfterSave(file, plain)
  if (!saved.ok) throw new Error(saved.reason)
  const restored = deserializeUserTemplates(saved.text)
  expect(restored).toEqual({ ok: true, templates: [template, plain] })
  const broken = JSON.parse(saved.text)
  broken.templates[0].circuit.recesses[0].depthMm = 20
  for (const change of [
    templatesAfterDelete(JSON.stringify(broken), plain.id),
    templatesAfterSave(JSON.stringify(broken), plain),
  ]) {
    expect(change.ok).toBe(false)
    if (!change.ok) expect(change.reason).toMatch(/Recessed board.*recess.*left as it is/)
  }
  for (const damaged of [null, [{ ...template, id: null }, plain], [template, template, plain]]) {
    const library = JSON.stringify({ ...broken, templates: damaged })
    expect(templatesAfterDelete(library, plain.id).ok).toBe(false)
    expect(templatesAfterSave(library, plain).ok).toBe(false)
  }
})
