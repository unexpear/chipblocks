import { serializeCircuit } from './circuit-file.ts'
import { defaultParameters } from './part-defaults.ts'
import { newSystemBoard } from './system-boards.ts'
import type { SystemDesign } from './system-model.ts'

function exampleBoard(indicator: boolean) {
  const part = (id: string, definition: string, x: number, y: number, overrides = {}) => ({
    id,
    position: { x, y },
    data: { definition, label: id, parameters: { ...defaultParameters(definition), ...overrides } },
  })
  const scalar = (amount: number, unit: string) => ({ value: { kind: 'scalar', amount, unit } })
  const wire = (
    id: string,
    source: string,
    sourceHandle: string,
    target: string,
    targetHandle: string,
  ) => ({ id, source, sourceHandle, target, targetHandle })
  return serializeCircuit(
    [
      part('V1', 'power_source', 80, 220, { nominal_voltage: scalar(5, 'volt') }),
      ...(indicator
        ? [
            part('R1', 'resistor', 340, 140, { resistance: scalar(150, 'ohm') }),
            part('D1', 'led', 560, 220),
          ]
        : []),
      part('G', 'ground', 80, 420),
    ],
    [
      ...(indicator
        ? [
            wire('w1', 'V1', 'terminal_positive', 'R1', 'terminal_a'),
            wire('w2', 'R1', 'terminal_b', 'D1', 'anode'),
            wire('w3', 'D1', 'cathode', 'G', 'reference_terminal'),
          ]
        : []),
      wire('w4', 'V1', 'terminal_negative', 'G', 'reference_terminal'),
    ],
  )
}

/** The pin current limit is an editable design target for this example. */
export function demoSystem(): SystemDesign {
  const design: SystemDesign = { boards: [], cables: [] }
  design.boards.push(newSystemBoard(exampleBoard(false), '5 V supply', design, 'supply'))
  design.boards.push(newSystemBoard(exampleBoard(true), 'LED indicator', design, 'indicator'))
  for (const board of design.boards)
    for (const pin of board.connectors.flatMap((c) => c.pins)) pin.maxCurrentA = 0.5
  for (const [id, name, pinId] of [
    ['feed', '5 V feed', '1'],
    ['return', 'Ground return', '2'],
  ] as const) {
    design.cables.push({
      id,
      name,
      kind: 'wire',
      from: { boardId: 'supply', connectorId: 'J1', pinId },
      to: { boardId: 'indicator', connectorId: 'J1', pinId },
      lengthM: 0.3,
      gaugeAwg: 22,
    })
  }
  return design
}
