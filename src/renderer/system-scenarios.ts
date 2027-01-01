import { CANVAS_SOLVE_BUDGET_MS } from '../solver-budget.ts'
import {
  type Channels,
  channelName,
  readChannel,
  systemChannels,
  units,
} from './system-measurements.ts'
import type { SystemDesign } from './system-model.ts'
import {
  type Channel,
  eventKinds,
  eventUnit,
  type SystemCheck,
  type SystemScenario,
  validScenarios,
} from './system-scenario-data.ts'
import {
  runSystem,
  type SystemEvent,
  type SystemFrame,
  type SystemRun,
} from './system-simulation.ts'
import { reading } from './system-ui.ts'

export function newScenario(id: string, name: string): SystemScenario {
  return { id, name, durationMs: 200, steps: 200, events: [], checks: [] }
}

function crossing(
  frames: SystemFrame[],
  channel: Channel,
  threshold: number,
  rising: boolean,
  earliest = 0,
) {
  let before: boolean | undefined, first: number | undefined
  for (const frame of frames) {
    const sample = readChannel(frame, channel)
    if (sample === undefined || !Number.isFinite(sample)) return
    const reached = rising ? sample >= threshold : sample <= threshold
    if (before === false && reached && frame.timeMs >= earliest) first ??= frame.timeMs
    before = reached
  }
  return first
}
export function assessCheck(run: SystemRun, check: SystemCheck, channels: Channels) {
  const { channel, startMs, endMs, min, max, mode } = check
  const unit = units[channel[0]]
  const frames = run.frames.filter((f) => f.timeMs >= startMs - 1e-9 && f.timeMs <= endMs + 1e-9)
  const label = `${channelName(channels, channel)} · ${startMs}–${endMs} ms`
  const target = mode === 'range' ? unit : 'ms'
  const wanted = `${min} to ${max} ${target}`
  const fail = (message: string) => ({
    pass: false,
    text: `${label} · ${message} · expected ${wanted}`,
  })
  if (run.status !== 'solved' || !frames.length) return fail('No complete samples')
  let low = Infinity,
    high = -Infinity
  let title = label
  if (mode === 'range') {
    for (const frame of frames) {
      const sample = readChannel(frame, channel)
      if (sample === undefined || !Number.isFinite(sample))
        return fail(`No measurement at ${frame.timeMs} ms`)
      low = Math.min(low, sample)
      high = Math.max(high, sample)
    }
  } else {
    title += ` · ${mode} at ${check.threshold} ${unit}`
    let reference = 0
    if (check.mode === 'delay') {
      title +=
        ' after ' +
        channelName(channels, check.after) +
        ' at ' +
        check.afterThreshold +
        ' ' +
        units[check.after[0]]
      const trigger = crossing(frames, check.after, check.afterThreshold, true)
      if (trigger === undefined) return fail('Missing reference edge')
      reference = trigger
    }
    const first = crossing(frames, channel, check.threshold, mode !== 'fall', reference)
    if (first === undefined) return fail(`Missing ${mode} crossing at ${check.threshold} ${unit}`)
    low = high = Number((first - reference).toPrecision(14))
  }
  const measured =
    mode === 'range'
      ? `${reading(low, unit)} to ${reading(high, unit)}`
      : `${Number(low.toPrecision(7))} ms`
  return {
    pass: low >= min && high <= max,
    text: `${title} · ${measured} · expected ${wanted}`,
  }
}

export function eventTitle(design: SystemDesign, event: SystemEvent) {
  const target = event.cableId
    ? (design.cables.find((c) => c.id === event.cableId)?.name ?? event.cableId)
    : (design.boards.find((b) => b.id === event.boardId)?.name ?? event.boardId) +
      ' / ' +
      event.partId
  const setting =
    event.kind === 'switch'
      ? event.value
        ? ' · closed / B'
        : ' · open / A'
      : event.value === undefined
        ? ''
        : ` · ${event.value} ${eventUnit(event.kind)}`
  return (
    eventKinds[event.kind] +
    ' · ' +
    target +
    setting +
    ' · ' +
    event.atMs +
    ' ms' +
    (event.untilMs === undefined ? ' to end' : ` to ${event.untilMs} ms`)
  )
}
export function sweepEvents(s: SystemScenario, value?: number) {
  return value === undefined
    ? s.events
    : s.events.map((event, i) => (s.sweep?.event === i ? { ...event, value } : event))
}
export function exercise(
  design: SystemDesign,
  scenario: SystemScenario,
  value?: number,
  deadline?: number,
) {
  const events = sweepEvents(scenario, value)
  const run = runSystem(
    design,
    { durationMs: scenario.durationMs, steps: scenario.steps, events },
    deadline,
  )
  const channels = systemChannels(design, run.frames[0])
  const checks = scenario.checks.map((check) => assessCheck(run, check, channels))
  return { run, channels, checks, events }
}

export function scenarioReport(design: SystemDesign) {
  const scenarios = design.scenarios ?? []
  const problems: string[] = []
  const lines = [
    'SYSTEM TESTS',
    ...design.boards.map((b, i) => `B${i + 1} · ${b.name} · Rev ${b.revision}`),
    'Discrete samples only. Values between samples, omitted channels and physical fault damage are unverified.',
  ]
  const reportText = () => lines.map((line) => line.replace(/[\r\n\u2028\u2029]/g, ' ')).join('\n')
  if (!validScenarios(scenarios)) return { problems: ['Invalid system scenarios.'], text: '' }
  let passes = 0,
    count = 0
  const deadline = performance.now() + CANVAS_SOLVE_BUDGET_MS
  const covered = new Set<string>()
  for (const scenario of scenarios) {
    for (const value of [undefined, ...(scenario.sweep?.values ?? [])]) {
      if (performance.now() >= deadline) {
        const message =
          'The system test suite exceeded the time limit. Reduce steps or sweep values.'
        return {
          problems: [...problems, message],
          text: `${reportText()}\nINCOMPLETE · ${message}`,
        }
      }
      const label = scenario.name + (value === undefined ? '' : ` · sweep ${value}`)
      const { run, checks, events } = exercise(design, scenario, value, deadline)
      lines.push(
        '',
        `${label} · ${scenario.durationMs} ms / ${scenario.steps} steps · ${run.status}`,
        ...events.map((e) => eventTitle(design, e)),
      )
      for (const d of run.diagnostics) lines.push(`${d.severity} · ${d.message}`)
      if (run.status !== 'solved')
        problems.push(`${label} — simulation ${run.status}. Check the timeline and connections.`)
      if (!checks.length) lines.push('UNVERIFIED · no expectations defined.')
      for (const [i, check] of checks.entries()) {
        lines.push(`${check.pass ? 'PASS' : 'FAIL'} · ${check.text}`)
        count++
        if (check.pass) {
          passes++
          covered.add(JSON.stringify(scenario.checks[i]?.channel))
        } else problems.push(`${label} — ${check.text}`)
      }
    }
  }
  lines.push(
    '',
    passes +
      ' of ' +
      count +
      ' checks passed across ' +
      covered.size +
      ' distinct verified channels.',
  )
  return { problems, text: `${reportText()}\n` }
}
