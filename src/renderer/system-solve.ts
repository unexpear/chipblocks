/** One DC operating point across all boards and all cable conductors. */
import type { World } from '../cross-fk-validator.ts'
import type { Solution } from '../dc-solver.ts'
import { detectFailures, overcurrentFuseIds } from '../failure-detector.ts'
import { readScalarParam } from '../instance-params.ts'
import { solveWithRelays } from '../relay.ts'
import { simulationPreflight } from '../simulation-preflight.ts'
import { CANVAS_SOLVE_BUDGET_MS, solveDeadline } from '../solver-budget.ts'
import { netComponentOf } from '../world-components.ts'
import type { PadReading } from './board-readings.ts'
import { systemConnections } from './system-boards.ts'
import { cableHeat, pairedReturn, validCableOptions } from './system-cables.ts'
import { boardSolution, type SystemWorld, systemWorld, terminalNet } from './system-electrical.ts'
import {
  endpointKey,
  type PinRole,
  type SystemAnalysis,
  type SystemDesign,
} from './system-model.ts'
import { voltageGroup } from './system-reference.ts'
import { WIRE_GAUGES, wireResistance } from './wire-length.ts'

export type BoardOperatingPoint = {
  world: World
  solution: Solution
  cablePads: Map<string, PadReading>
}

export type SystemOperatingPoint = {
  analysis: SystemAnalysis
  boards: Map<string, BoardOperatingPoint>
}

// The DC engine can legitimately omit these branches (a capacitor, an open
// switch, a relay with only its inactive contact wired, or a blown fuse).
const mayBeOpen = new Set([
  'ground',
  'capacitor',
  'reference_port',
  'relay',
  'fuse',
  'switch_spdt',
  'switch_spst_toggle',
  'switch_spst_momentary',
])

export function checkCables(design: SystemDesign, analysis: SystemAnalysis) {
  for (const cable of design.cables) {
    const gauge = WIRE_GAUGES.find((g) => g.awg === cable.gaugeAwg)
    if (
      !gauge ||
      !Number.isFinite(cable.lengthM) ||
      cable.lengthM < 0.001 ||
      cable.lengthM > 10000
    ) {
      analysis.diagnostics.push({
        severity: 'error',
        code: 'cable-geometry',
        message: `${cable.name} needs a supported wire gauge and length from 0.001 to 10000 m.`,
        cableId: cable.id,
      })
      continue
    }
    if (!validCableOptions(cable)) {
      analysis.diagnostics.push({
        severity: 'error',
        code: 'cable-model',
        cableId: cable.id,
        message: `${cable.name} needs finite nonnegative contact resistance and positive ratings, inductance, capacitance and thermal resistance when set.`,
      })
      continue
    }
    const other = design.cables.find((c) => c.id === cable.capacitanceReturnId)
    if (cable.capacitanceF !== undefined && (!other || !pairedReturn(design, cable, other)))
      analysis.diagnostics.push({
        severity: 'error',
        code: 'cable-return',
        cableId: cable.id,
        message: `${cable.name} needs a return conductor between these boards for its capacitance.`,
      })
    analysis.cables.set(cable.id, {
      resistanceOhm:
        wireResistance(cable.lengthM, undefined, gauge.areaM2) + (cable.contactOhm ?? 0),
    })
  }
}

/** Check the whole conductive path. A passive jumper cannot hide a reversed
 * connection, a second driver, or a 5 V feed to a 3.3 V load. */
export function checkRails(design: SystemDesign, system: SystemWorld, analysis: SystemAnalysis) {
  const { world, pins, ground } = system
  const { diagnostics } = analysis
  const group = netComponentOf(world, 'wires')
  const reference = ground && group(ground)
  const nets = new Map<string, { roles: PinRole[]; volts: Set<number>; cableId: string }>()
  const cableFor = new Map<string, string>()
  const railLabels = new Map<string, string>()
  for (const c of design.cables) {
    cableFor.set(endpointKey(c.from), c.id)
    cableFor.set(endpointKey(c.to), c.id)
  }
  // An optional power header still sets the board's input contract when
  // another pad on the same copper rail takes the cable. Keep these checks
  // local to validation so the unwired pin never acquires a probe or current.
  const checkedPins = new Map(pins)
  const cableOnRail = new Map<string, string>()
  for (const [key, { net }] of pins) {
    const cableId = cableFor.get(key)
    if (cableId) cableOnRail.set(group(net), cableId)
  }
  for (const { board, inputs, world, prefix, referenceAlias } of system.boards) {
    for (const connector of board.connectors) {
      for (const pin of connector.pins) {
        if (pin.role !== 'load' || !inputs.has(pin.partId) || pin.terminal !== 'terminal_positive')
          continue
        const endpoint = { boardId: board.id, connectorId: connector.id, pinId: pin.id }
        const key = endpointKey(endpoint)
        if (checkedPins.has(key)) continue
        const source = world.instances.get(pin.partId)
        const local = source && terminalNet(source, pin.terminal)
        if (!local) continue
        const net = local === referenceAlias && ground ? ground : prefix + local
        const cableId = cableOnRail.get(group(net))
        if (!cableId) continue
        checkedPins.set(key, { endpoint, pin, net })
        cableFor.set(key, cableId)
      }
    }
  }
  const models = new Map(system.boards.map((b) => [b.board.id, b]))
  const missingGround = new Set<string>()
  for (const [key, { endpoint, pin, net }] of checkedPins) {
    const boardId = endpoint.boardId
    const model = models.get(boardId)
    const cableId = cableFor.get(key)
    if (!model || !cableId) continue
    const context = { boardId, endpoint, cableId, severity: 'error' as const }
    const name = `${model.board.name} · ${pin.label}`
    const root = group(net)
    if (pin.domain) {
      const railId = JSON.stringify([system.domains.get(boardId), root])
      const label = railLabels.get(railId)
      if (label && label !== pin.domain)
        diagnostics.push({
          ...context,
          code: 'domain-mismatch',
          message: `${name} joins ${pin.domain} to ${label}. Keep separately named rails and returns isolated or correct the pin domains.`,
        })
      else railLabels.set(railId, pin.domain)
    }
    const rail = nets.get(root) ?? { roles: [] as PinRole[], volts: new Set<number>(), cableId }
    nets.set(root, rail)
    rail.roles.push(pin.role)
    if (pin.voltageV !== undefined) rail.volts.add(pin.voltageV)
    let returnNet = pin.role === 'return' ? net : undefined
    const part = model.world.instances.get(pin.partId)
    if (part?.definition === 'power_source') {
      const negative = terminalNet(part, 'terminal_negative')
      if ((pin.role === 'supply' || pin.role === 'load') && pin.terminal === 'terminal_positive') {
        const positive = terminalNet(part, 'terminal_positive')
        if (model.inputs.has(part.id)) {
          // The standalone source disappears from the combined matrix, but
          // its nominal voltage still states what this board expects. A
          // revision can change it without changing any physical pin IDs.
          const expected = readScalarParam(part, 'nominal_voltage')
          if (expected === undefined)
            diagnostics.push({
              ...context,
              code: 'missing-input-voltage',
              message: `${name} needs a nominal DC voltage on the board input source.`,
            })
          else rail.volts.add(expected)
          if (positive && model.world.nets.get(positive)?.members.length === 1)
            diagnostics.push({
              ...context,
              code: 'unconnected-load',
              message: `${name} has no connection to its board circuit.`,
            })
        }
        returnNet = negative === model.referenceAlias ? ground : negative && model.prefix + negative
        if (!negative) missingGround.add(boardId)
      } else if (
        (pin.role === 'return' && pin.terminal === 'terminal_positive') ||
        ((pin.role === 'supply' || pin.role === 'load') && pin.terminal === 'terminal_negative')
      )
        diagnostics.push({
          ...context,
          code: 'reversed-power',
          message: `${name} is assigned to the wrong source terminal.`,
        })
    }
    if (returnNet && group(returnNet) !== reference) missingGround.add(boardId)
  }
  // Connector labels alone cannot tell whether a passive jumper brings
  // another live source onto a rail. Count physical drivers as well.
  const sources = new Map<string, number>()
  // Series parts can sit between a supply and the header. The common
  // return must never make an unrelated source look like a feed.
  const feed = netComponentOf(world, 'all', (net) => group(net) !== reference)
  const supplied = new Set<string>()
  for (const part of world.instances.values()) {
    if (part.definition !== 'power_source') continue
    const positive = terminalNet(part, 'terminal_positive')
    const negative = terminalNet(part, 'terminal_negative')
    if (!positive) continue
    const root = group(positive)
    sources.set(root, (sources.get(root) ?? 0) + 1)
    if (root !== reference) supplied.add(feed(positive))
    const voltage = readScalarParam(part, 'nominal_voltage')
    if (voltage !== undefined && negative && group(negative) === reference)
      nets.get(root)?.volts.add(voltage)
  }
  for (const { board, world, prefix, referenceAlias } of system.boards) {
    const local = [...world.nets.values()].find((n) => n.type === 'ground')
    if (local && !referenceAlias && group(prefix + local.id) !== reference)
      missingGround.add(board.id)
    if (missingGround.has(board.id))
      diagnostics.push({
        severity: 'error',
        boardId: board.id,
        code: 'missing-return',
        message: `${board.name} needs a return wire to the ground of its connected group.`,
      })
  }
  for (const [root, { roles, volts, cableId }] of nets) {
    const cable = design.cables.find((c) => c.id === cableId)
    const name = cable?.name ?? cableId
    const context = { severity: 'error' as const, cableId }
    const drivers = roles.filter((r) => r === 'supply' || r === 'output')
    const power = roles.includes('supply') || roles.includes('load')
    const signal = roles.includes('input') || roles.includes('output')
    if (root === reference) volts.add(0)
    if ((roles.includes('return') || root === reference) && (power || signal))
      diagnostics.push({
        ...context,
        code: 'reversed-power',
        message: `${name} connects a power or signal pin to a return. Check polarity.`,
      })
    else if (
      drivers.length > 1 ||
      (sources.get(root) ?? 0) > 1 ||
      (power && signal) ||
      (!drivers.length && signal && !roles.includes('passive'))
    )
      diagnostics.push({
        ...context,
        code: 'incompatible-direction',
        message: `${name} has incompatible pins (${roles.join(', ')}). Connect supply to load or output to input.`,
      })
    else if (roles.includes('load') && !supplied.has(feed(root)))
      diagnostics.push({
        ...context,
        code: 'missing-supply',
        message: `${name} has a load with no power source. Connect a supply to this rail.`,
      })
    if (volts.size > 1)
      diagnostics.push({
        ...context,
        code: 'voltage-mismatch',
        message: `${name} joins incompatible nominal voltages (${[...volts].join(' V, ')} V).`,
      })
  }
}

function readOperatingPoint(
  design: SystemDesign,
  system: SystemWorld,
  result: SystemOperatingPoint,
  solved: ReturnType<typeof solveWithRelays>,
) {
  const { solution, temperaturesC } = solved
  const { analysis, boards } = result
  const { diagnostics } = analysis
  const amps = new Map<string, number>()
  const group = voltageGroup(system.world, { mode: 'dc', relayStates: solved.relayStates })
  const reference = system.ground && group(system.ground)
  for (const [key, { net, endpoint, pin }] of system.pins) {
    if (group(net) !== reference) {
      diagnostics.push({
        severity: 'error',
        code: 'floating-pins',
        boardId: endpoint.boardId,
        endpoint,
        message: `${pin.label} has no DC path to the voltage reference. Check the return and open contacts.`,
      })
      continue
    }
    const voltage = solution.nodes.get(net)
    if (voltage !== undefined && Number.isFinite(voltage)) analysis.pinVolts.set(key, voltage)
  }
  for (const cable of design.cables) {
    const reading = analysis.cables.get(cable.id)
    const a = endpointKey(cable.from)
    const b = endpointKey(cable.to)
    const from = analysis.pinVolts.get(a)
    const to = analysis.pinVolts.get(b)
    const current = solution.branches.get(`cable/${cable.id}`)
    if (
      !reading ||
      from === undefined ||
      to === undefined ||
      current === undefined ||
      !Number.isFinite(current)
    ) {
      diagnostics.push({
        severity: 'error',
        code: 'missing-reading',
        cableId: cable.id,
        message: `${cable.name} has no complete DC solution.`,
      })
      continue
    }
    reading.currentA = current
    reading.dropV = from - to
    const heat = cableHeat(cable, reading.resistanceOhm, current)
    if (!Number.isFinite(heat.lossW) || (heat.riseC !== undefined && !Number.isFinite(heat.riseC)))
      diagnostics.push({
        severity: 'error',
        code: 'cable-heat',
        cableId: cable.id,
        message: `${cable.name} has an invalid heat calculation. Check resistance and current.`,
      })
    else Object.assign(reading, heat)
    if (cable.maxCurrentA !== undefined && Math.abs(current) > cable.maxCurrentA)
      diagnostics.push({
        severity: 'error',
        code: 'cable-overload',
        cableId: cable.id,
        message: `${cable.name} carries ${Math.abs(current).toPrecision(4)} A, above its ${cable.maxCurrentA} A rating. Check the load or select a higher-rated wire.`,
      })
    amps.set(a, (amps.get(a) ?? 0) + current)
    amps.set(b, (amps.get(b) ?? 0) - current)
  }

  for (const model of system.boards) {
    const { board, world, prefix, inputs } = model
    const boardId = board.id
    const local = boardSolution(model, solution)
    boards.set(boardId, { world, solution: local, cablePads: new Map() })
    const temperatures = new Map<string, number>()
    for (const part of world.instances.values()) {
      const temp = temperaturesC.get(prefix + part.id)
      if (temp !== undefined) temperatures.set(part.id, temp)
      if (part.definition !== 'power_source' || inputs.has(part.id)) continue
      const positive = local.nodes.get(terminalNet(part, 'terminal_positive') ?? '')
      const negative = local.nodes.get(terminalNet(part, 'terminal_negative') ?? '')
      const current = local.branches.get(part.id)
      // The solver's positive branch current ENTERS the + terminal.
      const watts =
        positive !== undefined && negative !== undefined && current !== undefined
          ? -(positive - negative) * current
          : undefined
      if (watts === undefined || !Number.isFinite(watts))
        diagnostics.push({
          severity: 'error',
          boardId,
          code: 'missing-supply',
          message: `${board.name} · ${part.id} has no solved source power.`,
        })
      else analysis.supplyWatts.set(boardId, (analysis.supplyWatts.get(boardId) ?? 0) + watts)
    }
    for (const failure of detectFailures(world, local, board.circuit.projectAmbientC, temperatures))
      diagnostics.push({
        severity: failure.severity,
        boardId,
        code: failure.code,
        message: `${board.name} · ${failure.source} exceeds ${failure.kind} (${failure.measured.toPrecision(4)} vs ${failure.rated} ${failure.units}).`,
      })
    for (const id of overcurrentFuseIds(world, local))
      diagnostics.push({
        severity: 'error',
        boardId,
        code: 'fuse-overload',
        message: `${board.name} · fuse ${id} exceeds its rated current.`,
      })
  }
  for (const [key, { pin, endpoint }] of system.pins) {
    const boardId = endpoint.boardId
    const point = boards.get(boardId)
    point?.cablePads.set(`${pin.partId}/${pin.pad}`, {
      voltageV: analysis.pinVolts.get(key),
      currentA: amps.get(key),
    })
    if (pin.maxCurrentA === undefined) continue
    // A shared terminal can feed several cables, and the source can also
    // power local parts. Check both the pin current and total source load.
    const sourceCurrent =
      pin.role === 'supply' && point?.world.instances.get(pin.partId)?.definition === 'power_source'
        ? point.solution.branches.get(pin.partId)
        : undefined
    const current = Math.max(Math.abs(amps.get(key) ?? 0), Math.abs(sourceCurrent ?? 0))
    if (current > pin.maxCurrentA)
      diagnostics.push({
        severity: 'error',
        boardId,
        endpoint,
        code: pin.role === 'supply' ? 'supply-overload' : 'pin-overload',
        message: `${pin.label} carries ${current.toPrecision(4)} A, above the ${pin.maxCurrentA} A rating.`,
      })
  }
}

function emptyPoint(): SystemOperatingPoint {
  return {
    analysis: {
      status: 'invalid',
      diagnostics: [],
      cables: new Map(),
      pinVolts: new Map(),
      supplyWatts: new Map(),
    },
    boards: new Map(),
  }
}

function calculatePoint(design: SystemDesign): SystemOperatingPoint {
  const result = emptyPoint()
  const { analysis } = result
  const diagnostics = systemConnections(design)
  analysis.diagnostics = diagnostics
  checkCables(design, analysis)
  const system = systemWorld(design, analysis)
  checkRails(design, system, analysis)
  for (const { code, severity, message } of simulationPreflight(system.world))
    diagnostics.push({ code, severity, message })
  if (diagnostics.some((d) => d.severity === 'error') || !system.ground) return result
  analysis.status = 'incomplete'
  for (const { world, board } of system.boards)
    for (const part of world.instances.values())
      if (part.definition === 'power_source' && readScalarParam(part, 'ac_amplitude'))
        diagnostics.push({
          severity: 'error',
          code: 'unsupported-ac',
          boardId: board.id,
          message: `${board.name} · ${part.id} has an AC component. The system solve supports DC sources only.`,
        })
  if (diagnostics.some((d) => d.severity === 'error')) return result
  const solved = solveWithRelays(system.world, {
    ground: system.ground,
    deadline: solveDeadline(undefined, CANVAS_SOLVE_BUDGET_MS),
  })
  const { solution } = solved
  for (const message of new Set([...solution.warnings, ...solved.warnings]))
    diagnostics.push({ severity: 'error', code: 'partial-model', message })
  if (
    solution.status !== 'solved' ||
    !solution.converged ||
    !solved.thermalConverged ||
    !solved.relaysSettled
  ) {
    diagnostics.push({
      severity: 'error',
      code: 'system-dc',
      message: `No complete steady DC operating point (${solution.status === 'solved' ? 'thermal or switching state did not settle' : solution.status}).`,
    })
    return result
  }
  // A supported device can still be skipped when its terminals or model
  // parameters are incomplete. Do not certify a partial operating point.
  for (const part of system.world.instances.values()) {
    const value = solution.branches.get(part.id)
    if (value === undefined && mayBeOpen.has(part.definition)) continue
    if (!Number.isFinite(value))
      diagnostics.push({
        severity: 'error',
        code: 'partial-model',
        message: `${part.id} (${part.definition}) has no solved DC branch current. Check the connected terminals and device model.`,
      })
  }
  if (diagnostics.some((d) => d.severity === 'error')) return result
  readOperatingPoint(design, system, result, solved)
  analysis.status = diagnostics.some((d) => d.severity === 'error') ? 'invalid' : 'solved'
  return result
}

/** Older board files can contain malformed device parameters or wire handles.
 * Keep the system workspace editable when a board cannot be evaluated. Never
 * expose the partially computed readings to the workspace or export checks. */
export function systemOperatingPoint(design: SystemDesign): SystemOperatingPoint {
  try {
    return calculatePoint(design)
  } catch (error) {
    const result = emptyPoint()
    result.analysis.diagnostics.push({
      severity: 'error',
      code: 'invalid-board-model',
      message:
        `Cannot evaluate the board models. Check part parameters and wire terminals. ${error instanceof Error ? error.message : ''}`.trim(),
    })
    return result
  }
}

export function solveSystem(design: SystemDesign): SystemAnalysis {
  return systemOperatingPoint(design).analysis
}
