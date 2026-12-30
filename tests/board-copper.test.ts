import { expect, test } from 'vitest'
import { boardCopper } from '../src/renderer/board-copper.ts'
import { boardFabStateFromFile } from '../src/renderer/board-fab-seed.ts'
import { deserializeCircuit, serializeCircuit } from '../src/renderer/circuit-file.ts'
import type { PadBox, Ratsnest } from '../src/renderer/pcb-board.ts'
import { inspectBoardCopper } from '../src/renderer/pcb-connectivity.ts'
import { type CopperTrace, mergeUserCopper, routeBoard } from '../src/renderer/pcb-route.ts'

function pair(net: string, throughHole = false): Ratsnest {
  const padBoxes: PadBox[] = [0, 10].map((x, i) => ({
    pad: `R${i + 1}/1`,
    net,
    x: x - 0.5,
    y: -0.5,
    w: 1,
    h: 1,
    throughHole,
  }))
  return { padBoxes, airwires: [{ net, from: { x: 0, y: 0 }, to: { x: 10, y: 0 } }] }
}
const trace: CopperTrace = {
  net: 'net_1',
  netPads: ['R1/1', 'R2/1'],
  widthMm: 0.25,
  layer: 'top',
  points: [
    { x: 0, y: 0 },
    { x: 0, y: 3 },
    { x: 10, y: 3 },
    { x: 10, y: 0 },
  ],
}
test('a saved hand route follows its pads through net renumbering, without duplicating the trace', () => {
  const rats = pair('net_7')
  const saved = structuredClone(trace)
  const manual = boardCopper(rats.padBoxes, [saved], [], 2)
  expect(manual.problems).toEqual([])
  const routed = routeBoard(rats, undefined, 2, manual)
  expect(routed.traces).toEqual([{ ...trace, net: 'net_7' }])
  expect(routed.unrouted).toEqual([])
  expect(inspectBoardCopper(rats, routed).problems).toEqual([])
  expect(saved).toEqual(trace)
})
test('the same net number cannot attach a saved trace to a different pin', () => {
  const rats = pair('net_1')
  const changed = rats.padBoxes.map((box) => ({ ...box, pad: box.pad.replace('R2', 'R3') }))
  const manual = boardCopper(changed, [trace], [], 2)
  expect(manual.problems[0]).toMatch(/restore the schematic/)
  expect(manual.traces[0]?.net).not.toBe('net_1')
})
test('a disabled copper layer remains recoverable and cannot count as delivered', () => {
  const rats = pair('net_1', true)
  const inner = { ...trace, layer: 'inner1' as const }
  const hidden = boardCopper(rats.padBoxes, [inner], [], 2)
  expect(hidden.problems[0]).toContain('missing layer')
  expect(routeBoard(rats, undefined, 2, hidden).traces.map((t) => t.layer)).toEqual(['top'])
  const restored = boardCopper(rats.padBoxes, [inner], [], 4)
  expect(restored.problems).toEqual([])
  expect(routeBoard(rats, undefined, 4, restored).traces).toEqual([inner])
})
test('hand copper on a different net or under surface pads does not repair an open circuit', () => {
  const rats = pair('net_1')
  const auto = { traces: [], vias: [], unrouted: rats.airwires }
  expect(mergeUserCopper(auto, [{ ...trace, net: 'foreign' }], []).unrouted).toHaveLength(1)
  expect(
    mergeUserCopper(auto, [{ ...trace, layer: 'bottom' }], [], undefined, rats).unrouted,
  ).toHaveLength(1)
})
test('automatic routing keeps clear of hand copper on another net', () => {
  const rats = pair('net_1')
  const barrier = {
    ...trace,
    net: 'net_2',
    points: [
      { x: 5, y: -2 },
      { x: 5, y: 2 },
    ],
  }
  const route = routeBoard(rats, undefined, 2, { traces: [barrier], vias: [] })
  expect(route.traces).toContain(barrier)
  expect(route.unrouted).toHaveLength(0)
  expect(inspectBoardCopper(rats, route).problems.join(' ')).not.toMatch(/overlap/)
})

test('legacy routes bind once at load before a net number can be reused by another part', () => {
  const legacy = { ...trace }
  delete legacy.netPads
  const via = { net: legacy.net, at: { x: 5, y: 3 }, diameterMm: 0.6, drillMm: 0.3 }
  const file = { ...serializeCircuit([], []), version: 1 as const, traces: [legacy], vias: [via] }
  const original = pair(legacy.net).padBoxes
  let calls = 0
  const seeded = boardFabStateFromFile(file, () => {
    calls++
    return original
  })
  expect(calls).toBe(1)
  expect(legacy.netPads).toBeUndefined()
  expect(seeded.traces[0]?.netPads).toEqual(trace.netPads)
  expect(seeded.vias[0]?.netPads).toEqual(trace.netPads)
  const changed = original.map((p) => ({ ...p, pad: p.pad.replace('R2', 'R3') }))
  expect(boardCopper(changed, seeded.traces, seeded.vias, 2).problems).toHaveLength(2)
  const reloaded = boardFabStateFromFile(
    { ...file, version: 3, traces: seeded.traces, vias: seeded.vias },
    () => {
      throw new Error('must not rebind anchored routes')
    },
  )
  expect(boardCopper(changed, reloaded.traces, reloaded.vias, 2).problems).toHaveLength(2)
})
test('unidentified old copper survives a save without claiming a future net', () => {
  const legacy = { ...trace }
  delete legacy.netPads
  const file = { ...serializeCircuit([], []), traces: [legacy] }
  const seeded = boardFabStateFromFile(file, () => [])
  const reopened = deserializeCircuit(
    JSON.stringify({ ...file, version: 3, traces: seeded.traces }),
  )
  if (!reopened.ok) throw new Error(reopened.reason)
  const pads = pair(legacy.net).padBoxes
  const board = boardFabStateFromFile(reopened.file, () => pads)
  expect(board.traces[0]?.netPads).toEqual([])
  expect(boardCopper(pads, board.traces, [], 2).problems[0]).toMatch(/redraw/)
})
