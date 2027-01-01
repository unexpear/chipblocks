import type { Edge, Node } from '@xyflow/react'
import { worldWithCastLight } from '../light.ts'
import { serializeCircuit } from './circuit-file.ts'
import type { Point } from './net-edge.tsx'
import { detectOutputContention } from './output-contention.ts'
import { canvasWorld } from './pipeline/canvas-world.ts'
import { checkedBlockCanvas, lightCastInputs } from './pipeline/solve-canvas.ts'
import type { DeviceNodeData } from './symbols.tsx'
import { getUserPartsSnapshot, type UserPart } from './user-parts.ts'

export function simulationTestInputKey(
  nodes: Node[],
  edges: Edge[],
  routes?: Map<string, Point[]>,
  userParts: readonly UserPart[] = getUserPartsSnapshot(),
) {
  return JSON.stringify({
    circuit: serializeCircuit(
      nodes.map((node) => ({ ...node, data: node.data as DeviceNodeData })),
      edges,
      undefined,
      undefined,
      undefined,
      userParts,
    ),
    routes: routes ? [...routes] : null,
  })
}

export function simulationTestWorld(
  liveNodes: Node[],
  liveEdges: Edge[],
  liveRoutes?: Map<string, Point[]>,
) {
  const nodes = structuredClone(liveNodes)
  const edges = structuredClone(liveEdges)
  const routes = liveRoutes === undefined ? undefined : structuredClone(liveRoutes)
  const { nodes: resolved, problems } = checkedBlockCanvas(nodes, edges)
  if (problems.length) throw new Error(problems.join(' '))
  const contention = detectOutputContention(resolved, edges).find(
    (finding) => finding.severity === 'error',
  )
  if (contention) throw new Error(contention.message)
  const { world, drawn } = canvasWorld(resolved, edges, routes)
  for (const id of drawn.keys()) {
    if (world.instances.get(`wire_${id}`)?.definition !== 'wire')
      throw new Error(`Wire ${id} has no modeled connection. Check the part's pin mapping.`)
  }
  const { sources, positions } = lightCastInputs(nodes)
  return worldWithCastLight(world, positions, sources)
}
