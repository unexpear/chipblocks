/** @vitest-environment jsdom */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { BoardPackagePicker } from '../src/renderer/board-package-picker.tsx'
import { boardPartOfNode } from '../src/renderer/board-parts.ts'
import { INVERTER_BLOCK } from '../src/renderer/builtin-blocks.ts'
import { chipPinsFromBlock } from '../src/renderer/chip-footprint.ts'
import { deserializeCircuit, serializeCircuit } from '../src/renderer/circuit-file.ts'
import {
  blankFootprintDraft,
  draftToFootprint,
  generatePadRow,
} from '../src/renderer/footprint-draft.ts'
import { PartInspector } from '../src/renderer/part-inspector.tsx'
import {
  type BoardPart,
  boardFootprintOptions,
  boardPackage,
  canAssignBoardFootprint,
  deriveBoard,
  terminalForBoardPad,
} from '../src/renderer/pcb-board.ts'
import { commitPlacementPadEdit } from '../src/renderer/placement-pad-edit.ts'
import { footprintProblems } from '../src/renderer/user-footprint-validate.ts'
import { registerUserFootprint, setUserFootprints } from '../src/renderer/user-footprints.ts'
import { userPartFromBlock } from '../src/renderer/user-part-draft.ts'
import { registerUserPart, setUserParts } from '../src/renderer/user-parts.ts'

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.createElement('div')
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  setUserFootprints([])
  setUserParts([])
  vi.unstubAllGlobals()
})

const gate = { id: 'U', definition: 'block', chipPins: chipPinsFromBlock(INVERTER_BLOCK) }

test('a tapped source keeps all four physical pins on assignment and reload', () => {
  const parameters = { terminal_count: { value: { kind: 'scalar', amount: 4, unit: 'count' } } }
  const data = { definition: 'power_source', parameters }
  const part = boardPartOfNode({ id: 'supply', data })
  expect(boardPackage(part)?.footprint.id).toBe('provisional_4pad')
  const options = boardFootprintOptions(part)
  const header = options.find((fp) => fp.id === 'PinHeader_1x04_P2.54mm_Vertical')
  if (!header) throw new Error('Missing tapped supply header')
  expect(options.every((fp) => fp.pads.length >= 4)).toBe(true)
  const saved = serializeCircuit(
    [{ id: part.id, position: { x: 0, y: 0 }, data: { ...data, footprintId: header.id } }],
    [],
  )
  const loaded = deserializeCircuit(JSON.stringify(saved))
  if (!loaded.ok || !loaded.file.nodes[0]) throw new Error('Missing source')
  const restored = boardPartOfNode({ id: part.id, data: loaded.file.nodes[0] })
  const placed = deriveBoard([restored]).placements[0]
  expect(placed?.footprintId).toBe(header.id)
  expect(placed?.padMap).toEqual(
    new Map([
      ['terminal_positive', '1'],
      ['tap_1', '2'],
      ['tap_2', '3'],
      ['terminal_negative', '4'],
    ]),
  )
})

function authoredPackage(count = 4) {
  return draftToFootprint({
    ...blankFootprintDraft(),
    id: 'PACKAGE_TEST',
    name: 'Package test',
    description: 'An inverter module',
    pads: generatePadRow({
      side: 'top',
      count,
      startNumber: 1,
      pitchMm: 2.54,
      offsetMm: 0,
      widthMm: 0.8,
      lengthMm: 1.2,
      shape: 'roundrect',
      type: 'smd',
    }),
    provenance: {
      source_type: 'datasheet',
      title: 'Test drawing',
      citation: 'Fixture drawing',
      confidence: 'high',
    },
  })
}

test('an open package picker sees authored packages, maps pins and can reset stale choices', () => {
  const onAssign = vi.fn()
  const onNew = vi.fn()
  const show = (part: BoardPart) =>
    act(() => root.render(createElement(BoardPackagePicker, { part, onAssign, onNew })))
  show(gate)
  expect(host.textContent).toContain('Provisional')
  const button = (name: string) =>
    [...host.querySelectorAll('button')].find((b) => b.textContent === name)
  act(() => button('New footprint')?.click())
  expect(onNew).toHaveBeenCalledOnce()
  const fp = authoredPackage()
  act(() => {
    registerUserFootprint(fp)
  })
  const select = host.querySelector('select')
  if (!select) throw new Error('Missing picker')
  expect([...select.options].map((item) => item.value)).toContain(fp.id)
  act(() => {
    select.value = fp.id
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(onAssign).toHaveBeenCalledWith(fp.id)
  show({ ...gate, footprintId: fp.id })
  expect(host.textContent).toContain('Authored')
  expect(host.textContent).toContain('Pad 3')
  expect(host.textContent).toContain('pin order')
  act(() => {
    setUserFootprints([])
  })
  expect(host.querySelector('[role=alert]')).toBeTruthy()
  act(() => button('Reset')?.click())
  expect(onAssign).toHaveBeenLastCalledWith(undefined)
})

test.each([
  'block',
  'custom',
])('replace a provisional %s package, edit the placed pad and reload', (kind) => {
  const draft = userPartFromBlock('Custom gate', 'U', INVERTER_BLOCK)
  if (!draft.ok) throw new Error(draft.error)
  registerUserPart(draft.part)
  const part: BoardPart = kind === 'block' ? gate : { id: 'U', definition: draft.part.id }
  expect(boardPackage(part)?.footprint.provisional).toBe(true)
  const fp = authoredPackage()
  expect(footprintProblems(fp)).toEqual([])
  expect(registerUserFootprint(fp)).toBe(true)
  expect(canAssignBoardFootprint(part, fp)).toBe(true)
  expect(boardFootprintOptions(part)).toContainEqual(fp)
  const assigned = { ...part, footprintId: fp.id }
  const spot = { x: 12, y: 10, rotation: 90 as const }
  const position = new Map([[part.id, spot]])
  const placement = deriveBoard([assigned], position).placements[0]
  if (!placement) throw new Error('Part was not placed')
  expect(placement).toMatchObject({ ...spot, footprintId: fp.id })
  expect(terminalForBoardPad(placement, assigned.definition, '3')).toBe('out')
  const edit = commitPlacementPadEdit({ part: assigned, placement, edit: { padId: '3', w: 1.3 } })
  if (!edit.ok) throw new Error(JSON.stringify(edit))
  expect(edit).toMatchObject({ mode: 'updated', unchanged: false, pin: spot })
  const data = {
    definition: part.definition,
    footprintId: edit.footprint.id,
    ...(kind === 'block' ? { block: INVERTER_BLOCK } : {}),
  }
  const file = serializeCircuit(
    [{ id: part.id, position: { x: 0, y: 0 }, data }],
    [],
    undefined,
    undefined,
    [{ id: part.id, ...spot }],
    [draft.part],
    undefined,
    [],
    [],
    undefined,
    [],
    undefined,
    [edit.footprint],
  )
  setUserParts([])
  setUserFootprints([])
  const read = deserializeCircuit(JSON.stringify(file))
  if (!read.ok) throw new Error(read.reason)
  setUserFootprints(read.file.userFootprints ?? [])
  setUserParts(read.file.userParts ?? [])
  const saved = read.file.nodes[0]
  if (!saved?.footprintId) throw new Error('Missing restored package')
  const restored = boardPackage({
    ...part,
    definition: saved.definition,
    footprintId: saved.footprintId,
  })
  expect(restored?.footprint).toEqual(edit.footprint)
  expect(restored?.padMap.get('out')).toBe('3')
})

test('a package must provide a distinct electrical pad for each port', () => {
  const incomplete = authoredPackage(3)
  registerUserFootprint(incomplete)
  expect(canAssignBoardFootprint(gate, incomplete)).toBe(false)
  const fp = authoredPackage()
  const drilled = {
    ...fp,
    pads: fp.pads.map((p) =>
      p.id !== '3'
        ? p
        : {
            ...p,
            type: 'through_hole' as const,
            plated: false,
            holeDiameter: 0.4,
          },
    ),
  }
  registerUserFootprint(drilled)
  expect(canAssignBoardFootprint(gate, drilled)).toBe(false)
  expect(boardFootprintOptions(gate).map((fp) => fp.id)).not.toContain(drilled.id)
  expect(boardPackage(gate, drilled.id)?.padMap.has('out')).toBe(false)
})

test('a custom switch can get its first compatible package and keep its board edit controls', () => {
  registerUserPart({
    id: 'custom_switch',
    name: 'Custom switch',
    designatorPrefix: 'S',
    pins: [
      { id: 'c', name: 'COM', electrical: 'passive', side: 'left' },
      { id: 'a', name: 'NO', electrical: 'passive', side: 'right' },
      { id: 'b', name: 'NC', electrical: 'passive', side: 'right' },
    ],
    behavesAs: {
      definition: 'switch_spdt',
      terminals: { common: 'c', throw_a: 'a', throw_b: 'b' },
    },
  })
  const selected = { id: 'S1', definition: 'custom_switch', parameters: undefined }
  const props = {
    selected,
    reading: undefined,
    materials: [],
    validMaterials: {},
    projectAmbientC: 25,
    onParam: vi.fn(),
    onEnum: vi.fn(),
    onMaterial: vi.fn(),
    onDeriveResistance: vi.fn(),
    onFootprint: vi.fn(),
    onNewFootprint: vi.fn(),
    onEditOwnedFootprint: vi.fn(),
    onFootprintFromPlacement: vi.fn(),
    onEditPad: vi.fn(),
  }
  const click = (name: string) =>
    act(() => {
      const button = [...host.querySelectorAll('button')].find((b) => b.textContent === name)
      if (!button) throw new Error(`Missing ${name}`)
      button.click()
    })
  act(() => root.render(createElement(PartInspector, props)))
  expect(host.textContent).toContain('No compatible package')
  click('New footprint')
  expect(props.onNewFootprint).toHaveBeenCalledOnce()
  const drawing = authoredPackage(3)
  const fp = {
    ...drawing,
    pads: drawing.pads.map((p, i) => ({ ...p, id: ['NC', 'COM', 'NO'][i] ?? p.id })),
  }
  act(() => {
    registerUserFootprint(fp)
  })
  const picker = host.querySelector<HTMLSelectElement>('select[aria-label="Board package"]')
  if (!picker) throw new Error('Missing package picker')
  // Numbered packages cannot infer a role-sensitive pinout from declaration order.
  expect([...picker.options].map((item) => item.value)).toEqual(['', fp.id])
  act(() => {
    picker.value = fp.id
    picker.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(props.onFootprint).toHaveBeenCalledWith(fp.id)
  const pad = { id: 'COM', x: 2, y: 3, w: 0.8, h: 1.2 }
  act(() =>
    root.render(
      createElement(PartInspector, {
        ...props,
        selected: { ...selected, footprintId: fp.id },
        boardPads: [pad],
      }),
    ),
  )
  expect(host.textContent).toContain('COM (c)Pad COM')
  click('Edit footprint')
  expect(props.onEditOwnedFootprint).toHaveBeenCalledOnce()
  click('Footprint from placement')
  expect(props.onFootprintFromPlacement).toHaveBeenCalledOnce()
  click('Apply pad')
  expect(props.onEditPad).toHaveBeenCalledWith({ padId: 'COM', x: 2, y: 3, w: 0.8, h: 1.2 })
  click('Reset')
  expect(props.onFootprint).toHaveBeenLastCalledWith(undefined)
})
