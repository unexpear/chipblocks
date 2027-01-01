/** @vitest-environment jsdom */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, test } from 'vitest'
import { defaultParameters, type Parameters } from '../src/renderer/part-defaults.ts'
import { SchematicHierarchy } from '../src/renderer/schematic-hierarchy.tsx'
import { type SymbolStyle, SymbolStyleContext } from '../src/renderer/symbol-style.tsx'
import { DeviceGlyph, resistorBands, terminalsOf } from '../src/renderer/symbols.tsx'

function glyph(
  definition: string,
  parameters = defaultParameters(definition),
  style: SymbolStyle = 'ieee',
) {
  const box = document.createElement('div')
  box.innerHTML = renderToStaticMarkup(
    createElement(
      SymbolStyleContext.Provider,
      { value: style },
      createElement(DeviceGlyph, { definition, parameters }),
    ),
  )
  return box
}
const scalar = (amount: number) => ({
  value: { kind: 'scalar' as const, amount, unit: 'dimensionless' },
})

test.each([
  'iec',
  'ieee',
] as const)('the %s wiper keeps its wire connection as the slider moves', (style) => {
  for (const position of [0, 0.25, 0.5, 0.75, 1]) {
    const part = glyph('potentiometer', { wiper_position: scalar(position) }, style)
    const x = 18 + 44 * position
    expect(part.querySelector('path')?.getAttribute('d')).toMatch(new RegExp(`^M40 0 V4 H${x} V`))
    expect(part.querySelector('polygon')?.getAttribute('points')).toMatch(new RegExp(`^${x},`))
  }
})

test('the gate, label and ground reach the connection points on the node edges', () => {
  expect(glyph('scr').querySelector('line[x2="40"][y2="44"]')).toBeTruthy()
  expect(glyph('ground').querySelector('line[x1="40"][y1="0"]')).toBeTruthy()
  expect(glyph('net_label').querySelector('line[x2="40"][y2="44"]')).toBeTruthy()
})

test('different nets keep their distinguishing suffix, and a blank name never implies a voltage', () => {
  const tag = (name: string) => glyph('net_label', { net_name: { value: name } })
  expect(tag('  SensorRail_A ').querySelector('title')?.textContent).toContain('SensorRail_A')
  expect(tag('SensorRail_A').querySelector('text')?.textContent).not.toBe(
    tag('SensorRail_B').querySelector('text')?.textContent,
  )
  expect(tag('  ').textContent).toContain('Unnamed')
  expect(glyph('net_label', {}).textContent).not.toContain('+5V')
})

test('a one-lead source draws the return to ground for every waveform', () => {
  for (const waveform of ['dc', 'sine', 'square', 'triangle', 'sawtooth', 'staircase']) {
    const params: Parameters = {
      terminal_count: scalar(1),
      waveform: { value: waveform },
      ac_amplitude: scalar(waveform === 'dc' ? 0 : 5),
    }
    const source = glyph('power_source', params)
    expect(terminalsOf('power_source', params)).toHaveLength(1)
    expect(source.querySelector('title')?.textContent).toContain('ground return')
    expect(source.querySelector('line[x2="80"]')).toBeNull()
    expect(
      glyph('power_source', { ...params, terminal_count: scalar(2) }).querySelector(
        'line[x2="80"]',
      ),
    ).toBeTruthy()
  }
})

test('unrepresented values and missing parameters do not show misleading resistor bands', () => {
  for (const [ohms, tolerance] of [
    [0.01, 5],
    [1e12, 5],
    [1000, 0],
    [1000, 3],
    [1040, 1],
    [1000, Number.NaN],
  ] as const) {
    expect(resistorBands(ohms, tolerance)).toEqual([])
  }
  expect(glyph('resistor', {}, 'iec').querySelectorAll('rect')).toHaveLength(1)
  expect(
    glyph('resistor', defaultParameters('resistor'), 'iec').querySelectorAll('rect'),
  ).toHaveLength(5)
})

test('hierarchy uses the actual part state, label and full electrical net name', () => {
  const ignore = () => {}
  const render = (definition: string, parameters: Parameters) =>
    renderToStaticMarkup(
      createElement(SchematicHierarchy, {
        nodes: [
          {
            id: 'part_1',
            definition,
            label: 'S1',
            parameters,
            footprintId: undefined,
            selected: false,
            blockName: undefined,
          },
        ],
        onSelect: ignore,
        onCopy: ignore,
        onDelete: ignore,
        onLocate: ignore,
      }),
    )
  expect(render('switch_spst_toggle', { state: { value: 'open' } })).toContain('SPST switch (open)')
  expect(render('power_source', { ac_amplitude: scalar(1) })).toContain('AC source')
  expect(render('switch_spst_toggle', {})).toContain('>S1<')
  expect(render('net_label', { net_name: { value: 'Long_signal_name_2' } })).toContain(
    '>Long_signal_name_2<',
  )
})

test('the same source drawing used in the hierarchy reaches every tap handle', () => {
  for (const count of [3, 4, 5, 6]) {
    const parameters = { terminal_count: scalar(count) }
    const source = glyph('power_source', parameters)
    const tips = [...source.querySelectorAll('line')].map((line) => [
      Number(line.getAttribute('x2')),
      Number(line.getAttribute('y2')),
    ])
    expect(tips).toHaveLength(count)
    for (const pin of terminalsOf('power_source', parameters)) {
      if (pin.at) expect(tips).toContainEqual([pin.at.x, pin.at.y])
    }
  }
})
