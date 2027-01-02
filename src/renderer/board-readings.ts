import { dcRan, type Solution } from '../dc-solver.ts'
import { terminalKey } from '../runtime-contracts.ts'
import type { PadBox } from './pcb-board.ts'

type Pin = NonNullable<PadBox['pin']>

/** Sum signed wire ends at the package boundary, before taking a magnitude or RMS.
 * A solver branch is positive from terminal_a to terminal_b. */
export function pinCurrent(pin: Pin, branch: (wireId: string) => number | undefined) {
  if (!pin.wires.length) return undefined
  let sum = 0
  for (const wire of pin.wires) {
    const value = branch(wire.instance)
    if (value === undefined || !Number.isFinite(value)) return undefined
    sum += wire.terminal === 'terminal_a' ? -value : value
  }
  return sum
}

export type BoardReadings = {
  netCurrents: Map<string, number>
  padCurrents: Map<string, number>
  netVolts: Map<string, number>
  padVolts: Map<string, number>
  missingCurrent: Set<string>
  missingVoltage: Set<string>
}

export type PadReading = { voltageV: number | undefined; currentA: number | undefined }

/** Use only measured pins. Missing data on one pin makes the net's coverage incomplete. */
export function boardReadings(
  pads: readonly PadBox[],
  solution: Pick<Solution, 'status' | 'terminalCurrents' | 'branches'>,
  terminalVolts: ReadonlyMap<string, number>,
  pending: boolean,
  // null means that the requested AC analysis was unavailable. Never substitute DC.
  ac: ReadonlyMap<string, number> | null | undefined,
  cablePads?: ReadonlyMap<string, PadReading>,
): BoardReadings {
  const netCurrents = new Map<string, number>()
  const padCurrents = new Map<string, number>()
  const netVolts = new Map<string, number>()
  const padVolts = new Map<string, number>()
  const missingVoltage = new Set<string>()
  const missingCurrent = new Set<string>()
  const available = !pending && dcRan(solution.status)
  function localReading(pin: Pin): PadReading {
    const key = terminalKey(pin.partId, pin.terminal)
    let volts: number | undefined
    for (const wire of pin.wires) {
      const value = terminalVolts.get(terminalKey(wire.instance, wire.terminal))
      if (Number.isFinite(value)) {
        volts = value
        break
      }
    }
    volts ??= terminalVolts.get(key)
    const amps =
      ac !== undefined
        ? ac?.get(key)
        : (pinCurrent(pin, (id) => solution.branches.get(id)) ??
          solution.terminalCurrents?.get(pin.partId)?.get(pin.terminal))
    return { voltageV: volts, currentA: amps }
  }
  for (const { net, pad, pin } of pads) {
    // A cable can energize an isolated pad without creating a local wire
    // or changing the net identities used by the board's saved routing.
    const isolated = net.startsWith('unconnected:')
    const cable = cablePads?.get(pad)
    if (isolated && !cable) continue
    const reading = isolated ? cable : pin && localReading(pin)
    if (!reading || !available) {
      missingCurrent.add(net)
      missingVoltage.add(net)
      continue
    }
    const { voltageV: volts, currentA: amps } = reading
    if (volts !== undefined && Number.isFinite(volts)) {
      padVolts.set(pad, volts)
      if (!netVolts.has(net)) netVolts.set(net, volts)
    } else missingVoltage.add(net)
    if (amps !== undefined && Number.isFinite(amps)) {
      padCurrents.set(pad, Math.abs(amps))
      netCurrents.set(net, Math.max(netCurrents.get(net) ?? 0, Math.abs(amps)))
    } else missingCurrent.add(net)
  }
  return { netCurrents, padCurrents, netVolts, padVolts, missingCurrent, missingVoltage }
}
