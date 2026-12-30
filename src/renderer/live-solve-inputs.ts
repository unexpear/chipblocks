import type { Edge, Node } from '@xyflow/react'
import type { Solution } from '../dc-solver.ts'
import type { Point } from './net-edge.tsx'
import type { UserPart } from './user-parts.ts'

export type LiveSolveInputs = {
  nodes: Node[]
  edges: Edge[]
  routes: Map<string, Point[]> | undefined
  ambientC: number
  userParts: readonly UserPart[]
}

type EquivalentFields = {
  node: (a: Node, b: Node) => boolean
  wire: (a: Edge, b: Edge) => boolean
}

// React Flow replaces nodes on selection and measurement. Neither changes the circuit.
function samePart(a: Node, b: Node | undefined, equivalent?: EquivalentFields): boolean {
  return (
    a === b ||
    (a.id === b?.id &&
      a.position.x === b.position.x &&
      a.position.y === b.position.y &&
      (a.data === b.data || !!equivalent?.node(a, b)))
  )
}

// Ignore readings written by the solve. Waypoint edits replace the array.
function sameWire(a: Edge, b: Edge | undefined, equivalent?: EquivalentFields): boolean {
  if (a === b) return true
  if (!b || a.id !== b.id || a.source !== b.source || a.target !== b.target) return false
  return (
    (a.sourceHandle ?? null) === (b.sourceHandle ?? null) &&
    (a.targetHandle ?? null) === (b.targetHandle ?? null) &&
    ((a.data?.waypoints === b.data?.waypoints &&
      a.data?.curved === b.data?.curved &&
      a.data?.curveRadius === b.data?.curveRadius &&
      a.data?.netName === b.data?.netName &&
      a.data?.gaugeAwg === b.data?.gaugeAwg &&
      a.data?.material === b.data?.material) ||
      !!equivalent?.wire(a, b))
  )
}

/** A deferred solve can finish after Undo or an edit queued a newer wire list.
 * Apply its readings only to the wiring it solved. A staged draw may assemble
 * those wires in batches, and changing the selection does not require a solve. */
export function applySolvedWires(current: Edge[], input: Edge[], solved: Edge[]): Edge[] {
  if (current === input) return solved
  if (current.length !== input.length || current.some((wire, i) => !sameWire(wire, input[i])))
    return current
  return solved.map((wire, i) => {
    const selected = current[i]?.selected ?? false
    return (wire.selected ?? false) === selected ? wire : { ...wire, selected }
  })
}

export function simulationStatus(
  solution: Pick<Solution, 'status' | 'converged' | 'warnings'>,
  state: {
    drawing: boolean
    empty: boolean
    pending: boolean
    alwaysOn: boolean
    thermalConverged: boolean
    relaysSettled: boolean
  },
): { label: string; tone: 'neutral' | 'warning' | 'ok' } {
  if (state.drawing) return { label: 'Drawing circuit…', tone: 'neutral' }
  if (state.empty) return { label: 'Add a part to start', tone: 'neutral' }
  if (state.pending) {
    return state.alwaysOn
      ? { label: 'Updating…', tone: 'neutral' }
      : { label: 'Readings out of date · Press Solve', tone: 'warning' }
  }
  if (solution.status === 'no-ground') return { label: 'Connect a ground', tone: 'warning' }
  if (solution.status === 'unsupported-element')
    return { label: 'Partial results · Unsupported part', tone: 'warning' }
  if (solution.status !== 'solved' || !solution.converged)
    return { label: 'No solution · Check the circuit', tone: 'warning' }
  if (!state.relaysSettled) return { label: 'Switching did not settle', tone: 'warning' }
  if (!state.thermalConverged) return { label: 'Temperature did not settle', tone: 'warning' }
  if (solution.warnings.length) return { label: 'Solved with warnings', tone: 'warning' }
  return { label: state.alwaysOn ? 'Live · Solved' : 'Manual · Solved', tone: 'ok' }
}

export function needsLiveSolve(previous: LiveSolveInputs | null, next: LiveSolveInputs): boolean {
  if (
    !previous ||
    previous.ambientC !== next.ambientC ||
    previous.routes !== next.routes ||
    previous.userParts !== next.userParts
  )
    return true
  return !sameSchematic(previous, next)
}

type Schematic = Pick<LiveSolveInputs, 'nodes' | 'edges'>

export function sameSchematic(
  previous: Schematic,
  next: Schematic,
  equivalent?: EquivalentFields,
): boolean {
  if (previous.nodes.length !== next.nodes.length || previous.edges.length !== next.edges.length)
    return false
  if (
    previous.nodes !== next.nodes &&
    next.nodes.some((node, i) => !samePart(node, previous.nodes[i], equivalent))
  )
    return false
  return (
    previous.edges === next.edges ||
    next.edges.every((edge, i) => sameWire(edge, previous.edges[i], equivalent))
  )
}
