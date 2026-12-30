import type { Edge, Node } from '@xyflow/react'
import { describe, expect, test } from 'vitest'
import {
  applySolvedWires,
  type LiveSolveInputs,
  needsLiveSolve,
  simulationStatus,
} from '../src/renderer/live-solve-inputs.ts'
import { canvasWorld } from '../src/renderer/pipeline/canvas-world.ts'

const source: Node = { id: 'v', data: { definition: 'power_source' }, position: { x: 0, y: 0 } }
const load: Node = { id: 'r', data: { definition: 'resistor' }, position: { x: 100, y: 0 } }
const wire: Edge = {
  id: 'supply',
  source: 'v',
  sourceHandle: 'terminal_positive',
  target: 'r',
  targetHandle: 'terminal_a',
}
const sheet: LiveSolveInputs = {
  nodes: [source, load],
  edges: [wire],
  ambientC: 25,
  routes: undefined,
  userParts: [],
}

describe('live circuit updates', () => {
  test('selection, node measurement and a wire reading do not rerun the solver', () => {
    expect(needsLiveSolve(null, sheet)).toBe(true)
    expect(
      needsLiveSolve(sheet, {
        ...sheet,
        nodes: [source, { ...load, selected: true, measured: { width: 80, height: 40 } }],
        edges: [{ ...wire, selected: true, data: { amps: 0.1, ohms: 0.05 } }],
      }),
    ).toBe(false)
  })

  test('a queued solve cannot paste wires back after Undo or overwrite rewiring', () => {
    const pasted = [...sheet.edges, { ...wire, id: 'copy' }]
    const readings = pasted.map((e) => ({ ...e, data: { amps: 0.05 } }))
    expect(applySolvedWires(sheet.edges, pasted, readings)).toBe(sheet.edges)
    for (const change of [
      { target: 'other' },
      { targetHandle: 'terminal_b' },
      { data: { gaugeAwg: 16 } },
      { data: { netName: 'VIN' } },
    ]) {
      const edited = [{ ...wire, ...change }]
      expect(applySolvedWires(edited, sheet.edges, readings.slice(0, 1))).toBe(edited)
    }
  })

  test('a staged draw gets its readings while retaining the latest selection', () => {
    const selected = [{ ...wire, selected: true }]
    const readings = [{ ...wire, data: { amps: 0.05 } }]
    expect(applySolvedWires(selected, sheet.edges, readings)).toEqual([
      { ...readings[0], selected: true },
    ])
    expect(applySolvedWires([...sheet.edges], sheet.edges, readings)).toEqual(readings)
  })

  test('turning routing off refreshes resistance even with unchanged endpoints', () => {
    const routes = new Map([[wire.id, [source.position, { x: 50, y: 80 }, load.position]]])
    const routed = { ...sheet, routes }
    expect(needsLiveSolve(sheet, routed)).toBe(true)
    expect(needsLiveSolve(routed, sheet)).toBe(true)
    const straight = canvasWorld(sheet.nodes, sheet.edges).drawn.get(wire.id)
    const detour = canvasWorld(sheet.nodes, sheet.edges, routes).drawn.get(wire.id)
    expect(straight?.lengthM).toBeCloseTo(0.1)
    expect(detour?.ohms).toBeGreaterThan(straight?.ohms ?? Infinity)
  })

  test('moving, reconnecting, editing and deleting parts refresh the solution', () => {
    for (const change of [
      { nodes: [source, { ...load, position: { x: 120, y: 0 } }] },
      { nodes: [source, { ...load, data: { ...load.data, rotation: 90 } }] },
      { nodes: [source] },
      { edges: [] },
      { edges: [{ ...wire, targetHandle: 'terminal_b' }] },
      { edges: [{ ...wire, id: 'replacement' }] },
      { ambientC: 35 },
      { userParts: [] },
    ]) {
      expect(needsLiveSolve(sheet, { ...sheet, ...change })).toBe(true)
    }
  })

  test.each([
    { material: 'aluminium' },
    { gaugeAwg: 18 },
    { waypoints: [{ x: 50, y: 80 }] },
    { curved: true },
    { curveRadius: 8 },
  ])('manual wire changes trigger a solve with routing off: %j', (data) => {
    expect(needsLiveSolve(sheet, { ...sheet, edges: [{ ...wire, data }] })).toBe(true)
  })
})

describe('simulation status', () => {
  const solution = { status: 'solved' as const, converged: true, warnings: [] }
  const live = {
    drawing: false,
    empty: false,
    pending: false,
    alwaysOn: true,
    thermalConverged: true,
    relaysSettled: true,
  }
  test('distinguishes manual results from edits waiting for a solve', () => {
    const paused = { ...live, alwaysOn: false }
    expect(simulationStatus(solution, live).label).toBe('Live · Solved')
    expect(simulationStatus(solution, paused).label).toBe('Manual · Solved')
    expect(simulationStatus(solution, { ...paused, pending: true }).label).toContain('Press Solve')
  })

  test('an incomplete circuit or an old result cannot show a fresh success', () => {
    for (const change of [
      { drawing: true },
      { empty: true },
      { pending: true },
      { thermalConverged: false },
      { relaysSettled: false },
    ])
      expect(simulationStatus(solution, { ...live, ...change }).tone).not.toBe('ok')
    for (const status of ['no-ground', 'too-large', 'unsupported-element', 'over-budget'] as const)
      expect(simulationStatus({ ...solution, status }, live).tone).toBe('warning')
    expect(simulationStatus({ ...solution, converged: false }, live).tone).toBe('warning')
    expect(simulationStatus({ ...solution, warnings: ['partial'] }, live).tone).toBe('warning')
  })
})
