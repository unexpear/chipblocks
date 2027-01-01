import { describe, expect, test } from 'vitest'
import { deserializeCircuit, systemFile } from '../src/renderer/circuit-file.ts'
import { hasCableOptions, installCableDynamics } from '../src/renderer/system-cables.ts'
import { demoSystem } from '../src/renderer/system-demo.ts'
import { systemWorld } from '../src/renderer/system-electrical.ts'
import { endpointKey, type SystemDesign } from '../src/renderer/system-model.ts'
import { runSystem } from '../src/renderer/system-simulation.ts'
import { solveSystem, systemOperatingPoint } from '../src/renderer/system-solve.ts'
import { solveTransient } from '../src/transient-solver.ts'

function setup(design: SystemDesign = demoSystem()) {
  const [supply, load] = design.boards
  const [feed, ground] = design.cables
  const a = supply?.connectors[0],
    b = load?.connectors[0]
  const pos = a?.pins[0],
    neg = b?.pins[1]
  if (!supply || !load || !feed || !ground || !a || !b || !pos || !neg)
    throw new Error('Missing demo system')
  return { design, supply, load, feed, ground, a, b, pos, neg }
}

describe('Cable physics and connector declarations', () => {
  test('total contact resistance affects the solve, loss and rise and only a declared overload is flagged', () => {
    const { design, feed, ground } = setup()
    const before = solveSystem(design).cables.get(feed.id)
    if (!before?.currentA) throw new Error('Missing DC reading')
    expect(before.riseC).toBeUndefined()
    feed.contactOhm = 20
    feed.thermalCPerW = 60
    feed.maxCurrentA = 0.01
    const solved = solveSystem(design)
    expect(solved.diagnostics.map((d) => d.code)).toEqual(['cable-overload'])
    const reading = solved.cables.get(feed.id)
    const current = reading?.currentA ?? Number.NaN
    expect(current).toBeLessThan(before.currentA)
    expect(reading?.resistanceOhm).toBeCloseTo(before.resistanceOhm + 20, 12)
    expect(reading?.dropV).toBeCloseTo(current * (before.resistanceOhm + 20), 10)
    expect(reading?.lossW).toBeCloseTo(current ** 2 * (before.resistanceOhm + 20), 10)
    expect(reading?.riseC).toBeCloseTo(60 * current ** 2 * (before.resistanceOhm + 20), 10)
    expect(solved.cables.get(ground.id)?.currentA).toBeCloseTo(-current, 10)
  })

  test('L delays current and C charges across the selected physical return including reversed wire direction', () => {
    const { design, feed, ground } = setup()
    feed.inductanceH = 1e-3
    feed.capacitanceF = 1e-6
    feed.capacitanceReturnId = ground.id
    feed.contactOhm = 50
    ;[ground.from, ground.to] = [ground.to, ground.from]
    const dc = solveSystem(design)
    expect(dc.diagnostics).toEqual([])
    const system = systemWorld(design, dc)
    installCableDynamics(system, design)
    const positive = system.pins.get(endpointKey(feed.to))?.net
    const negative = system.pins.get(endpointKey(ground.from))?.net
    if (!positive || !negative) throw new Error('Missing capacitor contacts')
    const solved = solveTransient(system.world, { duration: 1e-3, timeStep: 1e-6 })
    expect(solved.status).toBe('solved')
    const first = solved.series[0]
    expect(first?.nodes.get(positive)).toBeCloseTo(first?.nodes.get(negative) ?? Number.NaN, 10)
    const current = solved.series.map((p) => p.currents?.get('cable/feed/terminal_a') ?? Number.NaN)
    expect(current[0]).toBe(0)
    expect(current[1]).toBeGreaterThan(0)
    expect(current[1]).toBeLessThan(0.005)
    expect(Math.max(...current)).toBeGreaterThan(0.05)
    const settled = solveTransient(systemWorld(design, dc).world, {
      duration: 1e-5,
      timeStep: 1e-6,
    })
    expect(current.at(-1)).toBeCloseTo(
      settled.series.at(-1)?.currents?.get('cable/feed/terminal_a') ?? Number.NaN,
      8,
    )
  })

  test('capacitance needs an explicit paired return and rejects stale or mismatched references', () => {
    const { design, feed, ground } = setup()
    feed.capacitanceF = 1e-9
    for (const id of ['deleted', feed.id, ground.id]) {
      feed.capacitanceReturnId = id
      expect(
        solveSystem(design)
          .diagnostics.map((d) => d.code)
          .includes('cable-return'),
      ).toBe(id !== ground.id)
    }
  })

  test('time-domain cable channels report heat, ratings and the return current', () => {
    const { design, feed, ground } = setup()
    feed.inductanceH = 0.001
    ground.inductanceH = 0.001
    feed.maxCurrentA = 0.01
    feed.thermalCPerW = 15
    feed.contactOhm = 1
    const result = runSystem(design, { durationMs: 2, steps: 100, events: [] })
    expect(result.status, JSON.stringify(result.diagnostics)).toBe('solved')
    const cable = result.frames.at(-1)?.cables.get(feed.id)
    expect(cable?.lossW).toBeGreaterThan(0)
    expect(cable?.riseC).toBeCloseTo(15 * (cable?.lossW ?? Number.NaN), 10)
    expect(result.frames.at(-1)?.cables.get(ground.id)?.currentA).toBeCloseTo(
      -(cable?.currentA ?? Number.NaN),
      10,
    )
    expect(result.diagnostics.map((d) => d.code)).toContain('cable-overload')
  })

  test('checks pitch, family and direct rail domains with bare-lead exceptions only for mechanical matching', () => {
    const { design, a, b, pos } = setup()
    a.family = 'A'
    a.pitchMm = 2
    b.family = 'B'
    b.pitchMm = 2.54
    pos.domain = 'supply A'
    const pin = b.pins[0]
    if (!pin) throw new Error('no load')
    pin.domain = 'supply B'
    expect(solveSystem(design).diagnostics.map((d) => d.code)).toEqual(
      expect.arrayContaining(['connector-family', 'connector-pitch', 'domain-mismatch']),
    )
    b.kind = 'terminal'
    expect(solveSystem(design).diagnostics.map((d) => d.code)).toEqual(['domain-mismatch'])
    pin.domain = pos.domain
    expect(solveSystem(design).diagnostics).toEqual([])
  })

  test('model options survive versioned save and reload, invalid fields fail closed', () => {
    const { design, a, feed, pos } = setup()
    expect(hasCableOptions(design)).toBe(false)
    a.family = 'X'
    a.pitchMm = 2
    pos.domain = 'A'
    Object.assign(feed, {
      contactOhm: 0,
      maxCurrentA: 2,
      thermalCPerW: 10,
      capacitanceF: 1e-9,
      capacitanceReturnId: 'return',
      inductanceH: 1e-7,
    })
    expect(hasCableOptions(design)).toBe(true)
    const saved = systemFile(design)
    const parsed = deserializeCircuit(JSON.stringify(saved))
    if (!parsed.ok) throw new Error(parsed.reason)
    expect(parsed.file.system).toEqual(design)
    for (const [target, key, value] of [
      [a, 'family', ''],
      [a, 'pitchMm', -1],
      [pos, 'domain', ' '],
      [feed, 'inductanceH', 0],
      [feed, 'maxCurrentA', 0],
      [feed, 'contactOhm', -1],
      [feed, 'thermalCPerW', null],
      [feed, 'capacitanceReturnId', {}],
      [feed, 'capacitanceF', '1n'],
    ] as const) {
      const original = { ...target }
      Object.assign(target, { [key]: value })
      expect(() => systemFile(design)).toThrow(/Invalid system/)
      expect(deserializeCircuit(JSON.stringify({ ...saved, system: design })).ok).toBe(false)
      Object.assign(target, original)
    }
  })
})

test('independent supplies have separate voltage references and no implicit common return', () => {
  const one = setup(),
    two = setup()
  const { design } = one
  two.neg.domain = 'power return'
  one.neg.domain = 'logic return'
  two.feed.contactOhm = 25
  const expected = solveSystem(two.design)
  for (const b of two.design.boards) b.id += '-2'
  for (const c of two.design.cables) {
    c.id += '-2'
    c.from.boardId += '-2'
    c.to.boardId += '-2'
  }
  design.boards.push(...two.design.boards)
  design.cables.push(...two.design.cables)
  const { analysis, boards } = systemOperatingPoint(design)
  expect(analysis.diagnostics).toEqual([])
  expect(analysis.domains?.get(two.load.id)).toBe(two.supply.id)
  expect(analysis.domains?.get(one.load.id)).toBe(one.supply.id)
  expect(analysis.cables.get(two.feed.id)?.currentA).toBeCloseTo(
    expected.cables.get('feed')?.currentA ?? Number.NaN,
    10,
  )
  expect(analysis.pinVolts.get(endpointKey(two.ground.from))).toBeCloseTo(0, 10)
  expect(boards.get(two.supply.id)?.solution.ground).toBeDefined()
  design.cables.pop()
  expect(solveSystem(design).diagnostics.map((d) => d.code)).toContain('missing-return')
})
