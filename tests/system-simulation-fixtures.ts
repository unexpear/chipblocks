import { serializeCircuit } from '../src/renderer/circuit-file.ts'
import { EXTERNAL_HEADER } from '../src/renderer/footprint-assignment.ts'
import { defaultParameters } from '../src/renderer/part-defaults.ts'
import { availablePins } from '../src/renderer/system-boards.ts'
import { demoSystem } from '../src/renderer/system-demo.ts'

export const scalar = (amount: number, unit: string) => ({
  value: { kind: 'scalar' as const, amount, unit },
})

export function passiveSystem(
  definition = 'resistor',
  parameters: Record<string, ReturnType<typeof scalar>> = { resistance: scalar(100, 'ohm') },
) {
  const design = demoSystem()
  const [supply, load] = design.boards
  const [feed, ground] = design.cables
  const source = supply?.circuit.nodes.find((n) => n.id === 'V1')
  const positive = load?.connectors[0]?.pins[0],
    negative = load?.connectors[0]?.pins[1]
  if (!load || !source || !feed || !ground || !positive || !negative)
    throw new Error('Missing example parts')
  source.parameters = { ...source.parameters, internal_resistance: scalar(1, 'ohm') }
  const part = load.circuit.nodes.find((n) => n.id === 'R1')
  if (!part) throw new Error('Missing resistor')
  part.definition = definition
  if (definition === 'dc_motor') part.footprintId = EXTERNAL_HEADER
  part.parameters = parameters
  load.circuit.nodes = [part]
  load.circuit.wires = []
  const pins = availablePins(load)
  Object.assign(
    positive,
    pins.find((p) => p.terminal === 'terminal_a' || p.terminal === 'terminal_positive'),
  )
  Object.assign(
    negative,
    pins.find((p) => p.terminal === 'terminal_b' || p.terminal === 'terminal_negative'),
  )
  return { design, source, load, feed, ground, part }
}

export function switchedSystem(definition: 'relay' | 'fuse' | 'switch_spdt') {
  const design = demoSystem()
  const load = design.boards[1]
  if (!load) throw new Error('Missing example load')
  const parts = [
    ['V1', 'power_source'],
    ['G', 'ground'],
    ['K', definition],
    ['R1', 'resistor'],
  ] as const
  const connections = [
    ['V1', 'terminal_negative', 'G', 'reference_terminal'],
    ['V1', 'terminal_positive', 'K', definition === 'fuse' ? 'terminal_a' : 'common'],
    [
      'K',
      definition === 'fuse' ? 'terminal_b' : definition === 'relay' ? 'normally_open' : 'throw_b',
      'R1',
      'terminal_a',
    ],
    ['R1', 'terminal_b', 'G', 'reference_terminal'],
    ...(definition === 'relay'
      ? [
          ['V1', 'terminal_positive', 'K', 'coil_a'],
          ['K', 'coil_b', 'G', 'reference_terminal'],
        ]
      : []),
  ]
  load.circuit = serializeCircuit(
    parts.map(([id, def], i) => ({
      id,
      position: { x: 180 * i, y: 120 },
      data: {
        label: id,
        definition: def,
        parameters: {
          ...defaultParameters(def),
          ...(def === 'power_source'
            ? { nominal_voltage: scalar(5, 'volt') }
            : def === 'resistor'
              ? { resistance: scalar(100, 'ohm') }
              : {}),
        },
      },
    })),
    connections.map(([source, sourceHandle, target, targetHandle], i) => ({
      id: `w${i}`,
      source: source ?? '',
      sourceHandle: sourceHandle ?? '',
      target: target ?? '',
      targetHandle: targetHandle ?? '',
    })),
  )
  return design
}
