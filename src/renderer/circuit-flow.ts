import type { Edge, Node } from '@xyflow/react'
import { tooBigFileToDrawReason } from './canvas-capacity.ts'
import type { CircuitFile } from './circuit-file.ts'
import { networkName } from './network-names.ts'
import { THEME } from './theme.ts'

/**
 * Map a loaded / imported CircuitFile to the canvas's React Flow nodes + edges. Shared by Open (a
 * .chipblocks file), Import (a parsed netlist), Read-a-chip-file, and a tab opening on a saved project,
 * so all four paths build the canvas identically.
 *
 * It REFUSES a file too big to draw instead of returning one, and says so in the result type. That is
 * deliberate: the previous shape returned a canvas unconditionally and left each door to remember the
 * size check on its own, and two of the four forgot — including the first item in the File menu, where a
 * 4,746-part project stopped the window for over half an hour. A door cannot forget a check it cannot
 * get past the compiler without handling.
 */
export type CanvasFromFile =
  | { ok: true; nodes: Node[]; edges: Edge[] }
  | { ok: false; reason: string }

export function circuitFileToFlow(file: CircuitFile): CanvasFromFile {
  const tooBig = tooBigFileToDrawReason(file)
  if (tooBig !== undefined) return { ok: false, reason: tooBig }
  const nodes = file.nodes.map((n) => ({
    id: n.id,
    type: (n.definition === 'block'
      ? 'block'
      : n.definition === 'junction'
        ? 'junction'
        : 'device') as 'block' | 'junction' | 'device',
    position: { x: n.x, y: n.y },
    data: {
      definition: n.definition,
      ...(networkName(n.networkGroup) ? { networkGroup: networkName(n.networkGroup) } : {}),
      label: n.block?.name ?? n.id,
      ...(n.rotation ? { rotation: n.rotation } : {}),
      ...(n.parameters ? { parameters: n.parameters } : {}),
      ...(n.footprintId ? { footprintId: n.footprintId } : {}),
      // The explicit Simulate-as choice survives a reload — only the three known tags (a hand-edited
      // junk value degrades to the automatic default, which is honest).
      ...(n.fidelity === 'transistor' || n.fidelity === 'logic' || n.fidelity === 'behaviour'
        ? { fidelity: n.fidelity }
        : {}),
      ...(n.block ? { block: n.block } : {}),
      // A part that arrived with a warning keeps it. This is the only thing standing between the user and a
      // part that produces a plausible wrong value with nothing anywhere saying so.
      ...(n.caveat ? { caveat: n.caveat } : {}),
    },
  }))
  const edges = file.wires.map((w) => ({
    id: w.id,
    source: w.source,
    sourceHandle: w.sourceHandle,
    target: w.target,
    targetHandle: w.targetHandle,
    type: 'net',
    deletable: true,
    style: { stroke: THEME.wire },
    ...(w.netName ||
    w.waypoints ||
    w.curved ||
    typeof w.gaugeAwg === 'number' ||
    typeof w.material === 'string'
      ? {
          data: {
            ...(w.waypoints ? { waypoints: w.waypoints } : {}),
            ...(networkName(w.netName) ? { netName: networkName(w.netName) } : {}),
            ...(w.curved ? { curved: true } : {}),
            ...(typeof w.curveRadius === 'number' ? { curveRadius: w.curveRadius } : {}),
            ...(typeof w.gaugeAwg === 'number' ? { gaugeAwg: w.gaugeAwg } : {}),
            ...(typeof w.material === 'string' ? { material: w.material } : {}),
          },
        }
      : {}),
  }))
  return { ok: true, nodes: nodes as Node[], edges: edges as Edge[] }
}
