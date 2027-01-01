import { serializeCircuit } from './circuit-file.ts'
import { EXTERNAL_HEADER } from './footprint-assignment.ts'
import { defaultParameters } from './part-defaults.ts'
import { defaultAssembly, inspectAssembly } from './system-assembly.ts'
import { availablePins, newSystemBoard } from './system-boards.ts'
import type { Endpoint, SystemBoard, SystemDesign } from './system-model.ts'

const param = (amount: number, unit: string) => ({
  value: { kind: 'scalar' as const, amount, unit },
})
const part = (
  id: string,
  definition: string,
  x: number,
  y: number,
  parameters = {},
  header = false,
) => ({
  id,
  position: { x, y },
  data: {
    definition,
    label: id,
    parameters: { ...defaultParameters(definition), ...parameters },
    ...(header ? { footprintId: EXTERNAL_HEADER } : {}),
  },
})
const pos = 'terminal_positive',
  neg = 'terminal_negative',
  a = 'terminal_a',
  b = 'terminal_b',
  ref = 'reference_terminal'
type Connection = [string, string, string, string]
function board(
  design: SystemDesign,
  id: string,
  name: string,
  x: number,
  y: number,
  parts: ReturnType<typeof part>[],
  connections: Connection[],
) {
  const links: Connection[] = [['V1', neg, 'G', ref], ...connections]
  const file = serializeCircuit(
    [
      part('V1', 'power_source', 80, 200, {
        nominal_voltage: param(5, 'volt'),
        internal_resistance: param(0.15, 'ohm'),
      }),
      ...parts,
      part('G', 'ground', 80, 510),
    ],
    links.map(([source, sourceHandle, target, targetHandle], i) => ({
      id: `w${i}`,
      source,
      sourceHandle,
      target,
      targetHandle,
    })),
  )
  const result = newSystemBoard(file, name, design, id)
  result.x = x
  result.y = y
  design.boards.push(result)
  return result
}
function port(
  board: SystemBoard,
  partId: string,
  terminal: string,
  label: string,
  role: 'input' | 'output' | 'supply',
) {
  const pad = availablePins(board).find((p) => p.partId === partId && p.terminal === terminal)
  if (!pad) throw new Error(`Missing example pad ${partId}`)
  const id = `J${board.connectors.length + 1}`
  board.connectors.push({
    id,
    name: id,
    kind: 'terminal',
    pins: [{ ...pad, id: '1', role, label, required: true }],
  })
  return { boardId: board.id, connectorId: id, pinId: '1' }
}
const pin = (board: SystemBoard, pinId = '1') => ({ boardId: board.id, connectorId: 'J1', pinId })

/** All editable values represent example design choices. The external switch
 * drives the motor header. A separate divider returns the temperature signal. */
export function motorSystem(): SystemDesign {
  const design: SystemDesign = { boards: [], cables: [] }
  const supply = board(design, 'supply', '5 V supply', 20, 20, [], [])
  const hub = supply.connectors[0]
  if (hub) hub.kind = 'terminal'
  const controller = board(
    design,
    'controller',
    'Controller',
    440,
    65,
    [
      part('S1', 'switch_spst_toggle', 320, 120, {}, true),
      part('R1', 'resistor', 550, 120, { resistance: param(330, 'ohm') }),
      part('D1', 'led', 760, 260),
      part('R2', 'resistor', 360, 370, { resistance: param(100000, 'ohm') }),
    ],
    [
      ['V1', pos, 'S1', 'terminal_in'],
      ['S1', 'terminal_out', 'R1', a],
      ['R1', b, 'D1', 'anode'],
      ['D1', 'cathode', 'G', ref],
      ['R2', b, 'G', ref],
    ],
  )
  const motor = board(
    design,
    'drive',
    'Motor driver',
    800,
    162,
    [part('M1', 'dc_motor', 570, 240, {}, true), part('D2', 'diode_silicon_rectifier', 320, 240)],
    [
      ['V1', pos, 'M1', pos],
      ['M1', neg, 'G', ref],
      ['M1', pos, 'D2', 'cathode'],
      ['D2', 'anode', 'M1', neg],
    ],
  )
  const sensor = board(
    design,
    'sensor',
    'Temperature sensor',
    20,
    241,
    [
      part('T1', 'thermistor', 310, 130),
      part('R3', 'resistor', 550, 270, { resistance: param(10000, 'ohm') }),
    ],
    [
      ['V1', pos, 'T1', a],
      ['T1', b, 'R3', a],
      ['R3', b, 'G', ref],
    ],
  )
  const connect = (id: string, name: string, from: Endpoint, to: Endpoint) => {
    design.cables.push({
      id,
      name,
      from,
      to,
      lengthM: 0.3,
      gaugeAwg: 22,
      kind: 'wire',
      contactOhm: 0.01,
    })
  }
  connect('power', 'Controller feed', pin(supply), pin(controller))
  connect('control-return', 'Controller return', pin(supply, '2'), pin(controller, '2'))
  connect('drive', 'Switched feed', port(controller, 'R1', a, 'Motor +', 'supply'), pin(motor))
  connect('drive-return', 'Motor return', pin(supply, '2'), pin(motor, '2'))
  connect('sense-feed', 'Sensor feed', pin(supply), pin(sensor))
  connect('sense-return', 'Sensor return', pin(supply, '2'), pin(sensor, '2'))
  connect(
    'signal',
    'Temperature signal',
    port(sensor, 'R3', a, 'Sense', 'output'),
    port(controller, 'R2', a, 'Sense', 'input'),
  )
  design.assembly = defaultAssembly(design)
  const layout = design.assembly
  layout.routes = inspectAssembly(design, layout).paths.map(({ cable, start, end }) => ({
    cableId: cable.id,
    bends: [start, end].map((p) => ({ ...p, z: layout.enclosure.z - 3 })),
  }))
  design.scenarios = [
    {
      id: 'start',
      name: 'Start, load and stop',
      durationMs: 400,
      steps: 400,
      events: [
        { kind: 'switch', boardId: 'controller', partId: 'S1', atMs: 0, untilMs: 20, value: 0 },
        { kind: 'torque', boardId: 'drive', partId: 'M1', atMs: 180, untilMs: 300, value: 0.005 },
        { kind: 'switch', boardId: 'controller', partId: 'S1', atMs: 320, value: 0 },
      ],
      checks: [
        {
          mode: 'range',
          channel: ['current', 'drive'],
          startMs: 2,
          endMs: 15,
          min: -0.001,
          max: 0.001,
        },
        {
          mode: 'rise',
          channel: ['rpm', 'drive', 'M1'],
          threshold: 1000,
          startMs: 0,
          endMs: 180,
          min: 20,
          max: 140,
        },
        {
          mode: 'range',
          channel: ['pin', 'controller', 'J3', '1'],
          startMs: 150,
          endMs: 180,
          min: 2,
          max: 2.6,
        },
        {
          mode: 'range',
          channel: ['current', 'drive'],
          startMs: 335,
          endMs: 400,
          min: -0.01,
          max: -0.001,
        },
      ],
    },
  ]
  return design
}
