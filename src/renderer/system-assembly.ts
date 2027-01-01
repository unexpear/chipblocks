import { boardFabStateFromFile } from './board-fab-seed.ts'
import { boardPartOfNode } from './board-parts.ts'
import { fabricationBounds } from './footprint.ts'
import type { Vec3 } from './pcb-3d.ts'
import {
  type Board,
  type BoardPoint,
  deriveBoard,
  footprintByPlacement,
  placePoint,
  profileBBox,
} from './pcb-board.ts'
import { buildStackup } from './pcb-stackup.ts'
import {
  type BoardPose,
  MM_LIMIT,
  type Mount,
  readAssembly,
  type SystemAssemblyLayout,
} from './system-assembly-data.ts'
import {
  type Endpoint,
  endpointKey,
  type SystemBoard,
  type SystemCable,
  type SystemDesign,
} from './system-model.ts'

export { type BoardPose, MM_LIMIT, type Mount, readAssembly, type SystemAssemblyLayout }

const axes = ['x', 'y', 'z'] as const
function pcb(source: SystemBoard) {
  const state = boardFabStateFromFile(source.circuit)
  const parts = source.circuit.nodes.map((n) => boardPartOfNode({ id: n.id, data: n }))
  const board = deriveBoard(parts, state.placements)
  if (state.boardProfile) {
    board.profile = state.boardProfile
    board.outline = profileBBox(state.boardProfile)
  }
  const stackup = buildStackup(state.stackup)
  return { board, stackup, state }
}

const bounded = (n: number) =>
  Number.isFinite(n) ? Math.max(1, Math.min(MM_LIMIT, Math.ceil(n))) : 1

// Editable layout choices. These are design targets, not part specifications.
export function defaultAssembly(design: SystemDesign): SystemAssemblyLayout {
  const boards = design.boards.map(pcb)
  const width = Math.ceil(Math.max(0, ...boards.map((b) => b.board.outline.w))) + 12
  const depth = Math.ceil(Math.max(0, ...boards.map((b) => b.board.outline.h))) + 12
  const columns = Math.max(1, Math.ceil(Math.sqrt(boards.length)))
  const poses: BoardPose[] = design.boards.map(({ id }, i) => ({
    boardId: id,
    x: bounded(6 + (i % columns) * width),
    y: bounded(6 + Math.floor(i / columns) * depth),
    z: 5,
    rotation: 0,
    mounts: [],
  }))
  const top = Math.max(
    0,
    ...boards.map(
      ({ board, stackup }) =>
        board.placements.reduce((max, p) => {
          const body = footprintByPlacement(p)?.body3d
          return body
            ? Math.max(max, body.heightMm + body.standoffMm + (body.pinPosts?.heightMm ?? 0))
            : max
        }, 0) + stackup.thicknessMm,
    ),
  )
  const enclosure = {
    x: bounded(columns * width),
    y: bounded(Math.max(1, Math.ceil(boards.length / columns)) * depth),
    z: bounded(top + 17),
  }
  return { enclosure, clearanceMm: 1, poses, routes: [] }
}

export function pruneAssembly(design: SystemDesign): SystemDesign {
  const { assembly, boards, cables } = design
  if (!assembly) return design
  const poses = assembly.poses.filter((p) => boards.some((b) => b.id === p.boardId))
  if (poses.length !== boards.length) {
    const auto = defaultAssembly(design)
    poses.push(...auto.poses.filter((p) => !poses.some((q) => q.boardId === p.boardId)))
  }
  return {
    ...design,
    assembly: {
      ...assembly,
      poses,
      routes: assembly.routes.filter((r) => cables.some((c) => c.id === r.cableId)),
    },
  }
}

type Box = { lo: Vec3; hi: Vec3 }
type Post = Box & { center: BoardPoint; mount: Mount }
type Hole = BoardPoint & { diameter: number }
export type InstalledBoard = ReturnType<typeof pcb> & {
  source: SystemBoard
  pose: BoardPose
  slab: Box
  bounds: Box
  holes: Hole[]
  posts: Post[]
  pins: Map<string, Vec3>
  packages: Box[]
  unknown: string[]
}

export function toAssembly(board: Board, pose: BoardPose, point: Vec3): Vec3 {
  const { x, y, w, h } = board.outline
  const u = point.x - x,
    v = point.y - y
  const offset =
    pose.rotation === 0
      ? ([u, v] as const)
      : pose.rotation === 90
        ? ([h - v, u] as const)
        : pose.rotation === 180
          ? ([w - u, h - v] as const)
          : ([v, w - u] as const)
  return { x: pose.x + offset[0], y: pose.y + offset[1], z: pose.z + point.z }
}

function installed(source: SystemBoard, pose: BoardPose): InstalledBoard {
  const physical = pcb(source)
  const { board, stackup } = physical
  const { w, h } = board.outline
  const quarter = pose.rotation % 180 !== 0
  const { x, y, z } = pose
  const slab = {
    lo: { x, y, z },
    hi: { x: x + (quarter ? h : w), y: y + (quarter ? w : h), z: z + stackup.thicknessMm },
  }
  const bounds = { lo: { ...slab.lo }, hi: { ...slab.hi } }
  const holes: Hole[] = []
  const pins = new Map<string, Vec3>()
  const packages: Box[] = []
  const unknown: string[] = []
  const posts = pose.mounts.map((mount) => {
    const center = toAssembly(board, pose, { ...mount, z: 0 })
    const r = mount.postMm / 2
    return {
      mount,
      center,
      lo: { x: center.x - r, y: center.y - r, z: 0 },
      hi: { x: center.x + r, y: center.y + r, z: pose.z },
    }
  })
  for (const p of board.placements) {
    const fp = footprintByPlacement(p)
    const body = fp?.body3d
    const fab = fp && fabricationBounds(fp)
    const height =
      stackup.thicknessMm +
      (body ? body.heightMm + body.standoffMm + (body.pinPosts?.heightMm ?? 0) : 0)
    if (fab && body) {
      const corner = (x: number, y: number, z: number) =>
        toAssembly(board, pose, { ...placePoint(p, { x, y }), z })
      const a = corner(fab.x, fab.y, stackup.thicknessMm),
        b = corner(fab.x + fab.w, fab.y + fab.h, height)
      const box = {
        lo: { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), z: a.z },
        hi: { x: Math.max(a.x, b.x), y: Math.max(a.y, b.y), z: b.z },
      }
      for (const k of axes) {
        bounds.lo[k] = Math.min(bounds.lo[k], box.lo[k])
        bounds.hi[k] = Math.max(bounds.hi[k], box.hi[k])
      }
      packages.push(box)
    } else unknown.push(p.designator ?? p.partId)
    for (const pad of fp?.pads ?? []) {
      const center = placePoint(p, pad.center)
      if (pad.type === 'through_hole' && pad.plated === false && pad.holeDiameter)
        holes.push({ ...center, diameter: pad.holeDiameter })
    }
    for (const connector of source.connectors)
      for (const pin of connector.pins) {
        if (
          pin.partId !== p.partId ||
          pin.footprintId !== fp?.id ||
          p.padMap?.get(pin.terminal) !== pin.pad
        )
          continue
        const pad = fp.pads.find((item) => item.id === pin.pad)
        if (!pad) continue
        const key = endpointKey({ boardId: source.id, connectorId: connector.id, pinId: pin.id })
        pins.set(
          key,
          toAssembly(board, pose, {
            ...placePoint(p, pad.center),
            z: body?.pinPosts ? height : stackup.thicknessMm,
          }),
        )
      }
  }
  return { ...physical, source, pose, slab, bounds, posts, holes, pins, packages, unknown }
}

const EPS = 1e-7
function close(a: Box, b: Box, gap = 0) {
  return axes.every((k) => a.lo[k] < b.hi[k] + gap - EPS && b.lo[k] < a.hi[k] + gap - EPS)
}
function inside(box: Box, enclosure: Vec3, gap: number) {
  return axes.every((k) => box.lo[k] >= gap - EPS && box.hi[k] <= enclosure[k] - gap + EPS)
}

// Intersection of the open slabs on each axis, allowing contact on a connector face.
function crosses(a: Vec3, b: Vec3, box: Box) {
  let near = 0,
    far = 1
  for (const k of axes) {
    const delta = b[k] - a[k]
    if (Math.abs(delta) < EPS) {
      if (a[k] <= box.lo[k] + EPS || a[k] >= box.hi[k] - EPS) return false
      continue
    }
    const t0 = (box.lo[k] + EPS - a[k]) / delta,
      t1 = (box.hi[k] - EPS - a[k]) / delta
    near = Math.max(near, Math.min(t0, t1))
    far = Math.min(far, Math.max(t0, t1))
    if (near >= far) return false
  }
  return true
}

function mountingProblems(
  boards: InstalledBoard[],
  { enclosure, clearanceMm }: SystemAssemblyLayout,
) {
  const problems: string[] = []
  const prior: Post[] = []
  for (const [i, b] of boards.entries()) {
    const label = b.source.name
    if (!inside(b.bounds, enclosure, clearanceMm))
      problems.push(`${label} exceeds the enclosure or wall clearance.`)
    for (const other of boards.slice(i + 1)) {
      if (close(b.bounds, other.bounds, clearanceMm))
        problems.push(`${label} and ${other.source.name} overlap or lack clearance.`)
    }
    for (const [index, post] of b.posts.entries()) {
      const m = post.mount
      const hole = b.holes.find((h) => Math.hypot(h.x - m.x, h.y - m.y) < EPS)
      const name = `${label} · post ${index + 1}`
      if (!hole) problems.push(`${name} needs a matching non-plated mounting hole in the PCB.`)
      else if (hole.diameter < m.screwMm || hole.diameter >= m.postMm)
        problems.push(`${name} does not fit the hole diameter.`)
      if (m.postMm <= m.screwMm || post.hi.z <= 0 || !inside(post, enclosure, 0))
        problems.push(`${name} has invalid dimensions or location.`)
      if (prior.some((p) => close(p, post))) problems.push(`${name} overlaps another post.`)
      const hit = boards.find((other) => other !== b && close(post, other.bounds, clearanceMm))
      if (hit) problems.push(`${name} conflicts with ${hit.source.name}.`)
      prior.push(post)
    }
  }
  return problems
}

export type AssemblyPath = {
  cable: SystemCable
  start: Vec3
  end: Vec3
  points: Vec3[]
  lengthMm: number
}

export function inspectAssembly(design: SystemDesign, layout: SystemAssemblyLayout) {
  const boards = design.boards.map((b) => {
    const pose = layout.poses.find((p) => p.boardId === b.id)
    if (!pose) throw new Error(`Place ${b.name} in the enclosure.`)
    return installed(b, pose)
  })
  const anchor = (e: Endpoint) =>
    boards.find((b) => b.source.id === e.boardId)?.pins.get(endpointKey(e))
  const problems = mountingProblems(boards, layout)
  const paths: AssemblyPath[] = []
  for (const cable of design.cables) {
    const start = anchor(cable.from),
      end = anchor(cable.to)
    if (!start || !end) {
      problems.push(`${cable.name} needs two placed connector pads.`)
      continue
    }
    const bends = layout.routes.find((r) => r.cableId === cable.id)?.bends ?? []
    const points = [start, ...bends, end]
    let lengthMm = 0
    const hits = new Set<string>()
    for (const [i, a] of points.entries()) {
      const b = points[i + 1]
      if (!b) break
      lengthMm += Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z)
      for (const board of boards) {
        if (
          crosses(a, b, board.slab) ||
          board.posts.some((post) => crosses(a, b, post)) ||
          (crosses(a, b, board.bounds) && board.packages.some((p) => crosses(a, b, p)))
        )
          hits.add(board.source.name)
      }
    }
    if (hits.size)
      problems.push(`${cable.name} crosses ${Array.from(hits).join(', ')}. Add a bend to clear it.`)
    if (points.some((p) => !inside({ lo: p, hi: p }, layout.enclosure, 0)))
      problems.push(`${cable.name} leaves the enclosure.`)
    if (lengthMm > cable.lengthM * 1000 + EPS)
      problems.push(`${cable.name} is too short. Route needs at least ${Math.ceil(lengthMm)} mm.`)
    paths.push({ cable, start, end, points, lengthMm })
  }
  return { layout, boards, paths, problems }
}

export function assemblyProblems(design: SystemDesign): string[] {
  if (!design.assembly) return []
  try {
    return inspectAssembly(design, readAssembly(design.assembly, design)).problems
  } catch (error) {
    return [String(error)]
  }
}

export const FIT_LIMITS =
  'Checks use rectangular board and known part envelopes, square post bounds and zero-width cable paths. Verify curved edges, fasteners, plug access, underside leads, bend radius, slack and terminations separately.'
export const mmText = (value: number) => String(Number(value.toFixed(4)))
const xyz = (p: Vec3) => axes.map((k) => mmText(p[k])).join(', ')

export function assemblyReport(design: SystemDesign): string {
  if (!design.assembly)
    return 'No physical layout saved. Enclosure fit, mounting and cable reach are unverified.\n'
  const { boards, paths, problems, layout } = inspectAssembly(
    design,
    readAssembly(design.assembly, design),
  )
  const lines = [
    'Physical assembly • dimensions in mm • X, Y, Z from interior minimum corner',
    `Enclosure interior ${xyz(layout.enclosure)} • board clearance ${mmText(layout.clearanceMm)}`,
    FIT_LIMITS,
    'Place boards by their rotated outline minimum corner, Z at the bottom surface. Positive rotations turn +X toward +Y. Posts rise from the enclosure floor.',
  ]
  for (const b of boards) {
    const { source, pose, board, slab } = b
    lines.push(
      '',
      `${JSON.stringify(source.name)} revision ${source.revision} • origin (${xyz(pose)}) • turn ${pose.rotation}°`,
      `PCB before rotation ${mmText(board.outline.w)} × ${mmText(board.outline.h)} × ${mmText(slab.hi.z - slab.lo.z)}`,
    )
    if (b.unknown.length) lines.push(`Body dimensions unverified for ${JSON.stringify(b.unknown)}`)
    if (!b.posts.length) lines.push('No standoffs assigned. Verify mounting separately.')
    for (const { mount, center } of b.posts)
      lines.push(
        `Post at ${mmText(center.x)}, ${mmText(center.y)} • height ${mmText(pose.z)} • post Ø${mount.postMm} • screw Ø${mount.screwMm}`,
      )
    for (const connector of source.connectors)
      for (const pin of connector.pins) {
        const point = b.pins.get(
          endpointKey({ boardId: source.id, connectorId: connector.id, pinId: pin.id }),
        )
        lines.push(
          `${JSON.stringify(connector.name)} / ${JSON.stringify(pin.label)} • pad ${JSON.stringify(pin.pad)} • ${point ? xyz(point) : 'unlocated'}`,
        )
      }
  }
  lines.push(
    '',
    'Paths between pad centres or header post tips • length excludes slack and terminations',
  )
  for (const p of paths)
    lines.push(
      `${JSON.stringify(p.cable.name)} • path ${mmText(p.lengthMm)} • assigned ${mmText(1000 * p.cable.lengthM)} • ${p.points.map((v) => `(${xyz(v)})`).join(' → ')}`,
    )
  lines.push('', ...(problems.length ? problems : ['No modeled conflicts detected.']), '')
  return lines.join('\n')
}
