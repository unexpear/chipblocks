import { describe, expect, test } from 'vitest'
import type { Airwire, PadBox, Ratsnest } from '../src/renderer/pcb-board.ts'
import { inspectBoardCopper } from '../src/renderer/pcb-connectivity.ts'
import { type CopperTrace, routeBoard, type Via } from '../src/renderer/pcb-route.ts'

const wire: Airwire = { net: 'signal', from: { x: 0, y: 0 }, to: { x: 10, y: 0 } }
const pad = (id: string, x: number): PadBox => ({
  pad: id,
  net: wire.net,
  throughHole: false,
  x: x - 0.5,
  y: -0.5,
  w: 1,
  h: 1,
  shape: 'rect',
})
const surfacePads = [pad('U/3', 0), pad('R/1', 10)]
const trace = (
  x1: number,
  x2: number,
  layer: CopperTrace['layer'] = 'top',
  y = 0,
): CopperTrace => ({
  net: wire.net,
  points: [
    { x: x1, y },
    { x: x2, y },
  ],
  layer,
  widthMm: 0.2,
})
const via = (x: number): Via => ({ at: { x, y: 0 }, diameterMm: 0.6, drillMm: 0.3, net: wire.net })
const inspect = (traces: CopperTrace[], vias: Via[] = [], padBoxes = surfacePads) =>
  inspectBoardCopper({ airwires: [wire], padBoxes }, { traces, vias, unrouted: [] })

describe('Copper continuity across real pad and trace shapes', () => {
  test('a bottom trace under surface pads cannot substitute for two plated connections', () => {
    const copper = [trace(0, 2), trace(0, 10, 'bottom'), trace(8, 10)]
    const missingReturn = inspect(copper, [via(2)])
    expect(missingReturn.connected(wire)).toBe(false)
    expect(missingReturn.opens).toHaveLength(1)
    const complete = inspect(copper, [via(2), via(8)])
    expect(complete.connected(wire)).toBe(true)
    expect(complete.problems).toEqual([])
    const plated = surfacePads.map((p) => ({ ...p, throughHole: true }))
    expect(inspect([trace(0, 10, 'bottom')], [], plated).connected(wire)).toBe(true)
    const bare = plated.map((p) => ({ ...p, plated: false }))
    expect(inspect([trace(0, 10, 'bottom')], [], bare).connected(wire)).toBe(false)
  })
  test('same-layer copper that meets in the middle of a trace joins without a vertex there', () => {
    const branch: CopperTrace = {
      ...trace(0, 1),
      points: [
        { x: 5, y: -1 },
        { x: 5, y: 1 },
      ],
    }
    const end: CopperTrace = {
      ...trace(0, 1),
      points: [
        { x: 5, y: 1 },
        { x: 10, y: 1 },
        { x: 10, y: 0 },
      ],
    }
    const copper = [trace(0, 6), branch, end]
    expect(inspect(copper).connected(wire)).toBe(true)
    const foreign = { ...branch, net: 'unrelated' }
    const crossed = inspect([trace(0, 6), foreign, end])
    expect(crossed.connected(wire)).toBe(false)
    expect(crossed.problems.join(' ')).toMatch(/overlap/)
  })
  test('a real gap stays open even when both endpoints fall into the same 0.2 mm grid cell', () => {
    const thin = (a: number, b: number) => ({ ...trace(a, b), widthMm: 0.1 })
    expect(inspect([thin(0, 4.93), thin(5.07, 10)]).connected(wire)).toBe(false)
    expect(inspect([thin(0, 4.97), thin(5.03, 10)]).connected(wire)).toBe(true)
  })
  test('the empty corner of a circular pad cannot make a connection', () => {
    const copper = [trace(0.45, 10, 'top', 0.45)]
    expect(inspect(copper).connected(wire)).toBe(true)
    const round = surfacePads.map((p) => ({ ...p, shape: 'circle' as const }))
    expect(inspect(copper, [], round).connected(wire)).toBe(false)
  })
  test('a detached via and a trace left over from another project cannot pass on net name alone', () => {
    const stale = inspect([trace(0, 10), { ...trace(0, 10, 'top', 5), net: 'old' }], [via(20)])
    expect(stale.connected(wire)).toBe(true)
    expect(stale.problems).toHaveLength(2)
    expect(stale.problems.join(' ')).toContain('old')
    expect(stale.problems.join(' ')).toContain('signal')
  })
  test.each([
    2, 4, 6,
  ])('a complete %i-layer automatic escape route has no false opens', (layers) => {
    // A closed ring of top copper forces a change of layer near both signal pads.
    const ratsnest: Ratsnest = {
      airwires: [wire],
      padBoxes: [
        ...surfacePads,
        ...[
          { x: -3, y: -3, w: 6, h: 1 },
          { x: -3, y: 2, w: 6, h: 1 },
          { x: -3, y: -3, w: 1, h: 6 },
          { x: 2, y: -3, w: 1, h: 6 },
        ].map((bounds, i) => ({ ...pad(`wall/${i}`, 0), ...bounds, net: 'wall' })),
      ],
    }
    const routing = routeBoard(ratsnest, undefined, layers)
    expect(routing.vias.length).toBeGreaterThanOrEqual(2)
    const inspection = inspectBoardCopper(ratsnest, routing)
    expect(inspection.connected(wire)).toBe(true)
    expect(inspection.problems).toEqual([])
  })
})
