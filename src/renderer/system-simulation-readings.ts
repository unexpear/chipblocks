import type { Instance } from '../cross-fk-validator.ts'
import type { Solution } from '../dc-solver.ts'
import { detectFailures, overcurrentFuseIds } from '../failure-detector.ts'
import type { TransientPoint } from '../transient-solver.ts'
import { LIT_FLOOR_AMPS } from './health.ts'
import { cableHeat, pairedReturn } from './system-cables.ts'
import { boardSolution, type SystemWorld } from './system-electrical.ts'
import { pinDifference } from './system-measurements.ts'
import {
  endpointKey,
  type SystemAnalysis,
  type SystemDesign,
  type SystemDiagnostic,
} from './system-model.ts'
import {
  type SystemFrame,
  type SystemPartReading,
  type SystemStimulus,
  systemPartKey,
} from './system-simulation.ts'
import type { Shunt, StepState } from './system-simulation-controls.ts'

type Warn = (key: string, d: Omit<SystemDiagnostic, 'severity'>) => void

function readCables(
  design: SystemDesign,
  system: SystemWorld,
  analysis: SystemAnalysis,
  frame: SystemFrame,
  point: TransientPoint,
  state: StepState,
  warn: Warn,
) {
  const amps = new Map<string, number>()
  const add = (key: string, value: number) => amps.set(key, (amps.get(key) ?? 0) + value)
  for (const [key, pin] of system.pins) {
    const volts = point.nodes.get(pin.net)
    const group = state.floating.get(pin.net)
    if (group !== undefined) {
      if (volts !== undefined) {
        frame.isolatedPins ??= new Map()
        frame.isolatedPins.set(key, { group, volts })
      }
      const boardId = pin.endpoint.boardId
      warn(boardId, {
        code: 'floating-pins',
        boardId,
        endpoint: pin.endpoint,
        message: `${pin.pin.label} has no electrical path to its reference. Only differences within the same isolated circuit are available. Check open contacts, cable returns and winding isolation.`,
      })
      continue
    }
    if (volts !== undefined) frame.pinVolts.set(key, volts)
  }
  for (const c of design.cables) {
    const id = `cable/${c.id}`
    const reading = analysis.cables.get(c.id)
    const currentA = point.currents?.get(`${id}/terminal_a`)
    const a = endpointKey(c.from),
      b = endpointKey(c.to)
    if (!reading || currentA === undefined)
      throw new Error(`Could not measure both ends of ${c.name}.`)
    const resistanceOhm = reading.resistanceOhm + (state.extraOhms.get(id) ?? 0)
    const heat = cableHeat(c, resistanceOhm, currentA)
    const dropV = pinDifference(frame, a, b)
    if (![heat.lossW, heat.riseC ?? 0, dropV ?? 0].every(Number.isFinite))
      throw new Error(`Invalid cable readings on ${c.name}.`)
    frame.cables.set(c.id, {
      resistanceOhm,
      currentA,
      ...(dropV === undefined ? {} : { dropV }),
      ...heat,
    })
    add(a, currentA)
    add(b, -currentA)
    if (c.capacitanceF !== undefined) {
      // The clamp is upstream of the shunt. The receiving board only sees
      // the remaining current after charging the lead's capacitance.
      const cap = point.currents?.get(`cableC/${c.id}/terminal_a`)
      const other = design.cables.find((item) => item.id === c.capacitanceReturnId)
      const end = other && pairedReturn(design, c, other)
      if (!end || cap === undefined) throw new Error(`Missing capacitive return on ${c.name}.`)
      add(b, cap)
      add(endpointKey(end), -cap)
    }
    if (c.maxCurrentA !== undefined && Math.abs(currentA) > c.maxCurrentA)
      warn(id, {
        code: 'cable-overload',
        cableId: c.id,
        message: `${c.name} carries ${Math.abs(currentA).toPrecision(4)} A, over its ${c.maxCurrentA} A limit.`,
      })
  }
  for (const [key, { pin, endpoint }] of system.pins) {
    const boardId = endpoint.boardId
    const supply =
      pin.role === 'supply'
        ? frame.parts.get(systemPartKey(boardId, pin.partId))?.currentA
        : undefined
    const current = Math.max(Math.abs(supply ?? 0), Math.abs(amps.get(key) ?? 0))
    if (pin.maxCurrentA !== undefined && current > pin.maxCurrentA)
      warn(key, {
        code: 'pin-overload',
        boardId,
        endpoint,
        message: `${pin.label} carries ${current.toPrecision(4)} A, over its ${pin.maxCurrentA} A limit.`,
      })
  }
}

const incoming = [
  'terminal_positive',
  'terminal_a',
  'anode',
  'terminal_in',
  'collector',
  'drain',
  'plate',
  'common',
  'primary_a',
  'coil_a',
]
const sources = new Set(['power_source', 'generator', 'alternator', 'alternator_three_phase'])
const markers = new Set(['ground', 'light_source', 'reference_port'])

function readPart(
  part: Instance,
  id: string,
  point: TransientPoint,
  state: StepState,
  local: Solution,
) {
  const reading: SystemPartReading = { terminalVolts: new Map() }
  const connects = part.connects ?? []
  let power = 0,
    complete = connects.length > 0
  for (const { terminal, net } of connects) {
    const voltage = local.nodes.get(net)
    if (voltage !== undefined) reading.terminalVolts.set(terminal, voltage)
    const current = point.currents?.get(`${id}/${terminal}`)
    if (current === undefined || voltage === undefined) complete = false
    else power += current * voltage
  }
  const lead = incoming.find((t) => reading.terminalVolts.has(t)) ?? connects[0]?.terminal
  const amps = lead ? point.currents?.get(`${id}/${lead}`) : undefined
  if (amps !== undefined) {
    reading.currentA = amps
    local.branches.set(part.id, amps)
    if (['led', 'led_uv_algan', 'diode_laser'].includes(part.definition))
      reading.on = amps > LIT_FLOOR_AMPS
  }
  if (complete) {
    if (!Number.isFinite(power)) throw new Error(`Invalid power for ${part.id}.`)
    reading.powerW = power
  }
  const on = state.on.get(id),
    rpm = state.rpm.get(id)
  if (on !== undefined) reading.on = on
  if (rpm !== undefined && amps !== undefined) {
    if (!Number.isFinite(rpm)) throw new Error(`Invalid speed for ${part.id}.`)
    reading.rpm = rpm
  }
  return reading
}

function readBoard(
  model: SystemWorld['boards'][number],
  frame: SystemFrame,
  point: TransientPoint,
  state: StepState,
  shunts: Shunt[],
  ground: string | undefined,
  warn: Warn,
) {
  const { board, world, prefix, inputs } = model
  const boardId = board.id
  const local = boardSolution(model, {
    status: 'solved',
    iterations: 0,
    converged: true,
    ground,
    warnings: [],
    nodes: point.nodes,
    branches: new Map(),
  })
  let consumed = 0,
    delivered = 0,
    complete = true,
    hasSource = false
  for (const part of world.instances.values()) {
    const id = prefix + part.id
    const reading = readPart(part, id, point, state, local)
    if (state.floating.size)
      for (const c of part.connects ?? []) {
        const net = c.net === model.referenceAlias ? ground : prefix + c.net
        if (net && state.floating.has(net)) reading.terminalVolts.delete(c.terminal)
      }
    if (part.definition !== 'wire') frame.parts.set(systemPartKey(boardId, part.id), reading)
    if (inputs.has(part.id) || markers.has(part.definition)) continue
    if (reading.powerW === undefined) {
      complete = false
      warn(id, {
        code: 'missing-power',
        boardId,
        message: `${board.name} · ${part.id} has incomplete terminal current coverage. Board power is unavailable.`,
      })
    } else if (sources.has(part.definition)) {
      delivered -= reading.powerW
      hasSource = true
    } else consumed += reading.powerW
  }
  for (const shunt of shunts) {
    if (shunt.boardId !== boardId) continue
    const a = point.nodes.get(shunt.from),
      b = point.nodes.get(shunt.to),
      amps = point.currents?.get(`${shunt.id}/terminal_a`)
    if (a === undefined || b === undefined || amps === undefined)
      throw new Error('Could not measure the simulated short.')
    consumed += (a - b) * amps
  }
  if (!Number.isFinite(consumed) || !Number.isFinite(delivered))
    throw new Error(`Invalid power for ${board.name}.`)
  if (complete) frame.boardWatts.set(boardId, consumed)
  if (hasSource) frame.supplyWatts.set(boardId, delivered)
  for (const f of detectFailures(world, local, board.circuit.projectAmbientC)) {
    // A steady thermal prediction cannot establish temperature at an instant.
    if (f.code === 'part-overtemperature') continue
    warn(prefix + f.source, {
      code: f.code,
      boardId,
      message: `${board.name} · ${f.source} exceeds ${f.kind} (${f.measured.toPrecision(4)} vs ${f.rated} ${f.units}).`,
    })
  }
  for (const id of overcurrentFuseIds(world, local))
    warn(prefix + id, {
      code: 'fuse-overload',
      boardId,
      message: `${board.name} · ${id} exceeds rated current. The fuse opens on the next step.`,
    })
}

export function systemFrames(
  design: SystemDesign,
  system: SystemWorld,
  analysis: SystemAnalysis,
  series: TransientPoint[],
  history: StepState[],
  shunts: Shunt[],
  stimulus: SystemStimulus,
) {
  const seen = new Set<string>()
  return series.map((point, step) => {
    const state = history[step]
    if (
      !state ||
      !point.currents ||
      ![...point.nodes.values(), ...point.currents.values()].every(Number.isFinite)
    )
      throw new Error(
        'A sample has missing or non-finite readings. Check input ranges and step size.',
      )
    const timeMs = (stimulus.durationMs * step) / stimulus.steps
    const warn: Warn = (key, d) => {
      const id = JSON.stringify([d.code, key])
      if (seen.has(id)) return
      seen.add(id)
      analysis.diagnostics.push({
        ...d,
        severity: 'warning',
        message: `${timeMs.toPrecision(4)} ms · ${d.message}`,
      })
    }
    const frame: SystemFrame = {
      timeMs,
      pinVolts: new Map(),
      cables: new Map(),
      supplyWatts: new Map(),
      boardWatts: new Map(),
      parts: new Map(),
    }
    for (const model of system.boards)
      readBoard(model, frame, point, state, shunts, system.ground, warn)
    readCables(design, system, analysis, frame, point, state, warn)
    return frame
  })
}
