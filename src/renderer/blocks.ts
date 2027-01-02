import type {
  CircuitDomain,
  PortDirection,
  DriveKind as RuntimeDriveKind,
  TerminalRole,
  Unit,
} from '../runtime-contracts.ts'
import { terminalKey } from '../runtime-contracts.ts'
import { resolvedBlockPort } from './block-contracts.ts'
import { tooBigCanvasToDrawReason } from './canvas-capacity.ts'
import {
  type PartProperties,
  partProperties,
  type WireProperties,
  wireProperties,
} from './circuit-properties.ts'
import type { Parameters } from './part-defaults.ts'

/**
 * Circuit blocks (S19-v3-67) — the Layer-5 move from OBJECT-MODEL.md: a drawn
 * circuit becomes ONE reusable block with terminals. The load-bearing honesty
 * rule, straight from the object model ("no black-box user blocks"):
 *
 *   A block is PURE STRUCTURE. The solver never sees blocks — flattenBlocks
 *   expands every block back into its real parts (with namespaced ids) before
 *   every solve, so the actual transistors inside are what gets computed,
 *   every time. Grouping a circuit changes NOTHING physically — and that is
 *   proven by test: a blocked CMOS inverter solves to the same numbers as the
 *   flat one.
 *
 * Ports are discovered from the wiring: any internal terminal that a wire
 * connects to something OUTSIDE the selection becomes a port. The boundary
 * wires re-attach to the block's port handles; flattening routes them back to
 * the real internal terminal.
 */

/** A block pin's power role — a chip marks its supply pins; signal pins stay plain. */
export type PinKind = 'signal' | 'power_positive' | 'power_negative'
/** Which edge of the block box a pin sits on — a real chip's perimeter (QFP-style). */
export type PinSide = 'left' | 'right' | 'top' | 'bottom'

/** A standard logic-gate symbol the block can wear on the canvas (IEEE distinctive shape). The block
 *  still flattens to its real transistors for the solver — the shape is just the canonical logic face. */
export type GateSymbol = 'and' | 'or' | 'nand' | 'nor' | 'xor' | 'xnor' | 'not' | 'buffer'
/**
 * A pin's signal direction / drive type — the basis of the output-combining (driver-contention)
 * rules from real logic chips. The three OUTPUT kinds are push-pull (actively drives high AND low —
 * a normal output), open-collector / open-drain (pulls low only; meant to share a wire via a
 * pull-up), and tri-state (can switch to high-Z to share a bus). Inputs and unspecified pins never
 * drive, so they never contend.
 */
export type DriveKind = RuntimeDriveKind
const OUTPUT_DRIVES: ReadonlySet<DriveKind> = new Set<DriveKind>([
  'push_pull',
  'open_collector',
  'tristate',
])
/** Is this pin an output (a driver)? Only outputs can contend when wired to the same net. */
export function isOutputDrive(drive: DriveKind | undefined): drive is DriveKind {
  return drive !== undefined && OUTPUT_DRIVES.has(drive)
}

export type BlockPort = {
  id: string
  /** Human label — the internal terminal it IS (e.g. "mn1 · gate"). */
  label: string
  /** User-given pin name (e.g. "VCC", "OUT"); falls back to the label. */
  name?: string
  /** Power pins render with +/− (a chip DOES mark its supply pins); signal pins stay plain. */
  kind?: PinKind
  /** Signal direction / drive type — the basis of the output-combining (driver-contention) checks. */
  drive?: DriveKind
  domain?: CircuitDomain
  role?: TerminalRole
  direction?: PortDirection
  unit?: Unit
  /** For a tri-state OUTPUT pin: which pin enables it (a pin id on this block) + its active level. The
   *  live check counts how many tri-states on a shared bus are enabled at once (≥2 = real contention). */
  enable?: { pin: string; activeHigh: boolean }
  /** Which EDGE of the block box the pin sits on — a real chip's perimeter pins (QFP-style). */
  side: PinSide
  /** Legacy hand-laid position (px along the edge) — only the BUILT-IN blocks set it; user-grouped
   *  blocks leave it unset and auto-distribute on the edges (blockLayout). */
  offset?: number
  inner: { nodeId: string; handleId: string }
}

export type BlockInnerNode = PartProperties & {
  id: string
  definition: string
  x: number
  y: number
  rotation?: number
  parameters?: Parameters
  /** Nested block (grouping a selection that contains a block). */
  block?: BlockData
}

export type BlockInnerEdge = WireProperties & {
  id: string
  source: string
  sourceHandle: string | null
  target: string
  targetHandle: string | null
  waypoints?: { id: string; x: number; y: number }[]
  curved?: boolean
  /** Corner sweep size (px) for a curve-style wire — each wire keeps its own. */
  curveRadius?: number
}

export type BlockTestCase = {
  id: string
  name: string
  cycles: number
  inputs: Record<string, number>
  expected: Record<string, number[]>
}

/** A repeatable test fixture wired to stable external ports, independent of canvas node ids. */
export type BlockElectricalTest = {
  version: 1
  id: string
  name: string
  input: string
  output: string
  ground: string
  driveV: number
  loadOhms: number
  ambientC: number
  expected: number
  tolerance: number
  reference: string
  run:
    | { kind: 'dc' }
    | { kind: 'ac'; frequencyHz: number }
    | { kind: 'transient'; sampleS: number; stepS: number }
}

export type BlockData = {
  version?: 1
  name: string
  /** The block node's position when grouped — ungroup offsets internals by the displacement. */
  origin: { x: number; y: number }
  nodes: BlockInnerNode[]
  edges: BlockInnerEdge[]
  ports: BlockPort[]
  tests?: BlockTestCase[]
  electricalTests?: BlockElectricalTest[]
  /** A special on-canvas rendering for this block instead of the plain box. `seven_segment` draws a
   *  figure-8 digit whose segments light from the block's seven inner `led_<a..g>` parts;
   *  `seven_segment_multi` draws `digits` such digits with a decimal point + comma between each pair.
   *  Still a normal block underneath: it flattens to those real LED+resistor legs for the solver. */
  display?: 'seven_segment' | 'seven_segment_multi' | 'separator' | 'dot_matrix' | 'dot_matrix_rgb'
  /** For `seven_segment_multi`: how many figure-8 digits the face draws (with a point + comma between
   *  each adjacent pair). The real LED+resistor hardware inside scales with this. */
  digits?: number
  /** For `dot_matrix`: the LED grid size. The face reads each pixel's inner `led_<r>_<c>` lit state. */
  rows?: number
  cols?: number
  /** For a `seven_segment` module whose LEDs live one level down inside a nested BARE display sub-block:
   *  the sub-block's node id (e.g. `core`), so the face reads `<id>.<ledPath>.led_<seg>`. Absent ⇒ the
   *  LEDs are inline at `<id>.led_<seg>` (the bare display itself). The multi-digit face always reads its
   *  digits from `digit<d>` bare sub-blocks. */
  ledPath?: string
  /** An intrinsic on-canvas box size (px). Overrides the pin-count-derived sizing so a wide multi-digit
   *  display face isn't squeezed into the default narrow box. Only the display blocks set it. */
  size?: { width: number; height: number }
  /** Draw this block as a standard logic-gate symbol (the IEEE distinctive shape) instead of the plain
   *  box — inputs left, output right, V+/GND top/bottom. Still flattens to its real inner parts for the
   *  solver; the shape is only the on-canvas face (an OR can be built many ways — this is the logic face). */
  symbol?: GateSymbol
}

/** The minimal canvas shapes this module exchanges with App (React Flow-ish). */
export type CanvasNodeLike = {
  id: string
  type?: string
  position: { x: number; y: number }
  data: PartProperties & {
    definition: string
    label?: string
    rotation?: number
    parameters?: Parameters
    block?: BlockData
  }
  selected?: boolean
}
export type CanvasEdgeLike = {
  id: string
  source: string
  sourceHandle?: string | null
  target: string
  targetHandle?: string | null
  type?: string
  deletable?: boolean
  style?: Record<string, unknown>
  data?: {
    waypoints?: unknown
    curved?: unknown
    curveRadius?: unknown
    netName?: unknown
    gaugeAwg?: unknown
    material?: unknown
    internalBond?: unknown
  }
}

/**
 * Is this wire fully INSIDE the selection (both endpoints selected)? The one
 * rule everywhere selection meets wires: grouping keeps these as the block's
 * internals, the clipboard copies exactly these, and box/lasso/select-all
 * highlight exactly these.
 */
export function edgeInsideSelection(
  edge: { source: string; target: string },
  selectedIds: ReadonlySet<string>,
): boolean {
  return selectedIds.has(edge.source) && selectedIds.has(edge.target)
}

const PORT_SPACING = 18
const MIN_PORT_SPACING = 11
const PORT_PAD = 18
const BLOCK_MIN_W = 96
const BLOCK_MIN_H = 44

/** A pin's resolved place on the block box: which edge, and the px coordinate along that edge. */
export type PlacedPort = { port: BlockPort; side: BlockPort['side']; coord: number }

/**
 * Lay the pins out on the block's FOUR edges, like a real chip's perimeter pins. Each side's pins are
 * evenly spaced and CENTERED along that edge; the box grows so the busiest left/right side sets the
 * height and the busiest top/bottom side sets the width. Pure + recomputed every render — so a pin
 * always sits ON an edge: reassign its side and it simply re-places itself, never floating.
 */
export function blockLayout(
  ports: BlockPort[],
  size?: { width: number; height: number },
): {
  width: number
  height: number
  placed: PlacedPort[]
} {
  const bySide: Record<BlockPort['side'], BlockPort[]> = {
    left: [],
    right: [],
    top: [],
    bottom: [],
  }
  // Object.hasOwn guards the push: a loaded grouped block's port side is untrusted, and bySide['constructor']
  // / ['__proto__'] resolves to an inherited member (no .push) → a crash. A bogus side is skipped.
  for (const p of ports) if (Object.hasOwn(bySide, p.side)) bySide[p.side].push(p)
  // Keep authored offsets unless two 9 px pin targets would collide. Top
  // and bottom offsets contribute to width, left and right to height.
  if (!size && ports.length && ports.every((p) => Number.isFinite(p.offset))) {
    const coords = new Map<BlockPort, number>()
    function extent(list: BlockPort[]) {
      let end = PORT_PAD / 2 - MIN_PORT_SPACING
      for (const port of list.sort((a, b) => (a.offset ?? 0) - (b.offset ?? 0))) {
        end = Math.max(end + MIN_PORT_SPACING, port.offset ?? 0)
        coords.set(port, end)
      }
      return end + PORT_PAD
    }
    const width = Math.max(BLOCK_MIN_W, extent(bySide.top), extent(bySide.bottom))
    const height = Math.max(BLOCK_MIN_H, extent(bySide.left), extent(bySide.right))
    return {
      width,
      height,
      placed: ports.flatMap((port) => {
        const coord = coords.get(port)
        return coord === undefined ? [] : [{ port, side: port.side, coord }]
      }),
    }
  }
  const vMax = Math.max(bySide.left.length, bySide.right.length)
  const hMax = Math.max(bySide.top.length, bySide.bottom.length)
  const dimension = (count: number, minimum: number, requested?: number) =>
    requested === undefined
      ? Math.max(minimum, count * PORT_SPACING + PORT_PAD)
      : Math.max(requested, (count - 1) * MIN_PORT_SPACING + PORT_PAD)
  const height = dimension(vMax, BLOCK_MIN_H, size?.height)
  const width = dimension(hMax, BLOCK_MIN_W, size?.width)
  const placed: PlacedPort[] = []
  for (const side of ['left', 'right', 'top', 'bottom'] as const) {
    const list = bySide[side]
    const along = side === 'left' || side === 'right' ? height : width
    const spacing = Math.min(PORT_SPACING, (along - PORT_PAD) / Math.max(1, list.length - 1))
    const start = along / 2 - ((list.length - 1) * spacing) / 2
    list.forEach((port, i) => {
      placed.push({ port, side, coord: start + i * spacing })
    })
  }
  return { width, height, placed }
}

/** Drop the legacy hand-laid offsets so the block auto-distributes (after any pinout edit). */
export function withoutOffsets(ports: BlockPort[]): BlockPort[] {
  return ports.map(({ offset: _offset, ...rest }) => rest)
}

/** Move a pin up/down (dir −1 / +1) AMONG ITS SAME-SIDE pins — reordering that one edge. */
export function movePortAlongEdge(ports: BlockPort[], portId: string, dir: -1 | 1): BlockPort[] {
  const idx = ports.findIndex((p) => p.id === portId)
  const side = ports[idx]?.side
  if (idx < 0 || side === undefined) return ports
  let swap = -1
  for (let i = idx + dir; i >= 0 && i < ports.length; i += dir) {
    if (ports[i]?.side === side) {
      swap = i
      break
    }
  }
  const a = ports[idx]
  const b = ports[swap]
  if (swap < 0 || !a || !b) return ports
  const out = [...ports]
  out[idx] = b
  out[swap] = a
  return out
}

/** Does this wire attach to the given block PIN? Used to drop the wire when its pin is removed (it
 *  would otherwise dangle on a handle that no longer exists). */
export function edgeTouchesPort(
  edge: {
    source: string
    sourceHandle?: string | null
    target: string
    targetHandle?: string | null
  },
  blockId: string,
  portId: string,
): boolean {
  return (
    (edge.source === blockId && edge.sourceHandle === portId) ||
    (edge.target === blockId && edge.targetHandle === portId)
  )
}

export function capturePart(node: CanvasNodeLike): BlockInnerNode {
  return {
    id: node.id,
    x: node.position.x,
    y: node.position.y,
    ...partData(node.data),
  }
}

export function partData(node: CanvasNodeLike['data']): CanvasNodeLike['data'] {
  return {
    definition: node.definition,
    ...partProperties(node),
    ...(node.rotation !== undefined ? { rotation: node.rotation } : {}),
    ...(node.parameters ? { parameters: node.parameters } : {}),
    ...(node.block ? { block: node.block } : {}),
  }
}

export const captureWire = (edge: CanvasEdgeLike): BlockInnerEdge => ({
  ...wireProperties(edge.data),
  id: edge.id,
  source: edge.source,
  sourceHandle: edge.sourceHandle ?? null,
  target: edge.target,
  targetHandle: edge.targetHandle ?? null,
  ...(Array.isArray(edge.data?.waypoints) && (edge.data.waypoints as unknown[]).length > 0
    ? { waypoints: edge.data.waypoints as { id: string; x: number; y: number }[] }
    : {}),
  ...(edge.data?.curved === true ? { curved: true } : {}),
  ...(typeof edge.data?.curveRadius === 'number' ? { curveRadius: edge.data.curveRadius } : {}),
})

function wireData(edge: BlockInnerEdge, dx = 0, dy = 0): Pick<CanvasEdgeLike, 'data'> {
  if (
    !edge.waypoints &&
    !edge.curved &&
    edge.curveRadius === undefined &&
    edge.gaugeAwg === undefined &&
    !edge.material &&
    !edge.netName
  )
    return {}
  return {
    data: {
      ...wireProperties(edge),
      ...(edge.waypoints
        ? {
            waypoints:
              dx || dy
                ? edge.waypoints.map((w) => ({ ...w, x: w.x + dx, y: w.y + dy }))
                : edge.waypoints,
          }
        : {}),
      ...(edge.curved ? { curved: true } : {}),
      ...(typeof edge.curveRadius === 'number' ? { curveRadius: edge.curveRadius } : {}),
    },
  }
}

/**
 * Group the selected parts (and every wire fully inside the selection) into a
 * block. Wires crossing the boundary define the ports: the inside end becomes
 * a port terminal (deduplicated — several outside wires on one terminal share
 * one port), and each boundary wire is re-attached to the block's port handle.
 *
 * Returns the new canvas (block node added, grouped parts removed, boundary
 * wires rewired) or a plain-language reason it can't group.
 */
export function groupSelection(
  nodes: CanvasNodeLike[],
  edges: CanvasEdgeLike[],
  selectedIds: ReadonlySet<string>,
  blockId: string,
  name: string,
  resolveCustom?: (definition: string) => BlockData | undefined,
): { nodes: CanvasNodeLike[]; edges: CanvasEdgeLike[] } | { reason: string } {
  const inner = nodes.filter((n) => selectedIds.has(n.id))
  if (inner.length < 2) return { reason: 'Select at least two parts to group into a block.' }

  const innerEdges = edges.filter((e) => edgeInsideSelection(e, selectedIds))
  const boundaryEdges = edges.filter((e) => selectedIds.has(e.source) !== selectedIds.has(e.target))
  const outsideEdges = edges.filter((e) => !selectedIds.has(e.source) && !selectedIds.has(e.target))

  // Selection bounding box → the block node's position and the port sides.
  const minX = Math.min(...inner.map((n) => n.position.x))
  const minY = Math.min(...inner.map((n) => n.position.y))
  const maxX = Math.max(...inner.map((n) => n.position.x))
  const maxY = Math.max(...inner.map((n) => n.position.y))
  const centerX = inner.reduce((s, n) => s + n.position.x, 0) / inner.length
  const centerY = inner.reduce((s, n) => s + n.position.y, 0) / inner.length
  // Half-extents normalize the side test so a wide-but-short selection doesn't shove every pin to top/bottom.
  const halfW = (maxX - minX) / 2
  const halfH = (maxY - minY) / 2

  // Ports: one per distinct INTERNAL terminal touched by a boundary wire.
  const ports: BlockPort[] = []
  const portByTerminal = new Map<string, BlockPort>()
  const portFor = (nodeId: string, handleId: string): BlockPort => {
    const key = terminalKey(nodeId, handleId)
    const existing = portByTerminal.get(key)
    if (existing) return existing
    const node = inner.find((n) => n.id === nodeId)
    // Spread pins across all FOUR edges by where the terminal sits in the selection — each lands on the
    // nearest edge of the bounding box (a part on top exits on the top edge, etc.), instead of every pin
    // cramming onto left/right. Users can still drag any pin to another edge afterwards (onEditBlockPort).
    const dx = ((node?.position.x ?? centerX) - centerX) / (halfW || 1)
    const dy = ((node?.position.y ?? centerY) - centerY) / (halfH || 1)
    const side: BlockPort['side'] =
      Math.abs(dx) >= Math.abs(dy) ? (dx <= 0 ? 'left' : 'right') : dy <= 0 ? 'top' : 'bottom'
    const port: BlockPort = {
      id: `port_${ports.length + 1}`,
      label: `${nodeId} · ${handleId.replace(/_/g, ' ')}`,
      side,
      inner: { nodeId, handleId },
    }
    ports.push(port)
    portByTerminal.set(key, port)
    return port
  }

  const rewiredBoundary = boundaryEdges.map((edge) => {
    const sourceInside = selectedIds.has(edge.source)
    const port = sourceInside
      ? portFor(edge.source, edge.sourceHandle ?? '')
      : portFor(edge.target, edge.targetHandle ?? '')
    return sourceInside
      ? { ...edge, source: blockId, sourceHandle: port.id }
      : { ...edge, target: blockId, targetHandle: port.id }
  })

  // Order each edge's pins by position ALONG that edge (left/right by y, top/bottom by x), so blockLayout
  // stacks them in the order they sit in the circuit — never floating or scrambled.
  const alongCoord = (p: BlockPort) => {
    const node = inner.find((n) => n.id === p.inner.nodeId)
    return p.side === 'left' || p.side === 'right'
      ? (node?.position.y ?? 0)
      : (node?.position.x ?? 0)
  }
  ports.sort((a, b) => alongCoord(a) - alongCoord(b))

  const block: BlockData = {
    name,
    origin: { x: minX, y: minY },
    nodes: inner.map(capturePart),
    edges: innerEdges.map(captureWire),
    ports,
  }
  block.ports = ports.map((port) => resolvedBlockPort(block, port, resolveCustom))

  const blockNode: CanvasNodeLike = {
    id: blockId,
    type: 'block',
    position: { x: minX, y: minY },
    data: { definition: 'block', label: name, block },
  }

  return {
    nodes: [...nodes.filter((n) => !selectedIds.has(n.id)), blockNode],
    edges: [...outsideEdges, ...rewiredBoundary],
  }
}

export function visitCanvasIds(
  nodes: readonly { id: string; data: Record<string, unknown> }[],
  edges: readonly { id: string }[],
  visitId: (id: string) => void,
): void {
  const seen = new Set<BlockData>()
  const visitBlock = (block: BlockData) => {
    if (seen.has(block)) return
    seen.add(block)
    for (const n of block.nodes) {
      visitId(n.id)
      if (n.block) visitBlock(n.block)
    }
    for (const edge of block.edges) visitId(edge.id)
  }
  for (const n of nodes) {
    visitId(n.id)
    if (n.data.block) visitBlock(n.data.block as BlockData)
  }
  for (const edge of edges) visitId(edge.id)
}

// Internal IDs are local to their block. When two instances are ungrouped,
// keep non-conflicting IDs and point every affected terminal at the new one.
function restoredIds(existing: { id: string }[], inner: { id: string }[], reserved: Set<string>) {
  const taken = new Set(existing.map((item) => item.id))
  const renamed = new Map<string, string>()
  let next = 1
  for (const { id } of inner) {
    if (!taken.has(id)) continue
    let candidate = `${id}_${next++}`
    while (reserved.has(candidate)) candidate = `${id}_${next++}`
    reserved.add(candidate)
    renamed.set(id, candidate)
  }
  return (id: string) => renamed.get(id) ?? id
}

/**
 * Explode a block back into its parts — the exact inverse of grouping. If the
 * block node was moved since grouping, the internals move with it (offset by
 * the block's displacement). Boundary wires re-attach to the real internal
 * terminals their ports stood for.
 */
export function ungroupBlock(
  nodes: CanvasNodeLike[],
  edges: CanvasEdgeLike[],
  blockNodeId: string,
): { nodes: CanvasNodeLike[]; edges: CanvasEdgeLike[] } | { reason: string } {
  const blockNode = nodes.find((n) => n.id === blockNodeId)
  const block = blockNode?.data.block
  if (!blockNode || !block) return { reason: 'That is not a block.' }
  const dx = blockNode.position.x - block.origin.x
  const dy = blockNode.position.y - block.origin.y

  const outside = nodes.filter((n) => n.id !== blockNodeId)
  const reserved = new Set<string>()
  visitCanvasIds(nodes, edges, (id) => reserved.add(id))
  const partId = restoredIds(outside, block.nodes, reserved)
  const wireId = restoredIds(edges, block.edges, reserved)
  const restored: CanvasNodeLike[] = block.nodes.map((n) => ({
    id: partId(n.id),
    type: n.block ? 'block' : n.definition === 'junction' ? 'junction' : 'device',
    position: { x: n.x + dx, y: n.y + dy },
    data: { ...partData(n), label: n.block?.name ?? partId(n.id) },
  }))
  const restoredEdges: CanvasEdgeLike[] = block.edges.map((e) => ({
    id: wireId(e.id),
    source: partId(e.source),
    sourceHandle: e.sourceHandle,
    target: partId(e.target),
    targetHandle: e.targetHandle,
    type: 'net',
    deletable: true,
    ...wireData(e, dx, dy),
  }))

  const portInner = new Map(block.ports.map((p) => [p.id, p.inner]))
  const rewired = edges.map((edge) => {
    const source = edge.source === blockNodeId && portInner.get(edge.sourceHandle ?? '')
    const target = edge.target === blockNodeId && portInner.get(edge.targetHandle ?? '')
    if (!source && !target) return edge
    return {
      ...edge,
      ...(source ? { source: partId(source.nodeId), sourceHandle: source.handleId } : {}),
      ...(target ? { target: partId(target.nodeId), targetHandle: target.handleId } : {}),
    }
  })
  const ungrouped = {
    nodes: [...outside, ...restored],
    edges: [...rewired, ...restoredEdges],
  }
  // Ungroup is a bulk canvas load wearing a different hat: ONE node becomes every part inside it, and a
  // block that arrived as a synthesized CPU or a recovered chip design holds thousands of them. Checked
  // on the canvas this would produce, and refused the same way "that is not a block" is refused — the
  // block stays exactly as it was, so the user loses nothing by being told no.
  const tooBig = tooBigCanvasToDrawReason(
    ungrouped.nodes,
    ungrouped.edges.length,
    'The block was left as it is.',
  )
  if (tooBig !== undefined) return { reason: tooBig }
  return ungrouped
}

/**
 * Expand every block into its REAL parts for the solve — recursively, with
 * namespaced ids (`blockId.innerId`), and boundary wires routed to the real
 * internal terminals. The solver only ever sees primitive parts: a block is
 * structure, never a model.
 */
export function flattenBlocks(
  nodes: CanvasNodeLike[],
  edges: CanvasEdgeLike[],
  stopAt?: (block: BlockData) => boolean,
): {
  nodes: CanvasNodeLike[]
  edges: CanvasEdgeLike[]
  portTarget: Map<string, { nodeId: string; handleId: string }>
} {
  const flatNodes: CanvasNodeLike[] = []
  const flatEdges: CanvasEdgeLike[] = []
  // port lookup per block node: portId → namespaced inner endpoint
  const portTarget = new Map<string, { nodeId: string; handleId: string }>()

  for (const node of nodes) {
    const block = node.data.block
    // stopAt lets a caller treat certain blocks (e.g. logic gates) as LEAVES — kept whole instead of
    // expanded to their transistors, so the logic simulator can evaluate them as boolean gates.
    if (!block || stopAt?.(block)) {
      flatNodes.push(node)
      continue
    }
    const prefix = `${node.id}.`
    // Apply the same displacement as ungrouping, including nested wire bends.
    const dx = node.position.x - block.origin.x
    const dy = node.position.y - block.origin.y
    const innerNodes: CanvasNodeLike[] = block.nodes.map((n) => ({
      id: `${prefix}${n.id}`,
      position: { x: n.x + dx, y: n.y + dy },
      data: partData(n),
    }))
    const innerEdges: CanvasEdgeLike[] = block.edges.map((e) => ({
      id: `${prefix}${e.id}`,
      source: `${prefix}${e.source}`,
      sourceHandle: e.sourceHandle,
      target: `${prefix}${e.target}`,
      targetHandle: e.targetHandle,
      ...wireData(e, dx, dy),
    }))
    // Recurse — a block inside a block flattens the same way (carrying the same stop predicate).
    const expanded = flattenBlocks(innerNodes, innerEdges, stopAt)
    // Appended one at a time, not spread: `push(...arr)` passes every element as a separate argument, and a
    // real design overruns the argument limit. Measured — a flattened Intel 8080 (10,068 gates, ~57,000 parts
    // once expanded) threw "Maximum call stack size exceeded" here and the whole editor fell back to its
    // error page, while a 3,525-gate design a third the size flattened fine.
    for (const inner of expanded.nodes) flatNodes.push(inner)
    for (const inner of expanded.edges) flatEdges.push(inner)
    for (const port of block.ports) {
      // If the inner endpoint is itself a nested block's port, chain through the recursion's
      // resolution so the outer port lands on the real terminal, not the now-flattened block.
      const innerNode = `${prefix}${port.inner.nodeId}`
      const chained = expanded.portTarget.get(terminalKey(innerNode, port.inner.handleId))
      portTarget.set(
        terminalKey(node.id, port.id),
        chained ?? { nodeId: innerNode, handleId: port.inner.handleId },
      )
    }
  }

  for (const edge of edges) {
    let source = edge.source
    let sourceHandle = edge.sourceHandle ?? null
    let target = edge.target
    let targetHandle = edge.targetHandle ?? null
    const fromPort = portTarget.get(terminalKey(source, sourceHandle ?? ''))
    if (fromPort) {
      source = fromPort.nodeId
      sourceHandle = fromPort.handleId
    }
    const toPort = portTarget.get(terminalKey(target, targetHandle ?? ''))
    if (toPort) {
      target = toPort.nodeId
      targetHandle = toPort.handleId
    }
    flatEdges.push({ ...edge, source, sourceHandle, target, targetHandle })
  }

  return { nodes: flatNodes, edges: flatEdges, portTarget }
}

/**
 * Validation bubbles up the hierarchy (per the object model): a failure on an
 * internal part (`block_1.mn`) also marks the block node itself, so the user
 * sees the problem without descending.
 */
export function bubbleBlockHealth<T extends { failed?: boolean; note?: string }>(
  health: Map<string, T>,
): Map<string, T> {
  const bubbled = new Map(health)
  for (const [id, entry] of health) {
    const dot = id.indexOf('.')
    if (dot <= 0 || !entry.failed) continue
    const blockId = id.slice(0, dot)
    const existing = bubbled.get(blockId)
    const note = `inside: ${id.slice(dot + 1)}${entry.note ? ` — ${entry.note}` : ''}`
    bubbled.set(blockId, {
      ...(existing ?? ({} as T)),
      failed: true,
      note: existing?.note ? `${existing.note} · ${note}` : note,
    } as T)
  }
  return bubbled
}

/**
 * Meter aliases: probing a block's PORT reads the real internal terminal it
 * stands for. Returns `${blockId}/${portId}` → `${blockId}.${nodeId}/${handleId}`
 * pairs for every block on the canvas (recursing into nested blocks is not
 * needed — only top-level ports are probeable handles).
 */
/** Resolve a block port to the REAL flattened terminal it maps to, DESCENDING through nested sub-blocks
 *  (e.g. AND.out → its inverter sub-block's out → that inverter's pmos drain). The flatten namespaces
 *  nested ids the same way (`a.b.c`), so the resolved key lines up with the world instance's terminal. */
function resolveBlockPortTerminal(block: BlockData, handleId: string, prefix: string): string {
  const port = block.ports.find((p) => p.id === handleId)
  if (!port) return terminalKey(prefix, handleId)
  const inner = block.nodes.find((n) => n.id === port.inner.nodeId)
  if (inner?.block) {
    return resolveBlockPortTerminal(
      inner.block,
      port.inner.handleId,
      `${prefix}.${port.inner.nodeId}`,
    )
  }
  return terminalKey(`${prefix}.${port.inner.nodeId}`, port.inner.handleId)
}

export function blockPortAliases(nodes: CanvasNodeLike[]): { outer: string; inner: string }[] {
  const aliases: { outer: string; inner: string }[] = []
  for (const node of nodes) {
    const block = node.data.block
    if (!block) continue
    for (const port of block.ports) {
      aliases.push({
        outer: terminalKey(node.id, port.id),
        inner: resolveBlockPortTerminal(block, port.id, node.id),
      })
    }
  }
  return aliases
}

/** Fresh ids for a dropped copy of a block — internals remapped consistently. */
export function cloneBlockData(block: BlockData, suffix: string): BlockData {
  // Display faces read their LEDs by fixed local names. Each enclosing instance
  // already contributes its own namespace, so keep those names intact.
  if (block.display) return structuredClone(block)
  const rename = (id: string) => `${id}_${suffix}`
  return {
    ...block,
    ...(block.size ? { size: { ...block.size } } : {}),
    origin: { ...block.origin },
    nodes: block.nodes.map((n) => ({
      ...n,
      id: rename(n.id),
      ...(n.parameters ? { parameters: JSON.parse(JSON.stringify(n.parameters)) } : {}),
      ...(n.block ? { block: cloneBlockData(n.block, suffix) } : {}),
    })),
    edges: block.edges.map((e) => ({
      ...e,
      id: rename(e.id),
      source: rename(e.source),
      target: rename(e.target),
      ...(e.waypoints ? { waypoints: e.waypoints.map((w) => ({ ...w })) } : {}),
    })),
    ports: block.ports.map((p) => ({
      ...p,
      ...(p.enable ? { enable: { ...p.enable } } : {}),
      inner: { nodeId: rename(p.inner.nodeId), handleId: p.inner.handleId },
    })),
    ...(block.electricalTests ? { electricalTests: structuredClone(block.electricalTests) } : {}),
    ...(block.tests
      ? {
          tests: block.tests.map((test) => ({
            ...test,
            inputs: { ...test.inputs },
            expected: Object.fromEntries(
              Object.entries(test.expected).map(([signal, values]) => [signal, [...values]]),
            ),
          })),
        }
      : {}),
  }
}
