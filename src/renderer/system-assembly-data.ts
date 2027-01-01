import type { Vec3 } from './pcb-3d.ts'
import type { BoardPoint, Rotation } from './pcb-board.ts'
import type { SystemDesign } from './system-model.ts'

export type Mount = BoardPoint & { postMm: number; screwMm: number }
export type BoardPose = Vec3 & { boardId: string; rotation: Rotation; mounts: Mount[] }
export type SystemAssemblyLayout = {
  enclosure: Vec3
  clearanceMm: number
  poses: BoardPose[]
  routes: { cableId: string; bends: Vec3[] }[]
}

const axes = ['x', 'y', 'z'] as const
const object = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && !!v && !Array.isArray(v)
export const MM_LIMIT = 1_000_000
const mm = (v: unknown): v is number => typeof v === 'number' && Math.abs(v) <= MM_LIMIT
const dimension = (v: unknown) => mm(v) && v > 0
const vec = (v: unknown) => object(v) && axes.every((k) => mm(v[k]))

export function readAssembly(value: unknown, design: SystemDesign): SystemAssemblyLayout {
  const box = object(value) && value.enclosure
  if (
    !object(value) ||
    !object(box) ||
    !axes.every((k) => dimension(box[k])) ||
    !mm(value.clearanceMm) ||
    value.clearanceMm < 0
  )
    throw new Error('Invalid enclosure dimensions or clearance.')
  const ids = new Set(design.boards.map((b) => b.id))
  if (
    !Array.isArray(value.poses) ||
    value.poses.length !== ids.size ||
    !value.poses.every(
      (p) =>
        object(p) &&
        typeof p.boardId === 'string' &&
        ids.delete(p.boardId) &&
        vec(p) &&
        typeof p.rotation === 'number' &&
        [0, 90, 180, 270].includes(p.rotation) &&
        Array.isArray(p.mounts) &&
        p.mounts.length <= 16 &&
        p.mounts.every(
          (m: unknown) =>
            object(m) && mm(m.x) && mm(m.y) && dimension(m.postMm) && dimension(m.screwMm),
        ),
    )
  )
    throw new Error(
      'Invalid mounting data. Give each board one position and a quarter-turn orientation.',
    )
  const cables = new Set(design.cables.map((c) => c.id))
  if (
    !Array.isArray(value.routes) ||
    value.routes.length > cables.size ||
    !value.routes.every(
      (r) =>
        object(r) &&
        typeof r.cableId === 'string' &&
        cables.delete(r.cableId) &&
        Array.isArray(r.bends) &&
        r.bends.length <= 16 &&
        r.bends.every(vec),
    )
  )
    throw new Error('Invalid cable path. Use at most 16 bend points per cable.')
  return value as SystemAssemblyLayout
}
