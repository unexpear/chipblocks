import { dcRan, type Solution } from '../dc-solver.ts'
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

/** Use only measured pins. Missing data on one pin makes the net's coverage incomplete. */
export function boardReadings(
  pads: readonly PadBox[],
  solution: Pick<Solution, 'status' | 'terminalCurrents' | 'branches'>,
  terminalVolts: ReadonlyMap<string, number>,
  pending: boolean,
  // null means that the requested AC analysis was unavailable. Never substitute DC.
  ac: ReadonlyMap<string, number> | null | undefined,
): BoardReadings {
  const netCurrents = new Map<string, number>()
  const padCurrents = new Map<string, number>()
  const netVolts = new Map<string, number>()
  const padVolts = new Map<string, number>()
  const missingVoltage = new Set<string>()
  const missingCurrent = new Set<string>()
  const available = !pending && dcRan(solution.status)
  for (const { net, pad, pin } of pads) {
    if (net.startsWith('unconnected:')) continue
    if (!pin || !available) {
      missingCurrent.add(net)
      missingVoltage.add(net)
      continue
    }
    const key = `${pin.partId}/${pin.terminal}`
    let volts: number | undefined
    for (const wire of pin.wires) {
      const value = terminalVolts.get(`${wire.instance}/${wire.terminal}`)
      if (Number.isFinite(value)) {
        volts = value
        break
      }
    }
    volts ??= terminalVolts.get(key)
    if (volts !== undefined && Number.isFinite(volts)) {
      padVolts.set(pad, volts)
      if (!netVolts.has(net)) netVolts.set(net, volts)
    } else missingVoltage.add(net)
    const amps =
      ac !== undefined
        ? ac?.get(key)
        : (pinCurrent(pin, (id) => solution.branches.get(id)) ??
          solution.terminalCurrents?.get(pin.partId)?.get(pin.terminal))
    if (amps !== undefined && Number.isFinite(amps)) {
      padCurrents.set(pad, Math.abs(amps))
      netCurrents.set(net, Math.max(netCurrents.get(net) ?? 0, Math.abs(amps)))
    } else missingCurrent.add(net)
  }
  return { netCurrents, padCurrents, netVolts, padVolts, missingCurrent, missingVoltage }
}
