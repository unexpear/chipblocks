import { roundRectRadiusMm } from './footprint.ts'
import type { Airwire, BoardPoint, PadBox, Ratsnest } from './pcb-board.ts'
import type { BoardRouting, CopperLayer, Via } from './pcb-route.ts'

// Every supported pad and orthogonal trace is a rectangle swept by a circle.
// A trace's rectangle is its centreline, and a via's rectangle is a single point.
type Copper = {
  net: string
  layer: CopperLayer | 'all'
  x0: number
  x1: number
  y0: number
  y1: number
  radius: number
  pad?: string
}

function padCopper(pad: PadBox): Copper {
  const half = Math.min(pad.w, pad.h) / 2
  const radius =
    pad.shape === 'roundrect'
      ? roundRectRadiusMm(pad.w, pad.h)
      : pad.shape === 'circle' || pad.shape === 'oval'
        ? half
        : 0
  const dx = pad.shape === 'circle' ? pad.w / 2 : radius
  const dy = pad.shape === 'circle' ? pad.h / 2 : radius
  return {
    net: pad.net,
    pad: pad.pad,
    layer: pad.throughHole ? 'all' : 'top',
    x0: pad.x + dx,
    x1: pad.x + pad.w - dx,
    y0: pad.y + dy,
    y1: pad.y + pad.h - dy,
    radius,
  }
}

function overlaps(a: Copper, b: Copper): boolean {
  if (a.layer !== 'all' && b.layer !== 'all' && a.layer !== b.layer) return false
  const dx = Math.max(a.x0 - b.x1, b.x0 - a.x1)
  const dy = Math.max(a.y0 - b.y1, b.y0 - a.y1)
  if (dx < 0 && dy < 0) return true
  // Mere tangency has no conducting area.
  return Math.hypot(Math.max(0, dx), Math.max(0, dy)) < a.radius + b.radius - 1e-10
}

function viaCopper(via: Via): Copper {
  const { x, y } = via.at
  return {
    net: via.net,
    layer: 'all',
    x0: x,
    x1: x,
    y0: y,
    y1: y,
    radius: via.diameterMm / 2,
  }
}

/** The flashed via land is circular. Its bounding-box corners carry no copper. */
export function viaOverlapsPad(via: Via, pad: PadBox): boolean {
  return overlaps(viaCopper(via), padCopper(pad))
}

// Compare pad centres at the writer's six-decimal mm precision. Contact itself
// uses copper extents. It never depends on snapping two endpoints to a grid.
const padKey = (net: string, p: BoardPoint) =>
  `${net}:${Math.round(p.x * 1e6)}:${Math.round(p.y * 1e6)}`
const finitePoint = (p: BoardPoint) => Number.isFinite(p.x) && Number.isFinite(p.y)
const positive = (n: number) => Number.isFinite(n) && n > 0

/** Check the placed pad inventory even if the router reports no remaining airwires. */
export function inspectBoardCopper(ratsnest: Ratsnest, routing: BoardRouting) {
  const shapes: Copper[] = []
  const problems = new Set<string>()
  for (const pad of ratsnest.padBoxes) {
    if (!finitePoint(pad) || !positive(pad.w) || !positive(pad.h) || !pad.net.trim()) {
      problems.add(`Pad ${pad.pad} has invalid geometry or no net identity.`)
      continue
    }
    if (pad.throughHole && pad.plated === false) {
      if (!pad.net.startsWith('unconnected:'))
        problems.add(`Non-plated hole ${pad.pad} cannot connect net ${pad.net}.`)
      continue
    }
    shapes.push(padCopper(pad))
  }
  for (const via of routing.vias) {
    if (
      !finitePoint(via.at) ||
      !positive(via.diameterMm) ||
      !positive(via.drillMm) ||
      via.diameterMm <= via.drillMm
    ) {
      problems.add(`Invalid via on net ${via.net}.`)
      continue
    }
    shapes.push(viaCopper(via))
  }
  for (const trace of routing.traces) {
    if (!positive(trace.widthMm) || trace.points.length < 2 || !trace.points.every(finitePoint)) {
      problems.add(`Invalid trace on net ${trace.net}.`)
      continue
    }
    for (let i = 1; i < trace.points.length; i++) {
      const a = trace.points[i - 1]
      const b = trace.points[i]
      if (!a || !b) continue
      if (a.x !== b.x && a.y !== b.y) {
        problems.add(
          `Net ${trace.net} contains a diagonal segment outside the supported orthogonal routing rules.`,
        )
        continue
      }
      shapes.push({
        net: trace.net,
        layer: trace.layer,
        x0: Math.min(a.x, b.x),
        x1: Math.max(a.x, b.x),
        y0: Math.min(a.y, b.y),
        y1: Math.max(a.y, b.y),
        radius: trace.widthMm / 2,
      })
    }
  }

  const left = (shape: Copper) => shape.x0 - shape.radius
  shapes.sort((a, b) => left(a) - left(b))
  const parents = shapes.map((_, index) => index)
  const root = (index: number) => {
    while (parents[index] !== index) {
      const next = parents[index] as number
      parents[index] = parents[next] as number
      index = next
    }
    return index
  }
  for (const [i, a] of shapes.entries()) {
    for (let j = i + 1; j < shapes.length; j++) {
      const b = shapes[j]
      if (!b || left(b) >= a.x1 + a.radius) break
      if (!overlaps(a, b)) continue
      if (a.net === b.net) parents[root(i)] = root(j)
      else problems.add(`Copper on nets ${a.net} and ${b.net} overlaps.`)
    }
  }
  const pads = new Map<string, number>()
  const netAnchors = new Map<string, number>()
  const anchored = new Set<number>()
  const opens: { net: string; at: BoardPoint; message: string }[] = []
  const reported = new Set(routing.unrouted.map((wire) => wire.net))
  for (const [i, shape] of shapes.entries()) {
    if (shape.pad === undefined) continue
    const at = { x: (shape.x0 + shape.x1) / 2, y: (shape.y0 + shape.y1) / 2 }
    const group = root(i)
    pads.set(padKey(shape.net, at), group)
    if (!shape.net.startsWith('unconnected:')) anchored.add(group)
    const first = netAnchors.get(shape.net)
    if (first === undefined) netAnchors.set(shape.net, group)
    else if (first !== group && !reported.has(shape.net)) {
      reported.add(shape.net)
      const message = `Net ${shape.net} is not fully connected. Pad ${shape.pad} has no copper path to the other pads. Check trace ends and layer changes.`
      opens.push({ net: shape.net, at, message })
      problems.add(message)
    }
  }
  for (const [i, shape] of shapes.entries()) {
    if (shape.pad === undefined && !anchored.has(root(i)))
      problems.add(`Copper on net ${shape.net} is disconnected from every assigned pad.`)
  }
  const connected = (wire: Airwire) => {
    const start = pads.get(padKey(wire.net, wire.from))
    return start !== undefined && start === pads.get(padKey(wire.net, wire.to))
  }
  for (const wire of ratsnest.airwires) {
    if (!pads.has(padKey(wire.net, wire.from)) || !pads.has(padKey(wire.net, wire.to)))
      problems.add(`A connection on net ${wire.net} has no matching pad at one or both ends.`)
  }
  return { connected, problems: [...problems], opens }
}
