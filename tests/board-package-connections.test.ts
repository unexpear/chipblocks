import type { Edge, Node } from '@xyflow/react'
import { afterEach, expect, test } from 'vitest'
import type { BlockData } from '../src/renderer/blocks.ts'
import { AND_BLOCK, INVERTER_BLOCK } from '../src/renderer/builtin-blocks.ts'
import { chipPinsFromBlock } from '../src/renderer/chip-footprint.ts'
import {
  type BoardPart,
  computeRatsnest,
  deriveBoard,
  offBoardPins,
  padForBoardPart,
  terminalForBoardPad,
  unplacedParts,
} from '../src/renderer/pcb-board.ts'
import { routeBoard } from '../src/renderer/pcb-route.ts'
import { canvasWorld } from '../src/renderer/pipeline/canvas-world.ts'
import { userPartFromBlock } from '../src/renderer/user-part-draft.ts'
import { registerUserPart, setUserParts } from '../src/renderer/user-parts.ts'

afterEach(() => setUserParts([]))

const part = (id: string, definition: string, data: Node['data'] = {}): Node => ({
  id,
  position: { x: 0, y: 0 },
  data: { definition, ...data },
})
const wire = (
  id: string,
  source: string,
  sourceHandle: string,
  target: string,
  targetHandle: string,
): Edge => ({
  id,
  source,
  sourceHandle,
  target,
  targetHandle,
})

function layout(nodes: Node[], edges: Edge[]) {
  const basic = nodes.map((n) => ({ id: n.id, definition: String(n.data.definition) }))
  const parts: BoardPart[] = basic.map((p, i) => {
    const block = nodes[i]?.data.block as BlockData | undefined
    return block ? { ...p, chipPins: chipPinsFromBlock(block) } : p
  })
  const board = deriveBoard(parts)
  const { world } = canvasWorld(nodes, edges)
  const rats = computeRatsnest(world, board)
  const pad = (name: string) => rats.padBoxes.find((p) => p.pad === name)
  return {
    board,
    world,
    rats,
    parts,
    pad,
    skipped: unplacedParts(basic, edges, board),
    missing: offBoardPins(basic, edges, board),
  }
}

test('an inverter routes from its package output even after flattening for simulation', () => {
  const { board, world, rats, parts, pad, skipped, missing } = layout(
    [part('U1', 'block', { block: INVERTER_BLOCK }), part('R1', 'resistor')],
    [wire('signal', 'U1', 'out', 'R1', 'terminal_a')],
  )
  expect(world.instances.has('U1')).toBe(false)
  expect(skipped).toEqual([])
  expect(missing).toBe(0)
  const placed = board.placements[0]
  const gate = parts[0]
  if (!placed || !gate) throw new Error('Missing gate')
  expect(padForBoardPart(gate, 'out', placed.footprintId)).toBe('3')
  expect(terminalForBoardPad(placed, 'block', '3')).toBe('out')
  expect(pad('U1/3')?.pin).toEqual({
    partId: 'U1',
    terminal: 'out',
    wires: [{ instance: 'wire_signal', terminal: 'terminal_a' }],
  })
  const net = world.instances.get('wire_signal')?.connects?.[0]?.net
  expect(net).toBeDefined()
  expect(pad('U1/3')?.net).toBe(net)
  expect(pad('R1/1')?.net).toBe(net)
  expect(pad('U1/1')?.pin).toBeUndefined()
  expect(pad('U1/1')?.net).toBe('unconnected:U1/1')
  expect(rats.airwires).toHaveLength(1)
  const routing = routeBoard(rats)
  expect(routing.unrouted).toEqual([])
  expect(routing.traces.some((t) => t.net === net)).toBe(true)
})

test('nested library gates retain package pin order, named rails, junctions and shared ground', () => {
  const result = userPartFromBlock('Custom gate', 'U', AND_BLOCK)
  if (!result.ok) throw new Error(result.error)
  const pins = result.part.pins.map((pin, i) => ({
    ...pin,
    pad: String(result.part.pins.length - i),
  }))
  expect(registerUserPart({ ...result.part, pins })).toBe(true)
  const rail = { parameters: { net_name: { value: 'signal' } } }
  const { world, rats, pad, missing } = layout(
    [
      part('U', result.part.id),
      part('R', 'resistor'),
      part('D', 'diode'),
      part('J', 'junction'),
      part('L1', 'net_label', rail),
      part('L2', 'net_label', rail),
      part('G1', 'ground'),
      part('G2', 'ground'),
    ],
    [
      wire('a', 'J', 'tie', 'U', 'out'),
      wire('b', 'J', 'tie', 'L1', 'reference_terminal'),
      wire('c', 'L2', 'reference_terminal', 'R', 'terminal_b'),
      wire('d', 'U', 'out', 'D', 'cathode'),
      wire('e', 'U', 'gnd', 'G1', 'reference_terminal'),
      wire('f', 'G2', 'reference_terminal', 'R', 'terminal_a'),
    ],
  )
  expect(world.instances.has('U')).toBe(false)
  expect(missing).toBe(0)
  expect(rats.airwires).toHaveLength(3)
  expect(pad('U/2')?.pin).toEqual({
    partId: 'U',
    terminal: 'out',
    wires: [
      { instance: 'wire_a', terminal: 'terminal_b' },
      { instance: 'wire_d', terminal: 'terminal_a' },
    ],
  })
  expect(pad('U/2')?.net).toBe(pad('R/2')?.net)
  expect(pad('U/2')?.net).toBe(pad('D/1')?.net)
  expect(pad('U/3')?.net).toBe(pad('R/1')?.net)
  expect(pad('U/3')?.net).not.toBe(pad('U/2')?.net)
})

test('a custom model remaps the solver terminals without changing pad order or losing a spare pin', () => {
  registerUserPart({
    id: 'custom_sensor',
    name: 'Custom sensor',
    designatorPrefix: 'U',
    pins: [
      { id: 'p', name: 'A', pad: '2', side: 'left', electrical: 'passive' },
      { id: 'n', name: 'B', pad: '1', side: 'right', electrical: 'passive' },
      { id: 'extra', name: 'Extra', pad: '3', side: 'right', electrical: 'passive' },
    ],
    behavesAs: { definition: 'resistor', terminals: { terminal_a: 'p', terminal_b: 'n' } },
  })
  const { world, rats, pad, skipped } = layout(
    [part('U', 'custom_sensor'), part('R', 'resistor')],
    [wire('a', 'U', 'p', 'R', 'terminal_a'), wire('b', 'U', 'extra', 'R', 'terminal_b')],
  )
  expect(world.instances.get('U')?.definition).toBe('resistor')
  expect(world.instances.has('wire_b')).toBe(false)
  expect(skipped).toEqual([])
  expect(rats.airwires).toHaveLength(2)
  expect(pad('U/2')?.net).toBe(pad('R/1')?.net)
  expect(pad('U/3')?.net).toBe(pad('R/2')?.net)
  expect(pad('U/3')?.net).not.toBe(pad('U/2')?.net)
  expect(pad('U/1')?.pin).toBeUndefined()
  // The omitted wire starts this chain, but a later wire still supplies a real solver net.
  const chain = layout(
    [part('U', 'custom_sensor'), part('R', 'resistor'), part('D', 'diode')],
    [wire('b', 'U', 'extra', 'R', 'terminal_b'), wire('c', 'R', 'terminal_b', 'D', 'anode')],
  )
  const survivingNet = chain.world.instances.get('wire_c')?.connects?.[0]?.net
  expect(survivingNet).toBeDefined()
  expect(chain.pad('U/3')?.net).toBe(survivingNet)
  expect(chain.rats.airwires).toHaveLength(2)
})

test('two external pins on one inner terminal retain separate copper and real wire-end nets', () => {
  const block = structuredClone(INVERTER_BLOCK)
  const output = block.ports.find((port) => port.id === 'out')
  if (!output) throw new Error('Missing output')
  block.ports.push({ ...output, id: 'second', label: 'OUT2' })
  const { world, pad, rats } = layout(
    [part('U', 'block', { block }), part('R', 'resistor')],
    [wire('a', 'U', 'out', 'R', 'terminal_a'), wire('b', 'U', 'second', 'R', 'terminal_b')],
  )
  expect(world.instances.get('wire_a')?.connects?.[0]?.net).toEqual(
    world.instances.get('wire_b')?.connects?.[0]?.net,
  )
  expect(pad('U/3')?.net).toEqual(pad('R/1')?.net)
  expect(pad('U/5')?.net).toEqual(pad('R/2')?.net)
  expect(pad('U/3')?.net).not.toEqual(pad('U/5')?.net)
  expect(rats.airwires).toHaveLength(2)
  for (const airwire of rats.airwires) expect(world.nets.has(airwire.net)).toBe(true)
})

test('two pin claims cannot silently join unrelated copper onto one pad', () => {
  registerUserPart({
    id: 'duplicate',
    name: 'Duplicate',
    designatorPrefix: 'U',
    pins: [
      { id: 'a', name: 'A', pad: '1', side: 'left', electrical: 'passive' },
      { id: 'b', name: 'B', pad: '1', side: 'right', electrical: 'passive' },
    ],
  })
  const { rats, missing, skipped } = layout(
    [part('U', 'duplicate'), part('R', 'resistor')],
    [wire('first', 'U', 'a', 'R', 'terminal_a'), wire('second', 'U', 'b', 'R', 'terminal_b')],
  )
  expect(missing).toBe(2)
  expect(skipped).toMatchObject([
    { partId: 'U', reason: 'terminal-unmapped', terminals: ['a', 'b'] },
  ])
  expect(rats.airwires).toEqual([])
})

test('unknown package terminals stay visible and cannot inherit an internal pin', () => {
  const { rats, missing, skipped } = layout(
    [part('U', 'block', { block: INVERTER_BLOCK }), part('R', 'resistor')],
    [wire('broken', 'U', 'drain', 'R', 'terminal_a')],
  )
  expect(missing).toBe(1)
  expect(skipped).toMatchObject([
    { partId: 'U', reason: 'terminal-unmapped', terminals: ['drain'] },
  ])
  expect(rats.airwires).toEqual([])
})

test('silk and assembly references stay unique when a shortened id precedes a hand-named part', () => {
  const board = deriveBoard(
    ['resistor_1', 'R1', 'r1', 'r1_2'].map((id) => ({ id, definition: 'resistor' })),
  )
  expect(board.placements.map((pl) => pl.designator)).toEqual(['resistor_1', 'R1', 'r1_3', 'r1_2'])
})
