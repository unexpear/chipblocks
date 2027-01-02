import { expect, test } from 'vitest'
import { deserializeCircuit, serializeCircuit, systemFile } from '../src/renderer/circuit-file.ts'
import { defaultParameters } from '../src/renderer/part-defaults.ts'
import { acTargets, systemAcResponse } from '../src/renderer/system-ac.ts'
import { availablePins } from '../src/renderer/system-boards.ts'
import { differential, readChannel, scopeCsv } from '../src/renderer/system-measurements.ts'
import { endpointKey, type SystemBoard } from '../src/renderer/system-model.ts'
import type { Channel } from '../src/renderer/system-scenario-data.ts'
import { exercise, newScenario } from '../src/renderer/system-scenarios.ts'
import { solveSystem } from '../src/renderer/system-solve.ts'
import { passiveSystem, scalar } from './system-simulation-fixtures.ts'

function header(board: SystemBoard, partId: string, id: string) {
  const pins = availablePins(board).filter((p) => p.partId === partId)
  expect(pins).toHaveLength(2)
  return {
    id,
    name: id,
    kind: 'header' as const,
    pins: pins.map((pin, i) => ({
      ...pin,
      id: String(i + 1),
      label: pin.terminal,
      role: 'passive' as const,
      required: true,
    })),
  }
}

// Resistors on separate boards expose both sides to the instruments. Each
// connects to the same board, but only the primary has a path to ground.
function transformerSystem() {
  const { design, load } = passiveSystem()
  const supply = design.boards[0]
  if (!supply) throw new Error('Missing supply')
  const parts = [
    ['V1', 'power_source'],
    ['XF', 'transformer'],
    ['RL', 'resistor'],
    ['G', 'ground'],
  ] as const
  const wires = [
    ['V1', 'terminal_positive', 'XF', 'primary_a'],
    ['XF', 'primary_b', 'G', 'reference_terminal'],
    ['V1', 'terminal_negative', 'G', 'reference_terminal'],
    ['XF', 'secondary_a', 'RL', 'terminal_a'],
    ['RL', 'terminal_b', 'XF', 'secondary_b'],
  ] as const
  supply.circuit = serializeCircuit(
    parts.map(([id, definition], i) => ({
      id,
      position: { x: i * 100, y: 0 },
      data: {
        definition,
        label: id,
        parameters: {
          ...defaultParameters(definition),
          ...(id === 'V1'
            ? {
                nominal_voltage: scalar(0, 'volt'),
                ac_amplitude: scalar(1, 'volt'),
                frequency: scalar(60, 'hertz'),
              }
            : {}),
        },
      },
    })),
    wires.map(([source, sourceHandle, target, targetHandle], i) => ({
      id: `w${i}`,
      source,
      sourceHandle,
      target,
      targetHandle,
    })),
  )
  supply.connectors = [header(supply, 'RL', 'J1'), header(supply, 'V1', 'J2')]
  load.connectors = [header(load, 'R1', 'J1')]
  const primaryLoad = { ...structuredClone(load), id: 'primaryload', name: 'Primary resistor' }
  design.boards.push(primaryLoad)
  design.cables.push(
    ...design.cables.map((c) => ({
      ...c,
      id: `primary${c.id}`,
      from: { ...c.from, connectorId: 'J2' },
      to: { ...c.to, boardId: primaryLoad.id },
    })),
  )
  const saved = deserializeCircuit(JSON.stringify(systemFile(design)))
  if (!saved.ok || !saved.file.system) throw new Error('Missing transformer system')
  return saved.file.system
}

const secondary: Channel = ['pin', 'indicator', 'J1', '1']
const other: Channel = ['pin', 'indicator', 'J1', '2']
const primary: Channel = ['pin', 'supply', 'J2', '2']
const sim = { ...newScenario('t', 'Isolated'), durationMs: 10, steps: 20 }

test('only differential readings within a winding are defined until a real reference joins them', () => {
  const design = transformerSystem()
  const { run, channels } = exercise(design, sim)
  expect(run.status).toBe('solved')
  const frame = run.frames[4]
  if (!frame) throw new Error('Missing sample')
  expect(readChannel(frame, secondary)).toBeUndefined()
  expect(readChannel(frame, primary)).toBeTypeOf('number')
  expect(differential(run, frame, secondary, primary)).toBeUndefined()
  expect(scopeCsv(run, channels, [secondary, primary]).split('\r\n')[5]).toMatch(/^2,,[^,]+,$/)
  const within = differential(run, frame, secondary, other)
  expect(Math.abs(within ?? 0)).toBeGreaterThan(0.1)
  expect(differential(run, frame, other, secondary)).toBeCloseTo(-(within ?? NaN))
  expect(
    exercise(design, {
      ...sim,
      checks: [{ mode: 'range', channel: secondary, startMs: 0, endMs: 10, min: -10, max: 10 }],
    }).checks[0]?.pass,
  ).toBe(false)
  design.boards[0]?.circuit.wires.push({
    id: 'reference',
    source: 'XF',
    sourceHandle: 'secondary_b',
    target: 'G',
    targetHandle: 'reference_terminal',
  })
  const grounded = exercise(design, sim).run
  const connected = grounded.frames[4]
  if (!connected) throw new Error('Missing grounded sample')
  expect(differential(grounded, connected, secondary, primary)).toBeTypeOf('number')
})

test('AC accepts a voltage across an isolated secondary, but rejects a probe on each winding', () => {
  const design = transformerSystem()
  const source = acTargets(design).sources[0]?.key
  if (!source) throw new Error('Missing AC driver')
  const selection = {
    source,
    startHz: 1,
    stopHz: 1000,
    count: 6,
    positive: endpointKey({ boardId: 'indicator', connectorId: 'J1', pinId: '1' }),
    negative: endpointKey({ boardId: 'indicator', connectorId: 'J1', pinId: '2' }),
  }
  const local = systemAcResponse(design, selection)
  expect(local.points, local.error).toHaveLength(6)
  const split = systemAcResponse(design, {
    ...selection,
    negative: endpointKey({ boardId: 'supply', connectorId: 'J2', pinId: '2' }),
  })
  expect(split.points).toHaveLength(0)
  expect(split.error).toMatch(/shared voltage reference/)
})

test('DC cannot approve a numerically solved floating secondary', () => {
  const design = transformerSystem()
  const source = design.boards[0]?.circuit.nodes.find((n) => n.id === 'V1')
  if (!source?.parameters) throw new Error('Missing DC source')
  delete source.parameters.ac_amplitude
  const solved = solveSystem(design)
  expect(solved.status).not.toBe('solved')
  expect(
    solved.pinVolts.has(endpointKey({ boardId: 'indicator', connectorId: 'J1', pinId: '1' })),
  ).toBe(false)
})
