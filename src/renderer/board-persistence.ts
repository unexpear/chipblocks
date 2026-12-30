import type { CircuitFile, SavedPlacement } from './circuit-file.ts'
import type { Footprint } from './footprint.ts'
import type { BoardPoint, BoardSide, Recess } from './pcb-board.ts'
import { sanitizeCopper } from './pcb-route.ts'
import { DEFAULT_STACKUP_OPTIONS, sanitizeStackup } from './pcb-stackup.ts'
import { validateUserFootprint } from './user-footprint-validate.ts'

type BoardFields = Pick<
  CircuitFile,
  | 'placements'
  | 'boardProfile'
  | 'vScoredSides'
  | 'stackup'
  | 'traces'
  | 'vias'
  | 'userFootprints'
  | 'recesses'
>
type BoardResult = { ok: true; board: BoardFields } | { ok: false; reason: string }

const validSides: BoardSide[] = ['top', 'bottom', 'left', 'right']
const isPoint = (p: unknown): p is BoardPoint => {
  const point = p as Partial<BoardPoint> | null
  return Number.isFinite(point?.x) && Number.isFinite(point?.y)
}

function isRecess(value: unknown, thickness: number): value is Recess {
  const cut = value as Recess
  return (
    isPoint(cut) &&
    (cut.side === 'top' || cut.side === 'bottom') &&
    Number.isFinite(cut.w) &&
    cut.w > 0 &&
    Number.isFinite(cut.h) &&
    cut.h > 0 &&
    Number.isFinite(cut.x + cut.w) &&
    Number.isFinite(cut.y + cut.h) &&
    Number.isFinite(cut.depthMm) &&
    cut.depthMm > 0 &&
    cut.depthMm < thickness
  )
}

function refused(field: string): BoardResult {
  return {
    ok: false,
    reason: `Invalid board ${field}. Check the board data before saving. The file was left unchanged.`,
  }
}

/** Versions 1 and 2 recovered usable entries from damaged optional fields. New boards must
 * survive an entire read/write cycle without dropping copper, a cut or an assigned package. */
export function readBoardFields(
  raw: Record<string, unknown>,
  partIds: ReadonlySet<string>,
  strict: boolean,
): BoardResult {
  const {
    placements,
    vScoredSides,
    boardProfile,
    stackup,
    traces,
    vias,
    userFootprints,
    recesses,
  } = raw
  const spots = Array.isArray(placements)
    ? placements.filter(
        (p): p is SavedPlacement =>
          typeof p?.id === 'string' && typeof p.rotation === 'number' && isPoint(p),
      )
    : []
  const sides = Array.isArray(vScoredSides)
    ? validSides.filter((s) => vScoredSides.includes(s))
    : []
  const points = (boardProfile as { points?: unknown } | undefined)?.points
  const outline = Array.isArray(points) ? points.filter(isPoint).map(({ x, y }) => ({ x, y })) : []
  const footprints = Array.isArray(userFootprints)
    ? userFootprints.map(validateUserFootprint).filter((f): f is Footprint => f !== null)
    : []
  const copper = sanitizeCopper(traces, vias)
  const options = sanitizeStackup(stackup)
  if (strict) {
    for (const [name, source, kept] of [
      ['placements', placements, spots],
      ['V-scored edges', vScoredSides, sides],
      ['traces', traces, copper.traces],
      ['vias', vias, copper.vias],
      ['footprints', userFootprints, footprints],
    ] as const) {
      if (source !== undefined && (!Array.isArray(source) || source.length !== kept.length))
        return refused(name)
    }
    const placed = new Set<string>()
    for (const p of spots) {
      if (!partIds.has(p.id) || placed.has(p.id) || ![0, 90, 180, 270].includes(p.rotation))
        return refused(`placement for “${p.id}”`)
      placed.add(p.id)
    }
    if (new Set(footprints.map((fp) => fp.id)).size !== footprints.length)
      return refused('footprints with duplicate IDs')
    if (
      boardProfile !== undefined &&
      (!Array.isArray(points) || points.length < 3 || points.length !== outline.length)
    )
      return refused('outline')
    if (stackup !== undefined) {
      const saved = stackup as Record<string, unknown>
      if (
        !options ||
        saved.thicknessMm !== options.thicknessMm ||
        saved.copperWeight !== options.copperWeight ||
        saved.surfaceFinish !== options.surfaceFinish ||
        saved.copperLayers !== options.copperLayers
      )
        return refused('stack-up')
    }
    if (
      copper.traces.some((t) => !t.net.trim()) ||
      copper.vias.some((v) => !v.net.trim() || v.drillMm >= v.diameterMm)
    )
      return refused('copper')
  }
  const cuts: Recess[] = []
  if (recesses !== undefined) {
    if (!strict || !Array.isArray(recesses)) return refused('recess list')
    const thickness = (options ?? DEFAULT_STACKUP_OPTIONS).thicknessMm
    for (const cut of recesses) {
      if (!isRecess(cut, thickness)) return refused(`recess ${cuts.length + 1}`)
      const { x, y, w, h, depthMm, side } = cut
      cuts.push({ x, y, w, h, depthMm, side })
    }
  }
  return {
    ok: true,
    board: {
      ...(spots.length ? { placements: spots } : {}),
      ...(sides.length ? { vScoredSides: sides } : {}),
      ...(outline.length >= 3 ? { boardProfile: { points: outline } } : {}),
      ...(footprints.length ? { userFootprints: footprints } : {}),
      ...(options ? { stackup: options } : {}),
      ...(copper.traces.length ? { traces: copper.traces } : {}),
      ...(copper.vias.length ? { vias: copper.vias } : {}),
      ...(cuts.length ? { recesses: cuts } : {}),
    },
  }
}
