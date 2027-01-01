import { expect, test } from 'vitest'
import { acCsv, acTargets, systemAcResponse } from '../src/renderer/system-ac.ts'
import type { SystemDesign } from '../src/renderer/system-model.ts'
import { motorSystem } from '../src/renderer/system-motor-demo.ts'
import { solveSystem } from '../src/renderer/system-solve.ts'
import { passiveSystem, scalar } from './system-simulation-fixtures.ts'

function selection(design: SystemDesign) {
  const { pins, sources } = acTargets(design)
  const s = sources[0],
    p = pins[2],
    q = pins[3]
  if (!s || !p || !q) throw new Error('Missing physical probe targets')
  return { source: s.key, positive: p.key, negative: q.key, startHz: 1, stopHz: 10000, count: 21 }
}

function seriesR(design: SystemDesign) {
  const dc = solveSystem(design)
  return 1 + [...dc.cables.values()].reduce((r, c) => r + c.resistanceOhm, 0)
}

test('the AC probe subtracts the actual load return and includes the source, cable and contact resistance', () => {
  const { design, feed, ground } = passiveSystem()
  feed.contactOhm = 50
  ground.contactOhm = 100
  const selected = selection(design)
  const before = JSON.stringify(design)
  const result = systemAcResponse(design, selected)
  expect(result.error).toBeUndefined()
  expect(result.points).toHaveLength(21)
  expect(result.points[10]?.frequencyHz).toBeCloseTo(100)
  expect(result.points[0]?.gain).toBeCloseTo(100 / (seriesR(design) + 100), 6)
  expect(result.points[20]?.phaseDeg).toBeCloseTo(0)
  const reversed = systemAcResponse(design, {
    ...selected,
    negative: selected.positive,
    positive: selected.negative,
  })
  expect(Math.abs(reversed.points[0]?.phaseDeg ?? NaN)).toBeCloseTo(180)
  expect(reversed.points[0]?.gain).toBeCloseTo(result.points[0]?.gain ?? NaN, 8)
  expect(acCsv(result.points).trim().split('\r\n')).toHaveLength(22)
  expect(JSON.stringify(design)).toBe(before)
})

test('a cable RLC network matches its analytical magnitude and phase at resonance and beyond', () => {
  const { design, feed, ground } = passiveSystem()
  feed.inductanceH = 0.001
  feed.capacitanceF = 1e-6
  feed.capacitanceReturnId = ground.id
  const result = systemAcResponse(design, selection(design))
  expect(result.error).toBeUndefined()
  const r = seriesR(design)
  for (const point of result.points) {
    // H = 1 / (1 + (R + jωL)(1/Rload + jωC))
    const w = 2 * Math.PI * point.frequencyHz
    const re = 1 + r / 100 - w * w * 0.001 * 1e-6
    const im = w * (0.001 / 100 + 1e-6 * r)
    expect(point.gain).toBeCloseTo(1 / Math.hypot(re, im), 6)
    expect(point.phaseDeg).toBeCloseTo((-Math.atan2(im, re) * 180) / Math.PI, 4)
  }
})

test('small-signal motor impedance follows the coupled winding and rotor equations', () => {
  const { design } = passiveSystem('dc_motor', {
    armature_resistance: scalar(2, 'ohm'),
    armature_inductance: scalar(0.001, 'henry'),
    rotor_inertia: scalar(1e-5, 'kg_m2'),
    motor_constant: scalar(0.02, 'volt_second_per_radian'),
    viscous_friction: scalar(1e-5, 'newton_meter_second_per_radian'),
    load_torque: scalar(0.001, 'newton_meter'),
  })
  const result = systemAcResponse(design, selection(design))
  expect(result.error, JSON.stringify(result.warnings)).toBeUndefined()
  const r = seriesR(design)
  for (const point of result.points) {
    const w = 2 * Math.PI * point.frequencyHz
    const k2 = 0.02 ** 2,
      friction = 1e-5,
      rotor = w * 1e-5
    const re = 2 + (k2 * friction) / (friction ** 2 + rotor ** 2)
    const im = w * 0.001 - (k2 * rotor) / (friction ** 2 + rotor ** 2)
    expect(point.gain).toBeCloseTo(Math.hypot(re, im) / Math.hypot(re + r, im), 6)
    expect(point.phaseDeg).toBeCloseTo(
      ((Math.atan2(im, re) - Math.atan2(im, re + r)) * 180) / Math.PI,
      4,
    )
  }
})

test('the motor assembly resolves one real supply across four boards', () => {
  const design = motorSystem()
  expect(acTargets(design).sources).toHaveLength(1)
  const result = systemAcResponse(design, selection(design))
  expect(result.error, JSON.stringify(result.warnings)).toBeUndefined()
  expect(result.points).toHaveLength(21)
  expect(result.warnings.some((w) => w.includes('constant load torque'))).toBe(true)
})

test('invalid sweeps, removed pins and mixed reference domains never present a curve', () => {
  const { design } = passiveSystem()
  const selected = selection(design)
  for (const invalid of [
    { startHz: 0 },
    { stopHz: 0.5 },
    { count: 513 },
    { source: 'missing' },
    { positive: 'missing' },
    { positive: selected.negative },
  ]) {
    const result = systemAcResponse(design, { ...selected, ...invalid })
    expect(result.error).toBeTruthy()
    expect(result.points).toHaveLength(0)
  }
  const other = passiveSystem().design
  for (const b of other.boards) {
    b.id += '-other'
    b.name += ' other'
  }
  for (const c of other.cables) {
    c.id += '-other'
    c.from.boardId += '-other'
    c.to.boardId += '-other'
  }
  design.boards.push(...other.boards)
  design.cables.push(...other.cables)
  const mixed = systemAcResponse(design, { ...selected, negative: selection(other).negative })
  expect(mixed.error, JSON.stringify(mixed.warnings)).toMatch(/same electrical domain/)
})
