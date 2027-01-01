import { expect, test } from 'vitest'
import { demoSystem } from '../src/renderer/system-demo.ts'
import { motorSystem } from '../src/renderer/system-motor-demo.ts'
import {
  runSystem,
  type SystemEvent,
  type SystemRun,
  systemPartKey,
} from '../src/renderer/system-simulation.ts'
import { passiveSystem, scalar, switchedSystem } from './system-simulation-fixtures.ts'

const source = { boardId: 'supply', partId: 'V1' }
const load = { boardId: 'indicator', partId: 'R1' }
const link = { boardId: 'indicator', partId: 'K' }
const stimulus = (...events: SystemEvent[]) => ({ steps: 10, durationMs: 10, events })
function frame(run: SystemRun, index: number) {
  expect(run.status, JSON.stringify(run.diagnostics)).toBe('solved')
  const sample = run.frames[index]
  if (!sample) throw new Error('Missing sample')
  return sample
}
const supply = (run: SystemRun, index: number) =>
  frame(run, index).cables.get('feed')?.currentA ?? NaN

test('a motor retains inertia, responds to shaft load and returns energy through the switched cable', () => {
  const design = motorSystem()
  const scenario = design.scenarios?.[0]
  if (!scenario) throw new Error('Missing example scenario')
  const run = runSystem(design, scenario)
  const spin = (i: number) => frame(run, i).parts.get(systemPartKey('drive', 'M1'))?.rpm ?? NaN
  expect(spin(0)).toBe(0)
  expect(spin(19)).toBeCloseTo(0, 8)
  expect(spin(21)).toBeGreaterThan(20)
  expect(spin(50)).toBeLessThan(spin(100))
  expect(spin(179)).toBeGreaterThan(spin(240))
  expect(spin(320)).toBeGreaterThan(spin(399))
  expect(frame(run, 21).parts.get(systemPartKey('controller', 'S1'))?.on).toBe(true)
  expect(frame(run, 321).parts.get(systemPartKey('controller', 'S1'))?.on).toBe(false)
  expect(frame(run, 321).cables.get('drive')?.currentA).toBeLessThan(0)
  expect(frame(run, 321).parts.get(systemPartKey('drive', 'M1'))?.powerW).toBeLessThan(0)
})

test('an open cable, a failed LED and a repaired connection share a timeline without changing the board file', () => {
  const design = demoSystem()
  const before = JSON.stringify(design)
  const options = stimulus(
    { kind: 'open', cableId: 'feed', atMs: 3, untilMs: 5 },
    { kind: 'failed', boardId: 'indicator', partId: 'D1', atMs: 6, untilMs: 7 },
  )
  const run = runSystem(design, options)
  const on = (i: number) => frame(run, i).parts.get(systemPartKey('indicator', 'D1'))?.on
  expect(supply(run, 0)).toBeGreaterThan(0.01)
  expect(supply(run, 3)).toBe(0)
  expect(on(4)).toBe(false)
  expect(on(5)).toBe(true)
  expect(supply(run, 6)).toBe(0)
  expect(on(7)).toBe(true)
  expect(JSON.stringify(design)).toBe(before)
  expect(runSystem(design, options)).toEqual(run)
})

test('trace sign and power balance include contact loss and a temporary load change', () => {
  const { design, feed } = passiveSystem()
  feed.contactOhm = 2
  feed.thermalCPerW = 30
  feed.maxCurrentA = 0.01
  const run = runSystem(
    design,
    stimulus(
      { kind: 'contact', cableId: 'feed', atMs: 3, untilMs: 5, value: 10 },
      { kind: 'load', ...load, atMs: 5, value: 300 },
    ),
  )
  const r = frame(run, 0).cables.get('feed')?.resistanceOhm ?? NaN
  const other = frame(run, 0).cables.get('return')?.resistanceOhm ?? NaN
  expect(supply(run, 0)).toBeCloseTo(5 / (101 + r + other), 10)
  expect(supply(run, 3)).toBeCloseTo(5 / (111 + r + other), 10)
  expect(supply(run, 5)).toBeCloseTo(5 / (301 + r + other), 10)
  const current = supply(run, 3),
    sample = frame(run, 3)
  expect(sample.cables.get('feed')?.riseC).toBeCloseTo(current ** 2 * (r + 10) * 30, 9)
  expect(sample.supplyWatts.get('supply')).toBeCloseTo(
    (sample.boardWatts.get('indicator') ?? NaN) +
      (sample.boardWatts.get('supply') ?? NaN) +
      current ** 2 * (r + 10 + other),
    8,
  )
  expect(run.diagnostics.filter((d) => d.code === 'cable-overload')).toHaveLength(1)
})

test('source reversal, voltage changes and interruptions operate on the real waveform', () => {
  const { design } = passiveSystem()
  const run = runSystem(
    design,
    stimulus(
      { kind: 'reverse', ...source, atMs: 1, untilMs: 2 },
      { kind: 'interrupt', ...source, atMs: 2, untilMs: 3 },
      { kind: 'voltage', ...source, atMs: 3, untilMs: 4, value: 10 },
      { kind: 'brownout', ...source, atMs: 4, untilMs: 5, value: 1 },
      { kind: 'signal', ...source, atMs: 5, untilMs: 6, value: -2 },
      { kind: 'missing', cableId: 'feed', atMs: 7, untilMs: 8 },
    ),
  )
  const amps = supply(run, 0)
  const ratios = [1, -1, 0, 2, 0.2, -0.4, 1, 0, 1]
  for (const [i, ratio] of ratios.entries()) expect(supply(run, i)).toBeCloseTo(amps * ratio, 10)
})

test('sine and square waveforms cross a connector, with undersampled drives rejected', () => {
  const { design, source: driver } = passiveSystem()
  driver.parameters = {
    ...driver.parameters,
    ac_amplitude: scalar(5, 'volt'),
    frequency: scalar(100, 'hertz'),
  }
  const sine = runSystem(design, { durationMs: 10, steps: 20, events: [] })
  expect(supply(sine, 5)).toBeCloseTo(2 * supply(sine, 0), 10)
  expect(supply(sine, 15)).toBeCloseTo(0, 10)
  driver.parameters.waveform = { value: 'square' }
  const square = runSystem(design, { durationMs: 10, steps: 20, events: [] })
  expect(supply(square, 3)).toBeGreaterThan(0.09)
  expect(supply(square, 12)).toBeCloseTo(0, 10)
  expect(runSystem(design, { durationMs: 10, steps: 2, events: [] }).status).toBe('invalid')
})

test('a discharged capacitor charges and discharges without losing its stored voltage between events', () => {
  const { design } = passiveSystem('capacitor', { capacitance: scalar(0.001, 'farad') })
  const run = runSystem(
    design,
    stimulus(
      { kind: 'interrupt', ...source, atMs: 0, untilMs: 1 },
      { kind: 'interrupt', ...source, atMs: 5 },
    ),
  )
  const voltage = (i: number) => {
    const v = frame(run, i).parts.get(systemPartKey('indicator', 'R1'))?.terminalVolts
    return (v?.get('terminal_a') ?? NaN) - (v?.get('terminal_b') ?? NaN)
  }
  expect(voltage(0)).toBeCloseTo(0)
  expect(voltage(1)).toBeCloseTo(supply(run, 1), 10)
  expect(voltage(4)).toBeGreaterThan(4.5)
  expect(voltage(5)).toBeLessThan(voltage(4))
  expect(voltage(5)).toBeGreaterThan(voltage(8))
  expect(supply(run, 5)).toBeLessThan(0)
})

test('a relay follows the preceding sample, holding through its hysteresis band', () => {
  const run = runSystem(
    switchedSystem('relay'),
    stimulus(
      { kind: 'brownout', ...source, atMs: 2, untilMs: 4, value: 2 },
      { kind: 'interrupt', ...source, atMs: 4, untilMs: 7 },
    ),
  )
  const on = (i: number) => frame(run, i).parts.get(systemPartKey('indicator', 'K'))?.on
  expect([0, 1, 2, 3, 4, 5, 7, 8].map(on)).toEqual([
    false,
    true,
    true,
    true,
    true,
    false,
    false,
    true,
  ])
  expect(supply(run, 0)).toBeLessThan(supply(run, 1))
})

test('a selector works through its unwired throw, and a forced fuse can be replaced', () => {
  const selector = runSystem(
    switchedSystem('switch_spdt'),
    stimulus({ kind: 'switch', ...link, value: 1, atMs: 2, untilMs: 5 }),
  )
  expect(supply(selector, 0)).toBeCloseTo(0, 8)
  expect(supply(selector, 2)).toBeGreaterThan(0.04)
  expect(supply(selector, 5)).toBeCloseTo(0, 8)
  const fuse = runSystem(
    switchedSystem('fuse'),
    stimulus({ kind: 'fuse', ...link, atMs: 2, untilMs: 5 }),
  )
  expect(supply(fuse, 0)).toBeGreaterThan(0.04)
  expect(supply(fuse, 2)).toBeCloseTo(0, 8)
  expect(supply(fuse, 5)).toBeGreaterThan(0.04)
})

test('a short trips the fuse one step later and stays tripped after the fault clears', () => {
  const design = switchedSystem('fuse')
  const run = runSystem(
    design,
    stimulus({ kind: 'short', ...load, atMs: 2, untilMs: 5, value: 0.01 }),
  )
  expect(supply(run, 2)).toBeGreaterThan(0.5)
  expect(supply(run, 3)).toBeCloseTo(0, 8)
  expect(supply(run, 6)).toBeCloseTo(0, 8)
  expect(run.diagnostics.some((d) => d.code === 'fuse-overload')).toBe(true)
  expect(supply(runSystem(design, stimulus()), 0)).toBeGreaterThan(0.04)
})

test('shorting a load header shunts the physical rail without creating a virtual supply', () => {
  const run = runSystem(
    demoSystem(),
    stimulus({ kind: 'short', boardId: 'indicator', partId: 'V1', atMs: 1, value: 0.01 }),
  )
  expect(supply(run, 1)).toBeGreaterThan(1)
  expect(frame(run, 1).supplyWatts.has('indicator')).toBe(false)
  expect(run.diagnostics.some((d) => d.code === 'pin-overload')).toBe(true)
})

test('stale, impossible and conflicting events fail closed without traces', () => {
  for (const events of [
    [{ kind: 'failed', ...load, partId: 'unknown', atMs: 0 }],
    [{ kind: 'voltage', ...load, value: 4, atMs: 0 }],
    [{ kind: 'open', cableId: 'missing', atMs: 2 }],
    [{ kind: 'open', cableId: 'feed', atMs: 1.1, untilMs: 1.2 }],
    [
      { kind: 'interrupt', ...source, atMs: 0 },
      { kind: 'reverse', ...source, atMs: 3 },
    ],
    [{ kind: 'contact', cableId: 'feed', atMs: 0, value: -1 }],
  ] satisfies SystemEvent[][]) {
    const failed = runSystem(demoSystem(), stimulus(...events))
    expect(failed.status).toBe('invalid')
    expect(failed.frames).toHaveLength(0)
    expect(failed.diagnostics.length).toBeGreaterThan(0)
  }
  expect(runSystem(demoSystem(), stimulus(), 0).frames).toHaveLength(0)
})
test('opening every lead preserves zero clamp readings and masks unreferenced voltages until a real path returns', () => {
  const { design, feed } = passiveSystem()
  const run = runSystem(
    design,
    stimulus(
      { kind: 'open', cableId: 'feed', atMs: 2, untilMs: 4 },
      { kind: 'open', cableId: 'return', atMs: 2, untilMs: 4 },
    ),
  )
  expect(
    run.diagnostics.some((d) => d.code === 'floating-pins'),
    JSON.stringify(run.diagnostics),
  ).toBe(true)
  const cut = frame(run, 2)
  expect(cut.cables.get('feed')?.currentA).toBe(0)
  expect(cut.cables.get('feed')?.dropV).toBeUndefined()
  expect(cut.parts.get(systemPartKey('indicator', 'R1'))?.terminalVolts.size).toBe(0)
  expect(frame(run, 5).cables.get(feed.id)?.dropV).toBeGreaterThan(0)
})
test('isolated startup with inductive returns keeps only defined measurements', () => {
  const { design, feed, ground } = passiveSystem()
  feed.inductanceH = ground.inductanceH = 1e-3
  const run = runSystem(design, stimulus())
  expect(
    run.diagnostics.some((d) => d.code === 'floating-pins'),
    JSON.stringify(run.diagnostics),
  ).toBe(true)
  expect(frame(run, 0).cables.get('feed')?.dropV).toBeUndefined()
  expect(frame(run, 1).cables.get('feed')?.dropV).toBeGreaterThan(0)
})
