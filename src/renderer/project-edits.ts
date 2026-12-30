import type { Edge, Node } from '@xyflow/react'
import type { BoardFabState } from './board-fab-seed.ts'
import {
  type CanvasNodeLike,
  referencedLibrary,
  serializeNode,
  serializeWire,
} from './circuit-file.ts'
import type { Footprint } from './footprint.ts'
import { sameSchematic } from './live-solve-inputs.ts'
import type { PlacementOverride } from './pcb-board.ts'
import type { SavedSimulationTest } from './simulation-test-suite.ts'
import type { SystemDesign } from './system-model.ts'
import type { UserPart } from './user-parts.ts'

export type ProjectDraft = Omit<BoardFabState, 'placements'> & {
  system?: SystemDesign
  placements: ReadonlyMap<string, PlacementOverride>
  nodes: Node[]
  edges: Edge[]
  userParts: readonly UserPart[]
  userFootprints: readonly Footprint[]
  simulationTests: SavedSimulationTest[]
}

// Undo recreates objects. Only compare their contents when the reference actually changed.
function sameValue(a: unknown, b: unknown): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b)
}

// The solver needs to notice changed inputs immediately. A close prompt only needs
// to notice what Save would write, including when a default has been restored.
const sameSavedFields = {
  node(a: Node, b: Node) {
    return sameValue(serializeNode(a as CanvasNodeLike), serializeNode(b as CanvasNodeLike))
  },
  wire(a: Edge, b: Edge) {
    return sameValue(serializeWire(a), serializeWire(b))
  },
}

function sameDefinitions<T extends { id: string }>(saved: T[], current: T[]): boolean {
  if (saved.length !== current.length) return false
  const byId = new Map(saved.map((item) => [item.id, item]))
  return current.every((item) => sameValue(item, byId.get(item.id)))
}

function sameLibrary(saved: ProjectDraft, current: ProjectDraft): boolean {
  if (saved.userParts === current.userParts && saved.userFootprints === current.userFootprints)
    return true
  const before = referencedLibrary(saved.nodes, saved.userParts, saved.userFootprints)
  const after = referencedLibrary(current.nodes, current.userParts, current.userFootprints)
  return (
    sameDefinitions(before.parts, after.parts) &&
    sameDefinitions(before.footprints, after.footprints)
  )
}

export function hasProjectEdits(
  saved: ProjectDraft | null,
  current: ProjectDraft,
  pendingSave: ProjectDraft | null = null,
): boolean {
  // An imported circuit has no saved copy, even if the previous file held identical data.
  if (saved === null) return true
  // Reverting an edit while its old value is being written must still protect
  // the tab. Either draft could be on disk when the save finishes.
  return differs(saved, current) || (pendingSave !== null && differs(pendingSave, current))
}

function differs(saved: ProjectDraft, current: ProjectDraft): boolean {
  if (saved === current) return false
  if (saved.ambient !== current.ambient || saved.placements.size !== current.placements.size)
    return true
  if (saved.placements !== current.placements) {
    for (const [id, placement] of saved.placements) {
      if (!sameValue(placement, current.placements.get(id))) return true
    }
  }
  return (
    !sameValue(saved.system, current.system) ||
    !sameValue(saved.sheet, current.sheet) ||
    !sameValue(saved.chipLayout, current.chipLayout) ||
    !sameValue(saved.traces, current.traces) ||
    !sameValue(saved.vias, current.vias) ||
    !sameValue(saved.stackup, current.stackup) ||
    !sameValue(saved.vScoredSides, current.vScoredSides) ||
    !sameValue(saved.boardProfile, current.boardProfile) ||
    !sameValue(saved.recesses, current.recesses) ||
    !sameValue(saved.simulationTests, current.simulationTests) ||
    !sameSchematic(saved, current, sameSavedFields) ||
    !sameLibrary(saved, current)
  )
}
