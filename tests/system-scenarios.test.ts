import { expect, test } from 'vitest'
import { deserializeCircuit, systemFile } from '../src/renderer/circuit-file.ts'
import { demoSystem } from '../src/renderer/system-demo.ts'
import { buildSystemZip } from '../src/renderer/system-export.ts'
import { differential, readChannel, scopeCsv } from '../src/renderer/system-measurements.ts'
import { motorSystem } from '../src/renderer/system-motor-demo.ts'
import { traceSystemPath } from '../src/renderer/system-path.ts'
import type { Channel, SystemScenario } from '../src/renderer/system-scenario-data.ts'
import {
  assessCheck,
  exercise,
  newScenario,
  scenarioReport,
} from '../src/renderer/system-scenarios.ts'
import { solveSystem } from '../src/renderer/system-solve.ts'
import { deserializeUserTemplates, serializeUserTemplates } from '../src/renderer/user-templates.ts'
import { passiveSystem, scalar } from './system-simulation-fixtures.ts'

function startup(): SystemScenario {
  return {
    ...newScenario('ramp', 'Power cycle'),
    durationMs: 40,
    steps: 40,
    events: [
      { kind: 'interrupt', boardId: 'supply', partId: 'V1', atMs: 0, untilMs: 10 },
      { kind: 'interrupt', boardId: 'supply', partId: 'V1', atMs: 30 },
    ],
    checks: [
      {
        mode: 'rise',
        channel: ['pin', 'indicator', 'J1', '1'],
        threshold: 2.5,
        startMs: 0,
        endMs: 40,
        min: 10,
        max: 10,
      },
      {
        mode: 'fall',
        channel: ['current', 'feed'],
        threshold: 0.01,
        startMs: 0,
        endMs: 40,
        min: 30,
        max: 30,
      },
      {
        mode: 'delay',
        channel: ['current', 'feed'],
        threshold: 0.01,
        after: ['pin', 'supply', 'J1', '1'],
        afterThreshold: 2.5,
        startMs: 0,
        endMs: 40,
        min: 0,
        max: 0,
      },
      { mode: 'range', channel: ['total'], startMs: 14, endMs: 20, min: 0.08, max: 0.11 },
    ],
  }
}

test('thresholds require a crossing, simultaneous edges have zero delay and power has a finite range', () => {
  const design = demoSystem()
  const scenario = startup()
  design.scenarios = [scenario]
  const report = scenarioReport(design)
  expect(report.problems, report.text).toEqual([])
  expect(report.text).toContain('4 of 4 checks passed')
  const { run, channels } = exercise(design, scenario)
  for (const check of scenario.checks) {
    expect(assessCheck(run, { ...check, startMs: 8.2, endMs: 8.7 }, channels).pass).toBe(false)
    expect(assessCheck(run, { ...check, channel: ['current', 'missing'] }, channels).pass).toBe(
      false,
    )
    expect(assessCheck({ ...run, status: 'incomplete' }, check, channels).pass).toBe(false)
    if (check.mode === 'delay')
      expect(assessCheck(run, { ...check, afterThreshold: 100 }, channels).pass).toBe(false)
    if (check.mode === 'rise')
      expect(assessCheck(run, { ...check, startMs: 10 }, channels).pass).toBe(false)
  }
})

test('a saved voltage sweep includes the baseline, checks every value, and gates a fresh export', () => {
  const design = demoSystem()
  const scenario = startup()
  scenario.events = [{ kind: 'voltage', atMs: 0, boardId: 'supply', partId: 'V1', value: 5 }]
  scenario.sweep = { event: 0, values: [4.9, 5.1] }
  scenario.checks = [
    {
      mode: 'range',
      channel: ['pin', 'indicator', 'J1', '1'],
      startMs: 0,
      endMs: 40,
      min: 4.75,
      max: 5.25,
    },
  ]
  design.scenarios = [scenario]
  expect(scenarioReport(design).text).toContain('3 of 3 checks passed')
  scenario.sweep.values.push(3)
  const failed = buildSystemZip(design, new Date())
  expect(failed.problems.join(' ')).toMatch(/sweep 3 .*expected 4.75/)
  expect(failed.bytes).toHaveLength(0)
  expect(scenario.events[0]?.value).toBe(5)
})

test('new board revisions cannot inherit a passing result or silently reuse a missing target', () => {
  const design = demoSystem()
  design.scenarios = [startup()]
  expect(scenarioReport(design).problems).toEqual([])
  const board = design.boards[1]
  const load = board?.circuit.nodes.find((n) => n.id === 'R1')
  if (!board || !load?.parameters) throw new Error('missing load')
  board.revision++
  load.parameters.resistance = { value: { kind: 'scalar', amount: 10000, unit: 'ohm' } }
  const report = scenarioReport(design)
  expect(report.text).toContain('Rev 2')
  expect(report.problems.length).toBeGreaterThan(0)
  design.scenarios[0]?.events.push({ kind: 'open', atMs: 2, cableId: 'deleted' })
  expect(scenarioReport(design).text).toContain('deleted')
  expect(buildSystemZip(design, new Date()).bytes).toHaveLength(0)
})

test('two probes share a timeline, differential readings require a common reference and CSV preserves sign and logic', () => {
  const design = demoSystem()
  const source = design.boards[0]
  if (!source) throw new Error('missing source')
  source.name = '=cmd,"supply"'
  const { run, channels } = exercise(design, startup())
  const frame = run.frames[15]
  if (!frame) throw new Error('missing sample')
  const a = ['pin', 'supply', 'J1', '1'] as const
  const b = ['pin', 'indicator', 'J1', '1'] as const
  expect(differential(run, frame, [...a], [...b])).toBeCloseTo(
    frame.cables.get('feed')?.dropV ?? NaN,
    10,
  )
  expect(readChannel(frame, ['current', 'return'])).toBeLessThan(0)
  const rows = scopeCsv(run, channels, [[...a], [...b]], 2.5)
    .trim()
    .split('\r\n')
  expect(rows[0]).toContain('"A =cmd,""supply""')
  expect(rows[16]?.split(',')[2]).toBe('1')
  expect(rows[2]?.split(',')[2]).toBe('0')
  expect(rows).toHaveLength(42)
  run.domains.set('indicator', 'isolated')
  expect(differential(run, frame, [...a], [...b])).toBeUndefined()
  expect(scopeCsv(run, channels, [[...a], [...b]], 2.5).split('\r\n')[16]).toMatch(/,$/)
})

test('the selected load highlights both conductors but excludes an independent circuit', () => {
  const design = demoSystem()
  const separate = demoSystem()
  for (const b of separate.boards) b.id += '-other'
  for (const c of separate.cables) {
    c.id += '-other'
    c.from.boardId += '-other'
    c.to.boardId += '-other'
  }
  design.boards.push(...separate.boards)
  design.cables.push(...separate.cables)
  const path = traceSystemPath(design, solveSystem(design), 'indicator', 'D1')
  expect(path.cables).toEqual(new Set(['feed', 'return']))
  expect(path.parts.has(JSON.stringify(['indicator', 'R1']))).toBe(true)
})

test('system and template versions protect advanced records, reject damaged test data, and keep unsupported checks editable', () => {
  const design = motorSystem()
  const file = systemFile(design)
  const read = (v: unknown) => deserializeCircuit(JSON.stringify(v))
  expect(read({ ...file, version: 4 }).ok).toBe(false)
  const text = serializeUserTemplates([
    { id: 'T', name: 'Motor', workspace: 'system', circuit: file, createdAt: 1 },
  ])
  expect(JSON.parse(text).version).toBe(5)
  const templates = deserializeUserTemplates(text)
  expect(templates.ok && templates.templates[0]?.circuit).toEqual(file)
  for (const patch of [
    { steps: 0 },
    { durationMs: NaN },
    { steps: 1.2 },
    { events: [{ kind: 'bad', atMs: 1 }] },
    { events: [{ kind: 'open', cableId: 'x', atMs: 5, untilMs: 4 }] },
    { checks: [{ mode: 'range', startMs: 0, endMs: 10, min: 2, max: 4, channel: ['pin', 'x'] }] },
    { sweep: { event: 5, values: [2] } },
    { sweep: { event: 1, values: [-1] } },
    { steps: 2000, sweep: { event: 1, values: [1, 2, 3, 4] } },
  ]) {
    const scenario = { ...design.scenarios?.[0], ...patch }
    expect(read({ ...file, system: { ...design, scenarios: [scenario] } }).ok).toBe(false)
  }
})

test('the first response after the trigger determines delay when an earlier pulse is present', () => {
  const design = motorSystem()
  const scenario: SystemScenario = {
    ...newScenario('delay', 'Pulse delay'),
    durationMs: 10,
    steps: 10,
    events: [
      { kind: 'voltage', boardId: 'supply', partId: 'V1', atMs: 0, untilMs: 6, value: 3 },
      { kind: 'switch', boardId: 'controller', partId: 'S1', atMs: 0, untilMs: 2, value: 0 },
      { kind: 'switch', boardId: 'controller', partId: 'S1', atMs: 4, untilMs: 8, value: 0 },
    ],
    checks: [
      {
        mode: 'delay',
        channel: ['state', 'controller', 'S1'],
        threshold: 0.5,
        after: ['pin', 'supply', 'J1', '1'],
        afterThreshold: 4,
        startMs: 0,
        endMs: 10,
        min: 2,
        max: 2,
      },
    ],
  }
  const { checks } = exercise(design, scenario)
  expect(checks[0]?.pass, checks[0]?.text).toBe(true)
})

test('a pin exactly at threshold remains high until the falling edge in tests, CSV and export', () => {
  const { design, source } = passiveSystem()
  source.parameters = { ...source.parameters, internal_resistance: scalar(0, 'ohm') }
  const channel: Channel = ['pin', 'supply', 'J1', '1']
  const scenario: SystemScenario = {
    ...newScenario('step', 'Two steps down'),
    steps: 5,
    durationMs: 5,
    events: [
      { kind: 'voltage', value: 2.5, boardId: 'supply', partId: 'V1', atMs: 2, untilMs: 4 },
      { kind: 'interrupt', boardId: 'supply', partId: 'V1', atMs: 4 },
    ],
    checks: [{ mode: 'fall', channel, threshold: 2.5, startMs: 0, endMs: 5, min: 2, max: 2 }],
  }
  design.scenarios = [scenario]
  const { run, channels } = exercise(design, scenario)
  const csv = scopeCsv(run, channels, [channel], 2.5)
  expect(csv).toContain('2,2.5,1')
  expect(csv).toContain('4,0,0')
  expect(scenarioReport(design).problems[0]).toContain('4 ms')
  expect(buildSystemZip(design, new Date()).bytes).toHaveLength(0)
  scenario.checks = scenario.checks.map((check) => ({ ...check, min: 4, max: 4 }))
  expect(scenarioReport(design).problems).toEqual([])
  expect(buildSystemZip(design, new Date()).bytes.length).toBeGreaterThan(0)
})
