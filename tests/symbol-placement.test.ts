import { Position } from '@xyflow/react'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, test } from 'vitest'
import { type BlockData, blockLayout } from '../src/renderer/blocks.ts'
import { BUILTIN_BLOCKS } from '../src/renderer/builtin-blocks.ts'
import { CATALOG_PARTS } from '../src/renderer/catalog-parts.ts'
import { gateLayout } from '../src/renderer/gate-symbol.tsx'
import { defaultParameters, primaryValue } from '../src/renderer/part-defaults.ts'
import { pinPlacement, symbolBounds } from '../src/renderer/symbol-placement.ts'
import { DRAWABLE_PART_IDS, hasTerminalDefinition, terminalsOf } from '../src/renderer/symbols.tsx'
import { UserPartGlyph } from '../src/renderer/user-part-glyphs.tsx'
import { userPartDisplay } from '../src/renderer/user-parts.ts'

test('every built-in block and display keeps its pins inside the correct edge without overlapping targets', () => {
  const seen = new Set<BlockData>()
  const issues: string[] = []
  function check(block: BlockData) {
    if (seen.has(block)) return
    seen.add(block)
    const { width, height, placed } = block.symbol
      ? gateLayout(block.ports)
      : blockLayout(block.ports, block.size)
    if (placed.length !== block.ports.length) issues.push(`${block.name} missing pins`)
    for (const side of ['left', 'right', 'top', 'bottom']) {
      const along = side === 'left' || side === 'right' ? height : width
      let previous = -Infinity
      for (const { coord, port } of placed
        .filter((p) => p.side === side)
        .sort((a, b) => a.coord - b.coord)) {
        if (!(coord >= 5 && coord <= along - 5 && coord - previous >= 10))
          issues.push([block.name, side, port.id, coord, previous, along].join(' '))
        previous = coord
      }
    }
    for (const inner of block.nodes) if (inner.block) check(inner.block)
  }
  for (const block of Object.values(BUILTIN_BLOCKS)) check(block)
  expect(issues).toEqual([])
})

test('each quarter turn moves wire exit directions and obstacle bounds together, including custom pin offsets', () => {
  const turns = [Position.Left, Position.Top, Position.Right, Position.Bottom]
  for (const [i, expected] of turns.entries()) {
    const rotation = i * 90
    const box = symbolBounds(5, 9, 80, 44, rotation)
    expect(box).toEqual(i % 2 ? { x: 23, y: -9, w: 44, h: 80 } : { x: 5, y: 9, w: 80, h: 44 })
    const handle = pinPlacement(Position.Left, 80, 44, rotation, 8)
    expect(handle.position).toBe(expected)
    expect(handle.style).toMatchObject({ left: 0, top: 8 })
  }
  expect(pinPlacement(Position.Bottom, 80, 44, -90, undefined, { x: 33, y: 41 })).toMatchObject({
    position: Position.Right,
    style: { left: 33, top: 41 },
  })
  for (const part of CATALOG_PARTS) {
    const { terminals, width, height } = userPartDisplay(part)
    for (const t of terminals) {
      const handle = pinPlacement(t.position, width, height, 180, t.offset, t.at)
      expect(handle.position).not.toBe(t.position)
      const { top, left } = handle.style
      expect(top === 0 || top === height || left === 0 || left === width).toBe(true)
    }
  }
})

test('dense package names remain available at their actual numbered pads', () => {
  const fpga = CATALOG_PARTS.find((p) => p.id === 'catalog_ice40up5k_sg48')
  if (!fpga) throw new Error('Missing FPGA')
  const html = renderToStaticMarkup(createElement(UserPartGlyph, { part: fpga }))
  for (const pin of fpga.pins)
    if (pin.side === 'top' || pin.side === 'bottom')
      expect(html).toContain(`<title>${pin.name}</title>${pin.pad}</text>`)
})

test('the canvas can show a real value for every electrical primitive with defaults', () => {
  const names = new Set([
    ...DRAWABLE_PART_IDS,
    'power_source',
    'switch_spst_toggle',
    'switch_spst_momentary',
    'switch_spdt',
    'potentiometer',
    'fuse',
    'relay',
  ])
  for (const name of names) {
    const parameters = defaultParameters(name)
    if (!hasTerminalDefinition(name) || !terminalsOf(name, parameters).length || name === 'ground')
      continue
    const label = primaryValue(name, parameters)
    expect(label, name).toBeTruthy()
    expect(label, name).not.toMatch(/NaN|undefined|∞/)
  }
  expect(
    primaryValue('transistor_mosfet_pmos', defaultParameters('transistor_mosfet_pmos')),
  ).toContain('-2.50 V')
  expect(primaryValue('alternator', defaultParameters('alternator'))).toBe('60.0 Hz')
  const scalar = (amount: number) => ({ value: { kind: 'scalar', amount, unit: 'volt' } })
  expect(
    primaryValue('power_source', { nominal_voltage: scalar(-2), ac_amplitude: scalar(4) }),
  ).toContain('check frequency · -2 V DC')
})
