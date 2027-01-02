import type { World } from '../cross-fk-validator.ts'
import { fuseIsIntact, switchIsClosed } from '../dc-solver.ts'
import { readEnumParam } from '../instance-params.ts'
import type { RelayState } from '../relay.ts'
import type { TimedContact } from '../transient-solver.ts'
import { netComponentOf } from '../world-components.ts'

type ReferenceMode =
  | { mode: 'dc'; relayStates: ReadonlyMap<string, RelayState> }
  | { mode: 'ac' }
  | { mode: 'transient'; initial: boolean; contacts: ReadonlyMap<string, TimedContact[]> }

/** Two probes need a shared voltage reference. Coupling transfers signals
 * across a transformer without tying the windings' common-mode voltages.
 * AC has already replaced switches, fuses and relays with the active links. */
export function voltageGroup(world: World, state: ReferenceMode) {
  return netComponentOf(world, (part) => {
    const nets = (...terminals: string[]) =>
      (part.connects ?? []).filter((c) => terminals.includes(c.terminal)).map((c) => c.net)
    const def = part.definition
    if (state.mode === 'transient') {
      const links = state.contacts.get(part.id)
      if (links)
        return links.filter((link) => link.ohms !== 'open').map((link) => nets(link.from, link.to))
      if (state.initial && ['inductor', 'electromagnet', 'dc_motor'].includes(def)) return []
    }
    if (def === 'transformer' || def === 'transformer_center_tapped')
      return [nets('primary_a', 'primary_b', 'primary_ct'), nets('secondary_a', 'secondary_b')]
    if (def === 'reference_port' || def === 'vccs') return []
    if (def === 'cccs') return [nets('control_positive', 'control_negative')]
    if (state.mode === 'dc') {
      if (def === 'capacitor' || (def === 'fuse' && !fuseIsIntact(part))) return []
      if (
        (def === 'switch_spst_toggle' || def === 'switch_spst_momentary') &&
        !switchIsClosed(part)
      )
        return []
      if (def === 'switch_spdt')
        return [
          nets('common', readEnumParam(part, 'position') === 'throw_b' ? 'throw_b' : 'throw_a'),
        ]
      if (def === 'relay') {
        const on = state.relayStates.get(part.id) === 'energized'
        return [nets('coil_a', 'coil_b'), nets('common', on ? 'normally_open' : 'normally_closed')]
      }
    }
  })
}
