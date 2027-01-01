import type { SystemEvent, SystemStimulus } from './system-simulation.ts'

export type Channel =
  | ['pin', string, string, string]
  | ['current' | 'drop' | 'loss' | 'heat' | 'supply' | 'board', string]
  | ['amps' | 'watts' | 'rpm' | 'state', string, string]
  | ['total']

export type SystemCheck = {
  channel: Channel
  startMs: number
  endMs: number
  min: number
  max: number
} & (
  | { mode: 'range' }
  | { mode: 'rise' | 'fall'; threshold: number }
  | { mode: 'delay'; threshold: number; after: Channel; afterThreshold: number }
)

export type SystemScenario = SystemStimulus & {
  id: string
  name: string
  checks: SystemCheck[]
  sweep?: { event: number; values: number[] }
}
export const eventKinds = {
  open: 'Disconnect wire',
  contact: 'Loose contact',
  missing: 'Missing signal',
  short: 'Short across part',
  reverse: 'Reverse supply',
  voltage: 'Set supply',
  signal: 'Wrong signal',
  brownout: 'Brownout',
  interrupt: 'Power off',
  switch: 'Operate switch',
  load: 'Change resistance',
  torque: 'Motor load',
  failed: 'Failed open',
  fuse: 'Blown fuse',
} satisfies Record<SystemEvent['kind'], string>
export const cableEvent = (kind: SystemEvent['kind']) =>
  ['open', 'missing', 'contact'].includes(kind)
export function eventUnit(kind: SystemEvent['kind']) {
  if (['short', 'load', 'contact'].includes(kind)) return 'Ω'
  if (['voltage', 'signal', 'brownout'].includes(kind)) return 'V'
  if (kind === 'switch') return '0 / 1'
  if (kind === 'torque') return 'N·m'
  return ''
}

const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v)
const id = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && v.length <= 1024
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const channelSize = {
  pin: 4,
  current: 2,
  drop: 2,
  loss: 2,
  heat: 2,
  supply: 2,
  board: 2,
  amps: 3,
  watts: 3,
  rpm: 3,
  state: 3,
  total: 1,
} satisfies Record<Channel[0], number>
function channel(v: unknown): v is Channel {
  return (
    Array.isArray(v) &&
    typeof v[0] === 'string' &&
    Object.hasOwn(channelSize, v[0]) &&
    v.length === channelSize[v[0] as Channel[0]] &&
    v.every(id)
  )
}
function check(v: unknown, duration: number): v is SystemCheck {
  if (
    !record(v) ||
    !channel(v.channel) ||
    !finite(v.startMs) ||
    !finite(v.endMs) ||
    v.startMs < 0 ||
    v.endMs < v.startMs ||
    v.endMs > duration ||
    !finite(v.min) ||
    !finite(v.max) ||
    v.min > v.max
  )
    return false
  return (
    v.mode === 'range' ||
    (finite(v.threshold) &&
      (v.mode === 'rise' ||
        v.mode === 'fall' ||
        (v.mode === 'delay' && channel(v.after) && finite(v.afterThreshold))))
  )
}
function validValue(kind: SystemEvent['kind'], value: unknown) {
  if (!eventUnit(kind)) return value === undefined
  if (!finite(value) || Math.abs(value) > 1e9) return false
  if (kind === 'switch') return value === 0 || value === 1
  if (kind === 'torque') return value >= 0
  return eventUnit(kind) !== 'Ω' || value > 0
}
function event(v: unknown, duration: number): v is SystemEvent {
  if (
    !record(v) ||
    typeof v.kind !== 'string' ||
    !Object.hasOwn(eventKinds, v.kind) ||
    !finite(v.atMs) ||
    v.atMs < 0 ||
    v.atMs > duration ||
    (v.untilMs !== undefined && (!finite(v.untilMs) || v.untilMs <= v.atMs || v.untilMs > duration))
  )
    return false
  const kind = v.kind as SystemEvent['kind']
  return (
    validValue(kind, v.value) &&
    (cableEvent(kind)
      ? id(v.cableId) && v.boardId === undefined && v.partId === undefined
      : id(v.partId) && id(v.boardId) && v.cableId === undefined)
  )
}
export function validStimulus(v: unknown): v is SystemStimulus {
  if (
    !record(v) ||
    !finite(v.durationMs) ||
    v.durationMs <= 0 ||
    v.durationMs > 60000 ||
    !finite(v.steps) ||
    !Number.isInteger(v.steps) ||
    v.steps < 2 ||
    v.steps > 2000
  )
    return false
  const { durationMs, events } = v
  return Array.isArray(events) && events.length <= 64 && events.every((e) => event(e, durationMs))
}
function scenario(v: unknown): v is SystemScenario {
  if (!record(v) || !id(v.id) || !id(v.name) || v.name.length > 128) return false
  const { checks, sweep } = v
  if (!validStimulus(v)) return false
  const { durationMs, events } = v
  if (!Array.isArray(checks) || checks.length > 64 || !checks.every((c) => check(c, durationMs)))
    return false
  if (sweep === undefined) return true
  if (
    !record(sweep) ||
    !finite(sweep.event) ||
    !Number.isInteger(sweep.event) ||
    !Array.isArray(sweep.values) ||
    sweep.values.length < 1 ||
    sweep.values.length > 8
  )
    return false
  const step = events[sweep.event]
  return (
    step !== undefined &&
    eventUnit(step.kind) !== '' &&
    sweep.values.every((v) => validValue(step.kind, v))
  )
}

export const MAX_SYSTEM_STEPS = 8000
export function stepsUsed(scenarios: SystemScenario[]) {
  return scenarios.reduce((total, s) => total + s.steps * (1 + (s.sweep?.values.length ?? 0)), 0)
}

export function validScenarios(v: unknown): v is SystemScenario[] {
  return (
    Array.isArray(v) &&
    v.length <= 8 &&
    v.every(scenario) &&
    new Set(v.map((s) => s.id)).size === v.length &&
    stepsUsed(v) <= MAX_SYSTEM_STEPS
  )
}
