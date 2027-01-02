import { worldAtAmbient } from '../electro-thermal.ts'
import { readScalarParam } from '../instance-params.ts'
import { simulationPreflight, transientModelPreflight } from '../simulation-preflight.ts'
import { CANVAS_SOLVE_BUDGET_MS, solveDeadline } from '../solver-budget.ts'
import { solveTransient, transientRan } from '../transient-solver.ts'
import { systemConnections } from './system-boards.ts'
import { installCableDynamics } from './system-cables.ts'
import { systemWorld } from './system-electrical.ts'
import type { SystemAnalysis, SystemDesign, SystemDiagnostic } from './system-model.ts'
import { validStimulus } from './system-scenario-data.ts'
import { prepareStimulus } from './system-simulation-controls.ts'
import { systemFrames } from './system-simulation-readings.ts'
import { checkCables, checkRails } from './system-solve.ts'

export type SystemEvent = {
  kind:
    | 'open'
    | 'contact'
    | 'missing'
    | 'short'
    | 'reverse'
    | 'voltage'
    | 'signal'
    | 'brownout'
    | 'interrupt'
    | 'switch'
    | 'load'
    | 'torque'
    | 'failed'
    | 'fuse'
  atMs: number
  untilMs?: number
  boardId?: string
  partId?: string
  cableId?: string
  value?: number
}
export type SystemStimulus = { durationMs: number; steps: number; events: SystemEvent[] }
export type SystemPartReading = {
  currentA?: number
  powerW?: number
  rpm?: number
  on?: boolean
  terminalVolts: Map<string, number>
}
export type SystemFrame = Pick<SystemAnalysis, 'pinVolts' | 'cables' | 'supplyWatts'> & {
  timeMs: number
  // A solver coordinate on an isolated island is useful only for differences on that island.
  isolatedPins?: Map<string, { group: string; volts: number }>
  boardWatts: Map<string, number>
  parts: Map<string, SystemPartReading>
}
export type SystemRun = {
  status: SystemAnalysis['status']
  frames: SystemFrame[]
  diagnostics: SystemDiagnostic[]
  domains: Map<string, string>
}
export function systemPartKey(boardId: string, partId: string) {
  return JSON.stringify([boardId, partId])
}

export function checkedSimulationWorld(design: SystemDesign, diagnostics: SystemDiagnostic[]) {
  diagnostics.push(...systemConnections(design))
  const analysis: SystemAnalysis = {
    status: 'invalid',
    diagnostics,
    cables: new Map(),
    pinVolts: new Map(),
    supplyWatts: new Map(),
  }
  checkCables(design, analysis)
  const system = systemWorld(design, analysis)
  checkRails(design, system, analysis)
  for (const { code, severity, message } of simulationPreflight(system.world))
    diagnostics.push({ code, severity, message })
  if (diagnostics.some((d) => d.severity === 'error') || !system.ground) return
  installCableDynamics(system, design)
  return { system: { ...system, ground: system.ground }, analysis }
}

function simulate(
  design: SystemDesign,
  stimulus: SystemStimulus,
  run: SystemRun,
  deadline: number,
) {
  const { diagnostics } = run
  if (!validStimulus(stimulus))
    throw new Error(
      'Check the event values, targets and times. Use 2 to 2,000 steps over at most 60 seconds.',
    )
  const { durationMs, steps } = stimulus
  const duration = durationMs / 1000
  const timeStep = duration / steps
  if (!(timeStep > 0)) throw new Error('Increase the time step.')
  const checked = checkedSimulationWorld(design, diagnostics)
  if (!checked) return
  const { system, analysis } = checked
  run.domains = system.domains
  system.world = worldAtAmbient(system.world)
  const { world, ground } = system
  // Each frame retains node, terminal and part readings. Bound their product
  // as well as the independently limited matrix order and number of steps.
  const entries =
    world.nets.size +
    world.instances.size +
    [...world.instances.values()].reduce((n, i) => n + (i.connects?.length ?? 0), 0)
  if (entries * (steps + 1) > 2_000_000)
    throw new Error('This recording is too large. Reduce the step count or simulate fewer boards.')
  const temperaturesC = new Map<string, number>()
  for (const part of world.instances.values()) {
    const ambient = readScalarParam(part, 'ambient_temperature')
    if (ambient !== undefined) temperaturesC.set(part.id, ambient)
    if (part.definition !== 'power_source' || !readScalarParam(part, 'ac_amplitude')) continue
    const frequency = readScalarParam(part, 'frequency')
    if (!frequency || frequency <= 0 || frequency * timeStep >= 0.5)
      throw new Error(
        `${part.id} needs a positive AC frequency and more than two samples per period. Increase steps or shorten the recording.`,
      )
    if (frequency * timeStep > 0.1)
      diagnostics.push({
        code: 'ac-resolution',
        severity: 'warning',
        message: `${part.id} has fewer than ten samples per AC period. Use smaller steps to resolve peaks and edges.`,
      })
  }
  for (const { code, message } of transientModelPreflight(world))
    diagnostics.push({ code, severity: 'warning', message })
  const { controls, history, shunts } = prepareStimulus(system, stimulus)
  const solved = solveTransient(world, {
    duration,
    timeStep,
    ground,
    deadline,
    temperaturesC,
    ...controls,
  })
  for (const message of new Set(solved.warnings))
    diagnostics.push({ code: 'system-transient', severity: 'warning', message })
  if (!transientRan(solved.status) || solved.series.length !== steps + 1) {
    const advice =
      solved.status === 'singular-matrix'
        ? ' Check floating terminals after switching, inductive return paths and conflicting ideal sources.'
        : ''
    diagnostics.push({
      code: solved.status,
      severity: 'error',
      message: `System simulation stopped after ${solved.series.length} samples (${solved.status}).${advice}`,
    })
    return
  }
  const partial =
    solved.status !== 'solved' ||
    solved.warnings.length > 0 ||
    diagnostics.some(
      (d) => d.code === 'ac-resolution' || d.code === 'unsupported-transient-capacitor-loss',
    )
  run.frames = systemFrames(design, system, analysis, solved.series, history, shunts, stimulus)
  run.status =
    partial || diagnostics.some((d) => d.code === 'missing-power') ? 'incomplete' : 'solved'
}

/** Rebuild each run from source boards. Faults, contacts, fuse trips and
 * energy storage are local to this solve, including when the solve fails. */
export function runSystem(
  design: SystemDesign,
  stimulus: SystemStimulus,
  deadline?: number,
): SystemRun {
  const run: SystemRun = { status: 'invalid', frames: [], domains: new Map(), diagnostics: [] }
  try {
    simulate(design, stimulus, run, solveDeadline(deadline, CANVAS_SOLVE_BUDGET_MS))
  } catch (error) {
    run.diagnostics.push({
      severity: 'error',
      code: 'system-simulation',
      message:
        error instanceof Error
          ? error.message
          : 'Check the board models, event times and target parts.',
    })
  }
  return run
}
