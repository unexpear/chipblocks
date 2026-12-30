import type { Node } from '@xyflow/react'
import { expect, test } from 'vitest'
import { boardRmsTerminalCurrents } from '../src/renderer/board-ac-current.ts'
import { boardReadings, pinCurrent } from '../src/renderer/board-readings.ts'
import { VDIVIDER_BLOCK } from '../src/renderer/builtin-blocks.ts'
import { chipPinsFromBlock } from '../src/renderer/chip-footprint.ts'
import { computeRatsnest, deriveBoard, type PadBox } from '../src/renderer/pcb-board.ts'
import { canvasWorld } from '../src/renderer/pipeline/canvas-world.ts'
import { solveCanvasDispatch } from '../src/renderer/pipeline/solve-canvas.ts'

const scalar = (amount: number, unit: string) => ({ value: { kind: 'scalar', amount, unit } })
function divider(ac = false) {
  const position = { x: 0, y: 0 }
  const nodes: Node[] = [
    {
      id: 'V',
      position,
      data: {
        definition: 'power_source',
        parameters: {
          nominal_voltage: scalar(ac ? 0 : 5, 'volt'),
          ...(ac ? { ac_amplitude: scalar(10, 'volt'), frequency: scalar(1000, 'hertz') } : {}),
        },
      },
    },
    { id: 'U', position, data: { definition: 'block', block: VDIVIDER_BLOCK } },
    { id: 'G', position, data: { definition: 'ground' } },
  ]
  const edges = [
    { id: 'in', source: 'V', sourceHandle: 'terminal_positive', target: 'U', targetHandle: 'in' },
    {
      id: 'return',
      source: 'U',
      sourceHandle: 'gnd',
      target: 'V',
      targetHandle: 'terminal_negative',
    },
    {
      id: 'ground',
      source: 'G',
      sourceHandle: 'reference_terminal',
      target: 'V',
      targetHandle: 'terminal_negative',
    },
  ]
  const board = deriveBoard([
    { id: 'U', definition: 'block', chipPins: chipPinsFromBlock(VDIVIDER_BLOCK) },
    { id: 'V', definition: 'power_source' },
  ])
  const { world } = canvasWorld(nodes, edges)
  const { padBoxes: pads } = computeRatsnest(world, board)
  const solved = solveCanvasDispatch(nodes, edges, 25)
  expect(solved.solution.status).toBe('solved')
  const input = pads.find((p) => p.pin?.terminal === 'in')
  const output = pads.find((p) => p.pin?.terminal === 'gnd')
  if (!input || !output) throw new Error('Missing divider pins')
  return {
    pads,
    input,
    output,
    world,
    solution: solved.solution,
    terminalVolts: solved.terminalVolts,
  }
}
test('a packaged divider measures supply and return on the physical pins', () => {
  const { pads, input, output, solution, terminalVolts } = divider()
  const readings = boardReadings(pads, solution, terminalVolts, false, undefined)
  expect(readings.padVolts.get(input.pad)).toBeCloseTo(5, 3)
  expect(readings.padVolts.get(output.pad)).toBeCloseTo(0, 3)
  for (const pad of [input, output]) {
    expect(readings.padCurrents.get(pad.pad)).toBeCloseTo(5 / 20000, 7)
    expect(readings.netCurrents.get(pad.net)).toBeCloseTo(5 / 20000, 7)
  }
  expect(readings.missingCurrent.size).toBe(0)
  expect(readings.missingVoltage.size).toBe(0)
})
test('a block with zero DC bias still carries the RMS current of the AC supply', () => {
  const { world, pads, input, output, solution, terminalVolts } = divider(true)
  const rms = boardRmsTerminalCurrents(world, undefined, pads)
  const readings = boardReadings(pads, solution, terminalVolts, false, rms ?? null)
  for (const pad of [input, output]) {
    expect(readings.padCurrents.get(pad.pad)).toBeCloseTo(10 / Math.SQRT2 / 20000, 5)
  }
})
test('pending, failed and unavailable transient solves cannot produce fake zero readings', () => {
  const { pads, input, solution, terminalVolts } = divider()
  for (const readings of [
    boardReadings(pads, solution, terminalVolts, true, undefined),
    boardReadings(
      pads,
      { ...solution, status: 'invalid-circuit' },
      terminalVolts,
      false,
      undefined,
    ),
  ]) {
    expect(readings.padVolts.size).toBe(0)
    expect(readings.padCurrents.size).toBe(0)
    expect(readings.missingVoltage.has(input.net)).toBe(true)
  }
  const noAc = boardReadings(pads, solution, terminalVolts, false, null)
  expect(noAc.padCurrents.size).toBe(0)
  expect(noAc.missingCurrent.has(input.net)).toBe(true)
})
test('a junction sums signed currents and uses the first available wire voltage', () => {
  const pin: NonNullable<PadBox['pin']> = {
    partId: 'U',
    terminal: 'in',
    wires: [
      { instance: 'a', terminal: 'terminal_a' },
      { instance: 'b', terminal: 'terminal_b' },
    ],
  }
  const pad = { pad: 'U/1', pin, net: 'supply', x: 0, y: 0, w: 1, h: 1, throughHole: false }
  const branches = new Map([
    ['a', 1],
    ['b', 1],
  ])
  const volts = new Map([
    ['b/terminal_b', 4],
    ['U/in', 3],
  ])
  const readings = boardReadings([pad], { status: 'solved', branches }, volts, false, undefined)
  expect(readings.padCurrents.get('U/1')).toBe(0)
  expect(readings.padVolts.get('U/1')).toBe(4)
  expect(readings.missingCurrent.size).toBe(0)
  branches.delete('a')
  expect(pinCurrent(pin, (id) => branches.get(id))).toBeUndefined()
})
