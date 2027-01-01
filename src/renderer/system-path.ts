import { systemWorld } from './system-electrical.ts'
import type { SystemAnalysis, SystemDesign } from './system-model.ts'
import { systemPartKey } from './system-simulation.ts'

/** Keep the wiring loops through the selected device. A branch attached
 * through just one junction cannot be part of a return path. This is a
 * topology view, so circuit state and current direction are shown separately. */
function loopMembers(graph: Map<string, Set<string>>, start: string) {
  const members = new Set([start])
  const seen = new Map<string, number>()
  const low = new Map<string, number>()
  const pending: string[] = []
  const stack: { at: string; edges: IterableIterator<string> }[] = []
  function visit(at: string) {
    const index = seen.size
    seen.set(at, index)
    low.set(at, index)
    pending.push(at)
    stack.push({ at, edges: (graph.get(at) ?? new Set<string>()).values() })
  }
  visit(start)
  while (stack.length) {
    const last = stack.at(-1)
    if (!last) break
    const { at, edges } = last
    const parent = stack.at(-2)?.at
    const step = edges.next()
    if (!step.done) {
      const next = step.value
      if (next === parent) continue
      const previous = seen.get(next)
      if (previous === undefined) visit(next)
      else low.set(at, Math.min(low.get(at) ?? Infinity, previous))
      continue
    }
    stack.pop()
    if (parent === undefined) break
    const depth = low.get(at) ?? 0
    low.set(parent, Math.min(low.get(parent) ?? Infinity, depth))
    if (depth < (seen.get(parent) ?? 0)) continue
    while (pending.length) {
      const id = pending.pop()
      if (id !== undefined && parent === start && depth === 0) members.add(id)
      if (id === at) break
    }
  }
  return members
}
export function traceSystemPath(
  design: SystemDesign,
  analysis: SystemAnalysis,
  boardId: string,
  partId: string,
) {
  const cables = new Set<string>(),
    parts = new Set<string>()
  if (!boardId || !partId || analysis.status !== 'solved') return { cables, parts }
  const system = systemWorld(design, { ...analysis, diagnostics: [] })
  const model = system.boards.find((b) => b.board.id === boardId)
  if (!model) return { cables, parts }
  const graph = new Map<string, Set<string>>()
  function link(a: string, b: string) {
    if (!graph.has(a)) graph.set(a, new Set())
    graph.get(a)?.add(b)
  }
  for (const part of system.world.instances.values()) {
    for (const { net } of part.connects ?? []) {
      link(part.id, `net:${net}`)
      link(`net:${net}`, part.id)
    }
  }
  const start = model.prefix + partId
  const loops = loopMembers(graph, start)
  for (const c of design.cables) if (loops.has(`cable/${c.id}`)) cables.add(c.id)
  for (const { prefix, board } of system.boards)
    for (const node of board.circuit.nodes) {
      if (loops.has(prefix + node.id)) parts.add(systemPartKey(board.id, node.id))
    }
  return { cables, parts }
}
