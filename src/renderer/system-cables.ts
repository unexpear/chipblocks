import { readScalarParam } from '../instance-params.ts'
import type { SystemWorld } from './system-electrical.ts'
import {
  endpointKey,
  resolveEndpoint,
  type SystemCable,
  type SystemDesign,
} from './system-model.ts'

export function hasCableOptions(design: SystemDesign) {
  return (
    design.cables.some(
      (c) =>
        c.contactOhm !== undefined ||
        c.inductanceH !== undefined ||
        c.capacitanceF !== undefined ||
        c.capacitanceReturnId !== undefined ||
        c.maxCurrentA !== undefined ||
        c.thermalCPerW !== undefined,
    ) ||
    design.boards.some((b) =>
      b.connectors.some(
        (c) =>
          c.family !== undefined ||
          c.pitchMm !== undefined ||
          c.pins.some((p) => p.domain !== undefined),
      ),
    )
  )
}

export function validCableOptions(cable: Record<string, unknown>) {
  const { contactOhm, capacitanceReturnId } = cable
  return (
    (contactOhm === undefined ||
      (typeof contactOhm === 'number' && Number.isFinite(contactOhm) && contactOhm >= 0)) &&
    (capacitanceReturnId === undefined ||
      (typeof capacitanceReturnId === 'string' &&
        !!capacitanceReturnId.trim() &&
        capacitanceReturnId.length <= 1024)) &&
    [cable.inductanceH, cable.capacitanceF, cable.maxCurrentA, cable.thermalCPerW].every(
      (v) => v === undefined || (typeof v === 'number' && Number.isFinite(v) && v > 0),
    )
  )
}

/** A single thermal resistance describes this complete lead and both contacts.
 * An instantaneous loss can be reported without a temperature model. The rise
 * is the equilibrium estimate at this load, never a transient temperature. */
export function cableHeat(cable: SystemCable, resistanceOhm: number, currentA: number) {
  const lossW = currentA ** 2 * resistanceOhm
  return cable.thermalCPerW === undefined ? { lossW } : { lossW, riseC: lossW * cable.thermalCPerW }
}

export function pairedReturn(design: SystemDesign, cable: SystemCable, other: SystemCable) {
  if (cable.id === other.id) return
  const [near, far] =
    other.from.boardId === cable.from.boardId
      ? ([other.from, other.to] as const)
      : ([other.to, other.from] as const)
  if (near.boardId !== cable.from.boardId || far.boardId !== cable.to.boardId) return
  if (
    resolveEndpoint(design, near)?.pin.role !== 'return' ||
    resolveEndpoint(design, far)?.pin.role !== 'return'
  )
    return
  if (endpointKey(far) !== endpointKey(cable.to)) return far
}

const scalar = (amount: number, unit: string) => ({ value: { kind: 'scalar', amount, unit } })

/** One lumped series R+L per conductor plus optional shunt C at its To end.
 * The return is a real pin, never an assumed ideal common ground. Install
 * only on a fresh transient world, after the wire-only rail checks. */
export function installCableDynamics(system: SystemWorld, design: SystemDesign) {
  const { world, pins } = system
  for (const cable of design.cables) {
    const wire = world.instances.get(`cable/${cable.id}`)
    if (!wire) continue
    if (cable.inductanceH !== undefined) {
      const resistance = readScalarParam(wire, 'resistance')
      if (resistance === undefined) throw new Error(`${cable.name} has no series resistance.`)
      wire.definition = 'inductor'
      wire.parameters = {
        inductance: scalar(cable.inductanceH, 'henry'),
        winding_resistance: scalar(resistance, 'ohm'),
      }
    }
    if (cable.capacitanceF === undefined) continue
    const other = design.cables.find((c) => c.id === cable.capacitanceReturnId)
    const end = other && pairedReturn(design, cable, other)
    const a = pins.get(endpointKey(cable.to))
    const b = end && pins.get(endpointKey(end))
    if (!a || !b || a.net === b.net)
      throw new Error(`${cable.name} needs a distinct return for its capacitance.`)
    const id = `cableC/${cable.id}`
    const connects = [
      { of: id, net: a.net, terminal: 'terminal_a' },
      { of: id, net: b.net, terminal: 'terminal_b' },
    ]
    for (const c of connects)
      world.nets.get(c.net)?.members.push({ instance: id, terminal: c.terminal })
    world.instances.set(id, {
      id,
      kind_ref: 'primitive_device',
      definition: 'capacitor',
      connects,
      parameters: { capacitance: scalar(cable.capacitanceF, 'farad') },
    })
  }
}
