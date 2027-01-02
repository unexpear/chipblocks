import { type AcPoint, acTestResponse } from '../ac-analysis.ts'
import type { Instance, World } from '../cross-fk-validator.ts'
import { fuseIsIntact } from '../dc-solver.ts'
import { resistanceAtTemperature } from '../electro-thermal.ts'
import { readEnumParam, readScalarParam } from '../instance-params.ts'
import { motorParamsFromInstance } from '../motor-model.ts'
import { type RelaySolveResult, solveWithRelays } from '../relay.ts'
import { worldWithShockleyStates } from '../shockley-diode.ts'
import { CANVAS_SOLVE_BUDGET_MS, solveDeadline } from '../solver-budget.ts'
import { terminalNet } from './system-electrical.ts'
import { endpointKey, type SystemDesign, type SystemDiagnostic } from './system-model.ts'
import { voltageGroup } from './system-reference.ts'
import { checkedSimulationWorld, systemPartKey } from './system-simulation.ts'

export type AcSelection = {
  source: string
  positive: string
  negative: string
  startHz: number
  stopHz: number
  count: number
}
export type SystemAcResult = { points: AcPoint[]; warnings: string[]; error?: string }

export function acTargets(design: SystemDesign) {
  const wired = new Set(design.cables.flatMap((c) => [endpointKey(c.from), endpointKey(c.to)]))
  const pins = design.boards.flatMap((board) =>
    board.connectors.flatMap((connector) =>
      connector.pins.flatMap((pin, index) => {
        const key = endpointKey({ boardId: board.id, connectorId: connector.id, pinId: pin.id })
        if (!wired.has(key)) return []
        return [
          {
            key,
            boardId: board.id,
            label: `${board.name} / ${connector.name} · ${index + 1} ${pin.label}`,
            role: pin.role,
          },
        ]
      }),
    ),
  )
  const sources = design.boards.flatMap((board) => {
    const inputs = new Set(
      board.connectors.flatMap((c) =>
        c.pins
          .filter((p) => p.role === 'load' && p.terminal === 'terminal_positive')
          .map((p) => p.partId),
      ),
    )
    return board.circuit.nodes.flatMap((node) =>
      node.definition === 'power_source' && !inputs.has(node.id)
        ? [
            {
              key: systemPartKey(board.id, node.id),
              boardId: board.id,
              partId: node.id,
              label: `${board.name} / ${node.id}`,
            },
          ]
        : [],
    )
  })
  return { pins, sources }
}

const scalar = (amount: number, unit: string) => ({ value: { kind: 'scalar', amount, unit } })

function remove(world: World, inst: Instance) {
  world.instances.delete(inst.id)
  for (const c of inst.connects ?? []) {
    const net = world.nets.get(c.net)
    if (net) net.members = net.members.filter((m) => m.instance !== inst.id)
  }
}

function add(
  world: World,
  id: string,
  definition: string,
  a: string,
  b: string,
  parameters: NonNullable<Instance['parameters']>,
) {
  const source = definition === 'power_source'
  const connects = [
    { of: id, net: a, terminal: source ? 'terminal_positive' : 'terminal_a' },
    { of: id, net: b, terminal: source ? 'terminal_negative' : 'terminal_b' },
  ]
  for (const c of connects) {
    if (!world.nets.has(c.net)) world.nets.set(c.net, { id: c.net, kind: 'net', members: [] })
    world.nets.get(c.net)?.members.push({ instance: id, terminal: c.terminal })
  }
  world.instances.set(id, { id, kind_ref: 'primitive_device', definition, connects, parameters })
}

function link(world: World, id: string, a: string, b: string, ohms: number) {
  if (!Number.isFinite(ohms) || ohms < 0) throw new Error(`Invalid series resistance on ${id}.`)
  add(world, id, ohms === 0 ? 'wire' : 'resistor', a, b, { resistance: scalar(ohms, 'ohm') })
}

// Eliminate speed from motor-model.ts at constant load torque. The winding
// is in series with k²/(B + sJ), equivalent to R=k²/B in parallel with
// C=J/k². The offset preserves the DC bias of the other devices.
function motorEquivalent(world: World, part: Instance, a: string, b: string) {
  const p = motorParamsFromInstance(part)
  const id = part.id
  if (
    !p?.armatureInductance ||
    p.armatureInductance < 0 ||
    !p.rotorInertia ||
    p.rotorInertia < 0 ||
    !p.motorConstant
  )
    throw new Error(
      `${id} needs winding inductance, motor constant and rotor inertia for an AC response.`,
    )
  const rotor = `ac/rotor/${id}`
  const back = p.loadTorque ? `ac/back/${id}` : b
  const k2 = p.motorConstant ** 2
  add(world, id, 'inductor', a, rotor, {
    inductance: scalar(p.armatureInductance, 'henry'),
    winding_resistance: scalar(p.armatureResistance, 'ohm'),
  })
  link(world, `ac/friction/${id}`, rotor, back, k2 / p.viscousFriction)
  add(world, `ac/inertia/${id}`, 'capacitor', rotor, back, {
    capacitance: scalar(p.rotorInertia / k2, 'farad'),
  })
  if (p.loadTorque)
    add(world, `ac/load/${id}`, 'power_source', back, b, {
      nominal_voltage: scalar((-p.motorConstant * p.loadTorque) / p.viscousFriction, 'volt'),
    })
}

function holdSwitches(world: World) {
  for (const part of [...world.instances.values()]) {
    const selector = part.definition === 'switch_spdt'
    if (!selector && !['switch_spst_toggle', 'switch_spst_momentary'].includes(part.definition))
      continue
    const from = terminalNet(part, selector ? 'common' : 'terminal_in')
    const to = terminalNet(
      part,
      selector
        ? readEnumParam(part, 'position') === 'throw_b'
          ? 'throw_b'
          : 'throw_a'
        : 'terminal_out',
    )
    if (!from || (!selector && !to)) throw new Error(`${part.id} needs its contacts wired.`)
    remove(world, part)
    if (to && (selector || readEnumParam(part, 'state') !== 'open'))
      link(world, part.id, from, to, readScalarParam(part, 'contact_resistance_closed') ?? 0)
  }
}

/** The ordinary AC solver treats wires and sources as ideal. Make their
 * series loss explicit, including cable contacts, before asking it for gain. */
function acWorld(input: World, bias: RelaySolveResult, warnings: string[]) {
  const world = worldWithShockleyStates(input, bias.shockleyStates)
  for (const part of [...world.instances.values()]) {
    const { definition, id } = part
    const resistance = resistanceAtTemperature(part, bias.temperaturesC.get(id))
    if (resistance !== undefined) {
      if (!(resistance > 0))
        throw new Error(`${id} has no usable resistance at its steady temperature.`)
      world.instances.set(id, {
        ...part,
        parameters: { ...part.parameters, resistance: scalar(resistance, 'ohm') },
      })
    }
    if (definition === 'wire' || definition === 'fuse') {
      const intact = definition === 'wire' || fuseIsIntact(part)
      const a = terminalNet(part, 'terminal_a'),
        b = terminalNet(part, 'terminal_b')
      if (!a || !b) throw new Error(`${id} needs both terminals.`)
      remove(world, part)
      if (intact)
        link(
          world,
          id,
          a,
          b,
          readScalarParam(part, definition === 'wire' ? 'resistance' : 'element_resistance') ?? 0,
        )
    } else if (definition === 'power_source' || definition === 'dc_motor') {
      const a = terminalNet(part, 'terminal_positive'),
        b = terminalNet(part, 'terminal_negative')
      if (!a || !b) throw new Error(`${id} needs both terminals.`)
      if (definition === 'dc_motor') {
        remove(world, part)
        motorEquivalent(world, part, a, b)
        warnings.push(
          `${id} uses the brushed motor equations at constant load torque. Rotor inertia and friction are included.`,
        )
        continue
      }
      const ohms = readScalarParam(part, 'internal_resistance') ?? 0
      if (ohms === 0) continue
      remove(world, part)
      const net = `ac/drive/${id}`
      add(world, id, 'power_source', net, b, {
        ...part.parameters,
        internal_resistance: scalar(0, 'ohm'),
      })
      link(world, `ac/series/${id}`, net, a, ohms)
    } else if (definition === 'relay') {
      const coilA = terminalNet(part, 'coil_a'),
        coilB = terminalNet(part, 'coil_b')
      const coil = readScalarParam(part, 'coil_resistance')
      if (!coilA || !coilB || !coil || coil <= 0)
        throw new Error(`${id} needs a wired coil with positive resistance.`)
      const common = terminalNet(part, 'common')
      const active = terminalNet(
        part,
        bias.relayStates.get(id) === 'energized' ? 'normally_open' : 'normally_closed',
      )
      remove(world, part)
      link(world, id, coilA, coilB, coil)
      if (common && active)
        link(
          world,
          `ac/relay/${id}`,
          common,
          active,
          readScalarParam(part, 'contact_resistance') ?? 0,
        )
    }
  }
  return world
}

export function systemAcResponse(design: SystemDesign, selection: AcSelection): SystemAcResult {
  const warnings: string[] = []
  const failure = (error: string): SystemAcResult => ({ points: [], warnings, error })
  try {
    const { source, positive, negative, startHz, stopHz, count } = selection
    if (
      !Number.isFinite(startHz) ||
      !Number.isFinite(stopHz) ||
      !(startHz > 0 && stopHz > startHz) ||
      !Number.isInteger(count) ||
      count < 2 ||
      count > 512
    )
      return failure('Choose positive increasing frequencies and 2 to 512 samples.')
    const deadline = solveDeadline(undefined, CANVAS_SOLVE_BUDGET_MS)
    const diagnostics: SystemDiagnostic[] = []
    const checked = checkedSimulationWorld(design, diagnostics)
    warnings.push(...diagnostics.map((d) => d.message))
    if (!checked) return failure('Resolve the wiring issues before measuring gain.')
    const { system } = checked
    const selected = acTargets(design).sources.find((s) => s.key === source)
    const model = system.boards.find((m) => m.board.id === selected?.boardId)
    const a = system.pins.get(positive),
      b = system.pins.get(negative)
    if (!selected || !model || !a || !b || a.net === b.net)
      return failure('Choose a physical source and two distinct wired pins.')
    const domain = system.domains.get(selected.boardId)
    if (
      !domain ||
      domain !== system.domains.get(a.endpoint.boardId) ||
      domain !== system.domains.get(b.endpoint.boardId)
    )
      return failure('Choose a source and two pins in the same electrical domain.')
    holdSwitches(system.world)
    const bias = solveWithRelays(system.world, { ground: system.ground, deadline })
    warnings.push(...bias.solution.warnings, ...bias.warnings)
    if (
      bias.solution.status !== 'solved' ||
      !bias.solution.converged ||
      !bias.thermalConverged ||
      !bias.relaysSettled ||
      bias.warnings.length ||
      bias.solution.warnings.length
    )
      return failure(
        'The DC bias did not settle completely. Check source offsets, temperatures and relay positions.',
      )
    const world = acWorld(system.world, bias, warnings)
    const group = voltageGroup(world, { mode: 'ac' })
    if (group(a.net) !== group(b.net))
      return failure(
        'The probes have no shared voltage reference. Choose two pins on the same side of the isolation barrier.',
      )
    const frequencies = Array.from({ length: count }, (_, i) =>
      i === 0
        ? startHz
        : i === count - 1
          ? stopHz
          : 10 **
            (Math.log10(startHz) + (i / (count - 1)) * (Math.log10(stopHz) - Math.log10(startHz))),
    )
    const response = acTestResponse(
      world,
      {
        inputSource: model.prefix + selected.partId,
        outputNet: a.net,
        referenceNet: b.net,
        temperaturesC: bias.temperaturesC,
      },
      frequencies,
      { deadline, maxUnknowns: 256 },
    )
    warnings.push(...response.warnings.filter((message) => !message.startsWith('ac/inertia/')))
    if (!response.complete || response.points.length !== count)
      return failure('Sweep incomplete. Check the model notes or try fewer samples.')
    if (response.points.some((p) => !Number.isFinite(p.gainDb)))
      return failure(
        'Zero transfer has no finite decibel value or phase. Check the probes and signal path.',
      )
    return { points: response.points, warnings }
  } catch (error) {
    return failure(error instanceof Error ? error.message : 'Could not evaluate this circuit.')
  }
}

export function acCsv(points: AcPoint[]) {
  return [
    'Frequency (Hz),Gain (V/V),Gain (dB),Phase (deg)',
    ...points.map((p) => [p.frequencyHz, p.gain, p.gainDb, p.phaseDeg].join(',')),
    '',
  ].join('\r\n')
}
