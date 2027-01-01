/** @vitest-environment jsdom */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { demoSystem } from '../src/renderer/system-demo.ts'
import { SystemFieldContext, useSystemFields } from '../src/renderer/system-fields.ts'
import type { SystemDesign } from '../src/renderer/system-model.ts'
import { solveSystem } from '../src/renderer/system-solve.ts'
import { SystemWorkspace, type SystemWorkspaceProps } from '../src/renderer/system-workspace.tsx'

let host: HTMLDivElement
let root: Root
let design: SystemDesign
let props: SystemWorkspaceProps

function render(next: SystemDesign) {
  design = next
  const analysis = solveSystem(next)
  root.render(
    createElement(SystemWorkspace, {
      ...props,
      design,
      analysis,
      exportProblems: analysis.diagnostics.map((d) => d.message),
    }),
  )
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  design = demoSystem()
  props = {
    design,
    analysis: solveSystem(design),
    name: 'Test system',
    light: false,
    active: true,
    availableBoards: [{ tabId: 't', name: 'Circuit tab' }],
    onChange: vi.fn(render),
    onAdd: vi.fn(),
    onRefresh: vi.fn(),
    onOpen: vi.fn(),
    onDemo: vi.fn(),
    onSave: vi.fn(),
    saving: false,
    onExport: vi.fn(),
    exportNote: null,
    exportProblems: [],
    canUndo: true,
    canRedo: true,
    onUndo: vi.fn(),
    onRedo: vi.fn(),
  }
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

function control(id: string, extra = '') {
  const found = host.querySelector<HTMLButtonElement>(`[data-testid="system-${id}"]${extra}`)
  if (!found) throw new Error(`Cannot find system ${id} ${extra}`)
  return found
}

function button(text: string) {
  const found = Array.from(host.querySelectorAll('button')).find(
    (b) => b.textContent?.trim() === text,
  )
  if (!found) throw new Error(`Cannot find button ${text}`)
  act(() => found.click())
}

function field(label: string, value: string) {
  const found = Array.from(host.querySelectorAll('label')).find(
    (e) => e.firstChild?.textContent?.trim() === label,
  )
  const input = found?.querySelector('input,select')
  if (!(input instanceof HTMLInputElement || input instanceof HTMLSelectElement))
    throw new Error(`Cannot find field ${label}`)
  act(() => {
    input.focus()
    input.value = value
    input.dispatchEvent(new Event('change', { bubbles: true }))
    input.blur()
  })
}

test('empty workspace offers open tabs and example, and routes project actions to the host', () => {
  act(() => render({ boards: [], cables: [] }))
  expect(control('export').disabled).toBe(true)
  act(() => control('demo').click())
  act(() => control('add-board').click())
  expect(props.onDemo).toHaveBeenCalledOnce()
  expect(props.onAdd).toHaveBeenCalledWith('t')
  act(() => render(demoSystem()))
  for (const id of ['open-board', 'open-schematic', 'refresh', 'export', 'save', 'undo', 'redo'])
    act(() => control(id).click())
  expect(props.onOpen).toHaveBeenCalledWith('supply', 'board')
  expect(props.onOpen).toHaveBeenCalledWith('supply', 'schematic')
  expect(props.onRefresh).toHaveBeenCalledWith('supply', 't')
  for (const callback of [props.onExport, props.onSave, props.onUndo, props.onRedo])
    expect(callback).toHaveBeenCalledOnce()
})

test('reverse a pair, inspect a fault, repair it and adjust copper dimensions', () => {
  act(() => render(design))
  expect(control('cable', '[data-cable-id="return"]').textContent).toMatch(/-\d/)
  act(() => control('cable').click())
  act(() => control('reverse').click())
  expect(design.cables.map((c) => c.to.pinId)).toEqual(['2', '1'])
  expect(control('export').disabled).toBe(true)
  expect(host.querySelector('.sys-leads [data-issue="true"]')).toBeTruthy()
  act(() => control('checks').click())
  expect(control('diagnostic').textContent).toBeTruthy()
  act(() => control('diagnostic').click())
  act(() => control('cable').click())
  act(() => control('reverse').click())
  expect(control('export').disabled).toBe(false)
  field('Length (m)', '0')
  expect(design.cables[0]?.lengthM).toBe(0.3)
  field('Length (m)', '2.4')
  field('Gauge (AWG)', '28')
  expect(design.cables[0]).toMatchObject({ lengthM: 2.4, gaugeAwg: 28 })
})

test('connect pins in either direction and reverse a bundle by physical pin order', () => {
  act(() => render({ ...design, cables: [] }))
  for (const [board, pin] of [
    ['supply', '1'],
    ['indicator', '1'],
    ['indicator', '2'],
    ['supply', '2'],
  ]) {
    act(() => control('pin', `[data-board-id="${board}"][data-pin-id="${pin}"]`).click())
    if (design.cables.length && host.querySelector('select option[value="ribbon"]')) {
      field('Type', 'harness')
      field('Bundle name', 'Power')
    }
  }
  expect(design.cables).toHaveLength(2)
  expect(design.cables.every((c) => c.kind === 'harness' && c.name === 'Power')).toBe(true)
  expect(control('reverse').disabled).toBe(false)
  act(() => control('reverse').click())
  expect(design.cables.map((c) => [c.from.pinId, c.to.pinId])).toEqual([
    ['2', '1'],
    ['2', '1'],
  ])
  button('Remove wire')
  expect(design.cables).toHaveLength(1)
})

test('model and connector controls save optional values, show heat and clear ratings', () => {
  act(() => render(design))
  field('Family', 'Signal')
  field('Pitch (mm)', '2.54')
  field('Rail or return domain', 'Logic')
  expect(design.boards[0]?.connectors[0]).toMatchObject({ family: 'Signal', pitchMm: 2.54 })
  expect(design.boards[0]?.connectors[0]?.pins[0]?.domain).toBe('Logic')
  field('Family', '')
  expect(design.boards[0]?.connectors[0]?.family).toBeUndefined()
  act(() => control('cable').click())
  field('Contacts (Ω)', '2')
  field('Thermal resistance (°C/W)', '30')
  field('Series L (H)', '1e-6')
  field('Shunt C (F)', '2e-9')
  expect(control('export').disabled).toBe(true)
  field('Return for C', 'return')
  expect(control('export').disabled).toBe(false)
  expect(design.cables[0]).toMatchObject({
    contactOhm: 2,
    thermalCPerW: 30,
    inductanceH: 1e-6,
    capacitanceF: 2e-9,
    capacitanceReturnId: 'return',
  })
  expect(host.querySelector('.sys-metrics')?.textContent).toContain('°C')
  field('Current limit (A)', '0.001')
  expect(control('export').disabled).toBe(true)
  field('Current limit (A)', '')
  expect(control('export').disabled).toBe(false)
})

test('rename, move and duplicate boards independently, then remove pins and affected wiring', () => {
  act(() => render(design))
  const before = design.boards[0]?.x ?? 0
  const heading = control('board').querySelector('button')
  act(() => {
    heading?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
  })
  expect(design.boards[0]?.x).toBe(before + 10)
  button('Duplicate')
  field('Board name', 'Spare')
  expect(design.boards[0]?.name).toBe('5 V supply')
  expect(design.boards[2]?.name).toBe('Spare')
  button('Remove board')
  expect(design.boards).toHaveLength(2)
  button('Remove pin')
  expect(design.cables.map((c) => c.id)).toEqual(['return'])
  button('+ Connector')
  button('+ Pin')
  field('Role', 'output')
  field('Voltage (V)', '0')
  field('Label', 'Signal')
  expect(design.boards[0]?.connectors[1]?.pins[0]).toMatchObject({
    role: 'output',
    label: 'Signal',
    voltageV: 0,
  })
  button('Remove connector')
  button('Remove connector')
  expect(design.cables).toHaveLength(0)
})

test('a terminal supports a branch wire from an occupied pin', () => {
  const supply = design.boards[0]?.connectors[0]
  if (!supply) throw new Error('Missing demo supply connector')
  supply.kind = 'terminal'
  act(() => render(design))
  button('Duplicate')
  const copy = design.boards[2]
  act(() => control('pin', '[data-board-id="supply"][data-pin-id="1"]').click())
  act(() => control('pin', `[data-board-id="${copy?.id}"][data-pin-id="1"]`).click())
  expect(design.cables).toHaveLength(3)
  expect(design.cables[2]?.to.boardId).toBe(copy?.id)
})

test('repair a stale binding without discarding a cable, then reconnect a missing endpoint', () => {
  const stale = design.boards[1]?.connectors[0]?.pins[1]
  const feed = design.cables[0]
  if (!stale || !feed) throw new Error('Missing demo pin or cable')
  const target = JSON.stringify([stale.partId, stale.terminal, stale.footprintId, stale.pad])
  stale.pad = 'obsolete'
  act(() => render(design))
  act(() => control('checks').click())
  const fault = Array.from(
    host.querySelectorAll<HTMLButtonElement>('[data-testid="system-diagnostic"]'),
  ).find((b) => b.textContent?.includes('obsolete'))
  expect(fault).toBeTruthy()
  act(() => fault?.click())
  expect(host.querySelector('select[data-issue="true"]')).toBeTruthy()
  field('Board pad', target)
  expect(control('export').disabled).toBe(false)
  const saved = JSON.stringify([feed.to.boardId, feed.to.connectorId, feed.to.pinId])
  const broken = { ...feed, to: { ...feed.to, pinId: 'unknown' } }
  act(() =>
    render({ ...design, cables: design.cables.map((c) => (c.id === feed.id ? broken : c)) }),
  )
  act(() => control('cable').click())
  expect(control('export').disabled).toBe(true)
  field('To', saved)
  expect(control('export').disabled).toBe(false)
  expect(design.cables[0]?.to).toEqual(feed.to)
})

test('dragging previews movement and commits one undo step on pointer release', () => {
  act(() => render(design))
  const heading = control('board').querySelector('button')
  const drag = (type: string, x: number, y: number) =>
    act(() => {
      heading?.dispatchEvent(
        new MouseEvent(type, { bubbles: true, clientX: x, clientY: y, button: 0 }),
      )
    })
  const x = design.boards[0]?.x ?? 0
  drag('pointerdown', 10, 40)
  drag('pointermove', 13, 30)
  drag('pointermove', 112, 20)
  expect(props.onChange).not.toHaveBeenCalled()
  drag('pointerup', 112, 20)
  expect(props.onChange).toHaveBeenCalledOnce()
  expect(design.boards[0]?.x).toBeGreaterThan(x)
})

test('provisional pad targets stay labeled and selectable for simulation', () => {
  const supply = design.boards[0]
  if (!supply) throw new Error('No demo supply')
  supply.circuit.nodes.push({ id: 'F1', definition: 'fuse', x: 100, y: 300 })
  act(() => render(design))
  const option = host.querySelector<HTMLOptionElement>('select[aria-label="Unexposed pad"] option')
  expect(option?.textContent).toContain('Provisional · F1')
  expect(option?.disabled).toBe(false)
  button('+ Pin')
  expect(design.boards[0]?.connectors[0]?.pins.at(-1)?.partId).toBe('F1')
  expect(host.textContent).toContain('Provisional pad for simulation')
})

test('a focused field participates in dirty tracking, validation and a single save checkpoint', () => {
  let fields: ReturnType<typeof useSystemFields> | undefined
  function Tab() {
    fields = useSystemFields()
    return createElement(
      SystemFieldContext.Provider,
      { value: fields.track },
      createElement(SystemWorkspace, { ...props, design }),
    )
  }
  props.onChange = vi.fn((next: SystemDesign) => {
    design = next
    root.render(createElement(Tab))
  })
  act(() => root.render(createElement(Tab)))
  act(() => control('cable').click())
  const input = host.querySelector<HTMLInputElement>('[data-testid="system-length"]')
  if (!input) throw new Error('Missing length field')
  const type = (text: string) =>
    act(() => {
      input.focus()
      input.value = text
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
  type('0')
  expect(fields?.pending).toBe(true)
  act(() => expect(fields?.commit()).toBe(false))
  expect(design.cables[0]?.lengthM).toBe(0.3)
  act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
  expect(fields?.pending).toBe(false)
  expect(input.value).toBe('0.3')
  type('3')
  type('35')
  expect(fields?.pending).toBe(true)
  expect(props.onChange).not.toHaveBeenCalled()
  act(() => expect(fields?.commit()).toBe(true))
  expect(design.cables[0]?.lengthM).toBe(35)
  expect(props.onChange).toHaveBeenCalledOnce()
  expect(fields?.pending).toBe(false)
})

test('simulation fields respect the last test time, event schedule and integer step budget', () => {
  const design = demoSystem()
  design.scenarios = [
    {
      id: 's',
      name: 'Timed run',
      durationMs: 100,
      steps: 10,
      events: [{ kind: 'open', cableId: 'feed', atMs: 70, untilMs: 75 }],
      checks: [
        { channel: ['current', 'feed'], mode: 'range', startMs: 79, endMs: 80, min: 0, max: 1 },
      ],
    },
  ]
  act(() => render(design))
  button('Simulate')
  field('Duration (ms)', '60')
  field('Steps', '2.5')
  expect(host.querySelectorAll('input:invalid')).toHaveLength(2)
  expect(props.onChange).not.toHaveBeenCalled()
  field('Duration (ms)', '95')
  field('Steps', '20')
  expect(props.onChange).toHaveBeenCalledTimes(2)
})

test('a simulated fault highlights only the broken lead at a shared terminal', () => {
  const design = demoSystem()
  const source = design.boards[0]?.connectors[0]
  const board = design.boards[1]
  if (!source || !board) throw new Error('missing board')
  source.kind = 'terminal'
  design.boards.push({ ...structuredClone(board), id: 'second' })
  design.cables.push(
    ...design.cables.map((c) => ({
      ...c,
      id: `${c.id}-other`,
      to: { ...c.to, boardId: 'second' },
    })),
  )
  design.scenarios = [
    {
      id: 's',
      name: 'Fault',
      durationMs: 100,
      steps: 10,
      events: [{ kind: 'open', cableId: 'feed', atMs: 0 }],
      checks: [],
    },
  ]
  act(() => render(design))
  button('Simulate')
  expect(host.querySelector('.sys-leads [data-cable-id="feed"]')?.getAttribute('data-issue')).toBe(
    'true',
  )
  expect(
    host.querySelector('.sys-leads [data-cable-id="feed-other"]')?.getAttribute('data-issue'),
  ).toBe('false')
  button('Logic')
  field('High ≥', '')
  button('Logic')
  expect(control('csv').disabled).toBe(false)
})
