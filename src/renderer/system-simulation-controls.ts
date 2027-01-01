import type { Instance, World } from '../cross-fk-validator.ts'
import { fuseIsIntact, relayCoilEnergized } from '../dc-solver.ts'
import { relayContactState } from '../failure-detector.ts'
import { readEnumParam, readScalarParam } from '../instance-params.ts'
import type { TimedContact, TransientOptions } from '../transient-solver.ts'
import { netComponentOf } from '../world-components.ts'
import { type SystemWorld, terminalNet } from './system-electrical.ts'
import type { SystemEvent, SystemStimulus } from './system-simulation.ts'

type Scheduled = { id: string; start: number; end: number; event: SystemEvent }
export type StepState = {
  on: Map<string, boolean>
  rpm: Map<string, number>
  extraOhms: Map<string, number>
  floating: ReadonlySet<string>
}
export type Shunt = { boardId: string; id: string; from: string; to: string }

export function supportsPartEvent(kind: SystemEvent['kind'], definition: string) {
  switch (kind) {
    case 'switch':
      return ['switch_spst_toggle', 'switch_spst_momentary', 'switch_spdt'].includes(definition)
    case 'load':
      return definition === 'resistor'
    case 'torque':
      return definition === 'dc_motor'
    case 'fuse':
      return definition === 'fuse'
    case 'short':
      return !['ground', 'light_source', 'reference_port'].includes(definition)
    case 'failed':
      return ![
        'ground',
        'light_source',
        'reference_port',
        'relay',
        'switch_spdt',
        'inductor',
        'electromagnet',
        'dc_motor',
      ].includes(definition)
    case 'open':
    case 'contact':
    case 'missing':
      return false
    default:
      return definition === 'power_source'
  }
}

function target(system: SystemWorld, event: SystemEvent) {
  if (event.cableId !== undefined) {
    const cable = system.world.instances.get(`cable/${event.cableId}`)
    if (!cable) throw new Error(`The cable ${event.cableId} is missing. Choose a new target.`)
    if (cable.definition === 'inductor' && event.kind !== 'contact')
      throw new Error(
        `Opening an inductive cable (${event.cableId}) would require an arc or energy discharge model. This fault is unavailable.`,
      )
    return cable.id
  }
  const model = system.boards.find((m) => m.board.id === event.boardId)
  const part = event.partId && model?.world.instances.get(event.partId)
  if (!model || !part)
    throw new Error(`The component ${event.partId} is missing. Choose a new target.`)
  const id = model.prefix + part.id
  const label = `${model.board.name} · ${part.id}`
  const def = part.definition
  if (!supportsPartEvent(event.kind, def))
    throw new Error(
      `${label} (${def}) cannot accept a ${event.kind} event. Check the selected part.`,
    )
  if (event.kind === 'short' || event.kind === 'failed') {
    if (part.connects?.length !== 2)
      throw new Error(`${label} needs two wired terminals for a ${event.kind} event.`)
    if (event.kind === 'short') return `shunt/${id}`
  }
  if (model.inputs.has(part.id))
    throw new Error(`${label} is a passive power input in this system. Target its supply or cable.`)
  return id
}

function schedule(system: SystemWorld, { durationMs, steps, events }: SystemStimulus) {
  // A change takes effect at the first sampled instant on or after it.
  const index = (ms: number) =>
    ms === 0 ? 0 : Math.max(1, Math.ceil((ms / durationMs) * steps - 1e-10))
  const planned: Scheduled[] = []
  for (const event of events) {
    const id = target(system, event)
    const start = index(event.atMs)
    const end = event.untilMs === undefined ? steps + 1 : index(event.untilMs)
    if (start >= end)
      throw new Error(
        `The ${event.kind} event at ${event.atMs} ms falls between samples. Increase the step count.`,
      )
    if (
      planned.some(
        (other) =>
          other.id === id &&
          event.atMs < (other.event.untilMs ?? Infinity) &&
          other.event.atMs < (event.untilMs ?? Infinity),
      )
    )
      throw new Error(`Overlapping events on ${id}. End the first event before starting another.`)
    planned.push({ id, start, end, event })
  }
  return planned
}

function addLink(world: World, id: string, from: string, to: string) {
  const connects = [
    { of: id, net: from, terminal: 'terminal_a' },
    { of: id, net: to, terminal: 'terminal_b' },
  ]
  for (const c of connects)
    world.nets.get(c.net)?.members.push({ instance: id, terminal: c.terminal })
  world.instances.set(id, { id, definition: 'wire', kind_ref: 'primitive_device', connects })
}

function insertShunt(system: SystemWorld, id: string, event: SystemEvent): Shunt {
  const model = system.boards.find((m) => m.board.id === event.boardId)
  const local = model?.world.instances.get(event.partId ?? '')
  if (!model || !local) throw new Error('The short needs a valid component.')
  function net(index: number) {
    const key = local?.connects?.[index]?.net
    if (!model || !key) throw new Error('Connect both leads before shorting this part.')
    return model.referenceAlias === key && system.ground ? system.ground : model.prefix + key
  }
  const from = net(0),
    to = net(1)
  if (from === to) throw new Error('The terminals already share the same net.')
  addLink(system.world, id, from, to)
  return { boardId: model.board.id, id, from, to }
}

/** Put an ideal break in series with a lead. The original part retains its
 * model and state when the break closes again. */
function insertBreak(world: World, part: Instance) {
  const lead = part.connects?.[0]
  if (!lead) throw new Error('Connect both leads before opening this part.')
  const id = `break/${part.id}`
  const net = world.nets.get(lead.net)
  if (!net) throw new Error('Missing terminal net.')
  net.members = net.members.filter((m) => m.instance !== part.id || m.terminal !== lead.terminal)
  world.nets.set(id, { kind: 'net', id, members: [{ instance: part.id, terminal: lead.terminal }] })
  lead.net = id
  addLink(world, id, net.id, id)
  return id
}

type Advance = (
  state: StepState,
  previous: Map<string, number>,
  currents: Map<string, number>,
) => void

/** A numerical solve can return a voltage for an isolated island even
 * though only differences on that island are defined. Check connectivity
 * again whenever a branch opens or closes. At t=0 an inductor holds its
 * initial current and provides no absolute voltage reference. */
function referenceCheck(system: SystemWorld, contacts: Map<string, TimedContact[]>) {
  const { world, ground } = system
  let previous = ''
  let floating = new Set<string>()
  const links = [...contacts.values()].flat()
  return (initial: boolean) => {
    const position = [initial, ...links.map((link) => link.ohms === 'open')].map(Number).join('')
    if (previous === position) return floating
    previous = position
    const instances = new Map<string, Instance>()
    for (const part of world.instances.values()) {
      const controlled = contacts.get(part.id)
      if (controlled) {
        for (const link of controlled) {
          if (link.ohms === 'open') continue
          const connects =
            part.connects?.filter((c) => c.terminal === link.from || c.terminal === link.to) ?? []
          instances.set(JSON.stringify([part.id, link.from, link.to]), { ...part, connects })
        }
      } else if (!initial || !['inductor', 'electromagnet', 'dc_motor'].includes(part.definition))
        instances.set(part.id, part)
    }
    const group = netComponentOf({ ...world, instances }, 'all')
    const reference = ground && group(ground)
    floating = new Set([...world.nets.keys()].filter((key) => group(key) !== reference))
    return floating
  }
}

export function prepareStimulus(system: SystemWorld, stimulus: SystemStimulus) {
  const { world } = system
  const planned = schedule(system, stimulus)
  const contacts = new Map<string, TimedContact[]>()
  const shunts: Shunt[] = []
  const active = new Map<string, SystemEvent>()
  const history: StepState[] = []
  const advance: Advance[] = []
  const branch = (
    id: string,
    from = 'terminal_a',
    to = 'terminal_b',
    ohms: TimedContact['ohms'] = 'open',
  ) => {
    const contact: TimedContact = { from, to, ohms }
    const branches = contacts.get(id) ?? []
    branches.push(contact)
    contacts.set(id, branches)
    return contact
  }
  const winding = new Map<string, number>()
  for (const id of new Set(planned.map((p) => p.id))) {
    const event = planned.find((p) => p.id === id)?.event
    if (!event) continue
    if (event.kind === 'short') {
      shunts.push(insertShunt(system, id, event))
      const link = branch(id)
      advance.push(() => {
        link.ohms = active.get(id)?.value ?? 'open'
      })
      continue
    }
    const part = world.instances.get(id)
    if (!part) throw new Error(`Missing target ${id}.`)
    if (event.cableId !== undefined) {
      const inductive = part.definition === 'inductor'
      const ohms = readScalarParam(part, inductive ? 'winding_resistance' : 'resistance')
      if (ohms === undefined) throw new Error('Missing cable resistance.')
      const link = inductive ? undefined : branch(id)
      advance.push((state) => {
        const change = active.get(id)
        const extra = change?.value ?? 0
        if (extra) state.extraOhms.set(id, extra)
        if (link) link.ohms = change && change.kind !== 'contact' ? 'open' : ohms + extra
        else winding.set(id, ohms + extra)
      })
    } else if (part.definition === 'resistor') {
      const ohms = readScalarParam(part, 'resistance')
      if (!ohms || ohms <= 0) throw new Error(`${part.id} needs a positive resistance.`)
      const link = branch(id)
      advance.push(() => {
        const change = active.get(id)
        link.ohms = change?.kind === 'failed' ? 'open' : (change?.value ?? ohms)
      })
    } else if (
      !['fuse', 'switch_spst_toggle', 'switch_spst_momentary'].includes(part.definition) &&
      planned.some((p) => p.id === id && p.event.kind === 'failed')
    ) {
      const link = branch(insertBreak(world, part))
      advance.push(() => {
        link.ohms = active.get(id)?.kind === 'failed' ? 'open' : 0
      })
    }
  }
  for (const part of world.instances.values()) {
    const { id, definition } = part
    if (definition === 'fuse') {
      const link = branch(id)
      const rated = readScalarParam(part, 'rated_current')
      const ohms = readScalarParam(part, 'element_resistance') ?? 0
      let intact = fuseIsIntact(part)
      advance.push((state, _, currents) => {
        if (rated && rated > 0 && Math.abs(currents.get(`${id}/terminal_a`) ?? 0) > rated)
          intact = false
        const closed = intact && !active.has(id)
        state.on.set(id, closed)
        link.ohms = closed ? ohms : 'open'
      })
    } else if (definition === 'switch_spst_toggle' || definition === 'switch_spst_momentary') {
      const link = branch(id, 'terminal_in', 'terminal_out')
      const initial = readEnumParam(part, 'state') !== 'open'
      advance.push((state) => {
        const change = active.get(id)
        const closed = change ? change.value === 1 : initial
        state.on.set(id, closed)
        link.ohms = closed ? (readScalarParam(part, 'contact_resistance_closed') ?? 0) : 'open'
      })
    } else if (definition === 'relay' || definition === 'switch_spdt') {
      const relay = definition === 'relay'
      const coilA = terminalNet(part, 'coil_a'),
        coilB = terminalNet(part, 'coil_b')
      let selected = relay
        ? relayCoilEnergized(part)
        : readEnumParam(part, 'position') === 'throw_b'
      if (relay) {
        const coilOhms = readScalarParam(part, 'coil_resistance')
        if (
          !coilA ||
          !coilB ||
          !coilOhms ||
          coilOhms <= 0 ||
          !(Number(readScalarParam(part, 'pull_in_voltage')) > 0)
        )
          throw new Error(
            `${id} needs a wired relay coil, positive coil resistance and pull-in voltage.`,
          )
        branch(id, 'coil_a', 'coil_b', coilOhms)
      }
      const ohms =
        readScalarParam(part, relay ? 'contact_resistance' : 'contact_resistance_closed') ?? 0
      const throws = relay ? ['normally_closed', 'normally_open'] : ['throw_a', 'throw_b']
      const links = throws.map((t) =>
        terminalNet(part, t) && terminalNet(part, 'common') ? branch(id, 'common', t) : undefined,
      )
      if (!links.some(Boolean) && !relay)
        throw new Error(`${id} needs a connected throw and common.`)
      advance.push((state, previous) => {
        const a = coilA ? previous.get(coilA) : undefined,
          b = coilB ? previous.get(coilB) : undefined
        if (relay && a !== undefined && b !== undefined)
          selected = relayContactState(part, selected, a - b)
        const on = active.get(id)?.value === undefined ? selected : active.get(id)?.value === 1
        state.on.set(id, on)
        links.forEach((link, i) => {
          if (link) link.ohms = i === Number(on) ? ohms : 'open'
        })
      })
    } else if (definition === 'dc_motor') {
      advance.push((state) => {
        state.rpm.set(id, 0)
      })
    }
  }
  const floatingNets = referenceCheck(system, contacts)
  function begin(step: number, previous: Map<string, number>, currents: Map<string, number>) {
    active.clear()
    for (const p of planned) if (p.start <= step && step < p.end) active.set(p.id, p.event)
    const state: StepState = {
      on: new Map(),
      rpm: new Map(),
      extraOhms: new Map(),
      floating: new Set(),
    }
    for (const apply of advance) apply(state, previous, currents)
    state.floating = floatingNets(step === 0)
    history.push(state)
  }
  begin(0, new Map(), new Map())
  const controls: Partial<TransientOptions> = {
    contacts,
    onStepBegin: (step, _, nodes, currents) => begin(step, nodes, currents),
    externalSourceV: (id, wave) => {
      const event = active.get(id)
      if (!event) return
      if (event.kind === 'reverse') return -wave
      if (event.kind === 'interrupt') return 0
      if (['voltage', 'signal', 'brownout'].includes(event.kind)) return event.value
    },
    ...(winding.size ? { windingOhms: (id: string) => winding.get(id) } : {}),
    motorLoadNm: (id) => active.get(id)?.value,
    onMotorSpeed: (id, omega) => history.at(-1)?.rpm.set(id, (omega * 60) / (2 * Math.PI)),
  }
  return { controls, history, shunts }
}
