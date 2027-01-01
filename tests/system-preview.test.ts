import type { Node } from '@xyflow/react'
import { expect, test } from 'vitest'
import { circuitFileToFlow } from '../src/renderer/circuit-flow.ts'
import {
  fuseIntact,
  type Parameters,
  relayEnergized,
  spdtOnA,
  switchClosed,
} from '../src/renderer/part-defaults.ts'
import { demoSystem } from '../src/renderer/system-demo.ts'
import { motorSystem } from '../src/renderer/system-motor-demo.ts'
import { previewBounds, previewNodes, previewParts } from '../src/renderer/system-preview.tsx'
import { type SystemFrame, systemPartKey } from '../src/renderer/system-simulation.ts'

test('board view distinguishes a live source and passive input sharing the same schematic part ID', () => {
  const design = motorSystem()
  for (const board of design.boards) {
    const data = circuitFileToFlow(board.circuit)
    if (!data.ok) throw new Error(data.reason)
    const parts = previewNodes(board, data.nodes)
    expect(parts.find((n) => n.id === 'V1')?.type).toBe(
      board.id === 'supply' ? 'device' : 'inputHeader',
    )
    expect(data.nodes.find((n) => n.id === 'V1')?.type).toBe('device')
  }
})
test('fit includes rotated dimensions, caption and bends outside the component area', () => {
  const board = demoSystem().boards[0]
  const wire = board?.circuit.wires[0]
  if (!wire || !board) throw new Error('missing wire')
  wire.waypoints = [{ id: 'w', x: 280, y: -90 }]
  const part = {
    id: 'P',
    position: { x: 0, y: 0 },
    data: { rotation: 90 },
    measured: { width: 80, height: 44 },
  }
  const bounds = previewBounds(board, [part])
  expect(bounds.y).toBeLessThan(-90)
  expect(bounds.width + bounds.x).toBeGreaterThan(280)
  expect(bounds.height + bounds.y).toBeGreaterThan(62 + 16)
  expect(bounds.x).toBeCloseTo(12)
})

test('replay moves symbols and lights only the LED on the selected board, leaving the drawing unchanged', () => {
  const nodes: Node[] = [
    'switch_spst_toggle',
    'switch_spst_momentary',
    'switch_spdt',
    'fuse',
    'relay',
    'led',
  ].map((definition) => ({
    id: definition,
    data: { definition, rotation: 270 },
    position: { x: 10, y: 10 },
  }))
  const original = structuredClone(nodes)
  const frame: SystemFrame = {
    timeMs: 1,
    boardWatts: new Map(),
    pinVolts: new Map(),
    supplyWatts: new Map(),
    cables: new Map(),
    parts: new Map(
      nodes.map((n) => [
        systemPartKey('board', n.id),
        { on: ['switch_spdt', 'relay', 'led'].includes(n.id), terminalVolts: new Map() },
      ]),
    ),
  }
  const { parts, health } = previewParts(nodes, 'board', frame, 'relay')
  const params = (id: string) =>
    parts.find((n) => n.id === id)?.data.parameters as Parameters | undefined
  expect(parts.filter((p) => p.selected).map((p) => p.id)).toEqual(['relay'])
  expect(parts.every((p) => p.data.rotation === 270)).toBe(true)
  expect(switchClosed(params('switch_spst_toggle'))).toBe(false)
  expect(switchClosed(params('switch_spst_momentary'))).toBe(false)
  expect(spdtOnA(params('switch_spdt'))).toBe(false)
  expect(fuseIntact(params('fuse'))).toBe(false)
  expect(relayEnergized(params('relay'))).toBe(true)
  expect(health.get('led')?.lit).toBe(true)
  expect(previewParts(nodes, 'other', frame, '').health.size).toBe(0)
  expect(nodes).toEqual(original)
})
