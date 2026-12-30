import {
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { isFitToViewKey, placedBox, unionBoxes } from './fit-bounds.ts'
import { type Pad, roundRectRadiusMm } from './footprint.ts'
import {
  type Airwire,
  type Board,
  footprintByPlacement,
  outlineRing,
  type PadBox,
  placePoint,
  type Rotation,
  silkReferenceAnchor,
} from './pcb-board.ts'
import { type BoardLayerId, boardLayerIdForCopper, copperTraceColor } from './pcb-layers.ts'
import {
  formatMeasure,
  type Measurement,
  type MeasureUnit,
  measureDelta,
  measureDistanceMm,
} from './pcb-measure.ts'
import { hitCopper, hitPad, hitPlacedPad } from './pcb-pick.ts'
import { ALL_COPPER_LAYERS, type CopperLayer, type CopperTrace, type Via } from './pcb-route.ts'
import { type Bounds, clientToView, fitView, panByPx, type View, zoomAt } from './pcb-viewport.ts'
import { placedLandOf } from './placement-footprint.ts'
import {
  type BoardPadGeom,
  type PadDragHandle,
  type PlacedPadEdit,
  padEditFromDrag,
} from './placement-pad-edit.ts'
import { SILK_TEXT, strokeText } from './stroke-font.ts'
import { THEME } from './theme.ts'
import { HelpTip } from './tooltip.tsx'

/**
 * The PCB view — draws a board and the footprints placed on it, the physical counterpart to the
 * schematic canvas. Real board colours: a green FR4 substrate with its edge cut, gold copper pads
 * (drilled holes for through-hole), white silkscreen, and the assembly courtyards faint.
 *
 * Three view MODES:
 *  - 'flat'   the full top-down layout, all layers at once — the editable board (drag a part, R to
 *             rotate, click to select; drag a picked pad / its handles to edit copper; the airwires +
 *             outline follow live).
 *  - 'layers' the LAMINATION as a stack of paper: one layer at a time, page up/down through the
 *             stack (F.Silkscreen → F.Fab → F.Paste → F.Mask → F.Cu → FR4 core → B.Cu). View-only.
 *
 * (The 3-D exploded mode is a further rung.) Geometry comes from pcb-board.ts in real mm scaled
 * mm → px; the pointer maths inverts the same scale, so a part lands exactly where it's dropped.
 */

const BOARD = '#0d3b26' // FR4 green
const BOARD_EDGE = '#4ec98a' // the board outline / edge cut
const COPPER = '#d9a441'
const COPPER_EDGE = '#b5852b'
const HOLE = '#06180f' // a drilled hole shows through to the dark substrate
const SILK = '#e8eaed'
const FAB = '#8a7a5a' // component body outline (F.Fab) — muted vs white silk
const PASTE = '#d5dde6' // ChipBlocks-derived stencil opening (= SMD pad)
const MASK = '#d2a4ff' // ChipBlocks-derived mask opening (= pad); vias stay tented
const COURTYARD = '#7fe3b0'
const AIRWIRE = '#f5f0dc' // thin pale ratsnest lines, the EDA convention
const SELECT = '#9ecbff' // the selected part's halo
const VIOLATION = '#ff6b6b' // DRC markers
const AXIS = '#6b8fc0' // the coordinate-reference axes / grid (matches the schematic's axes)
const MEASURE = '#57d1c9' // the measure/ruler tool — teal, distinct from copper + the route colours

/** A ruler read-out: the length (big) + Δx / Δy (small) on a dark chip, centred on a screen point. */
function MeasureLabel({
  px,
  py,
  dist,
  d,
  unit,
}: {
  px: number
  py: number
  dist: number
  d: { dx: number; dy: number }
  unit: MeasureUnit
}) {
  const main = formatMeasure(dist, unit)
  const sub = `Δx ${formatMeasure(Math.abs(d.dx), unit)} · Δy ${formatMeasure(Math.abs(d.dy), unit)}`
  const w = Math.max(main.length, sub.length) * 5.5 + 12
  return (
    <g>
      <rect
        x={px - w / 2}
        y={py - 22}
        width={w}
        height={28}
        rx={4}
        fill="#0b1220"
        opacity={0.85}
        stroke={MEASURE}
        strokeWidth={0.6}
      />
      <text x={px} y={py - 10} textAnchor="middle" fontSize={11} fontWeight={600} fill="#e8eef6">
        {main}
      </text>
      <text x={px} y={py + 1} textAnchor="middle" fontSize={9} fill="#9fb0c3">
        {sub}
      </text>
    </g>
  )
}

function padShape(p: Pad, scale: number, key: string) {
  return padOpening(p, scale, key, COPPER, COPPER_EDGE, true)
}

/** A pad flash as copper, paste, or mask — same geometry, different ink. Paste/mask openings are
 *  ChipBlocks-derived (= the pad copper); this is not a vendor stencil shrink or fab mask expansion. */
function padOpening(
  p: Pad,
  scale: number,
  key: string,
  fill: string,
  stroke: string,
  withHole: boolean,
) {
  const w = p.size.w * scale
  const h = p.size.h * scale
  const cx = p.center.x * scale
  const cy = p.center.y * scale
  const hole =
    withHole && p.type === 'through_hole' && p.holeDiameter !== undefined ? (
      <circle cx={cx} cy={cy} r={(p.holeDiameter * scale) / 2} fill={HOLE} />
    ) : null
  if (p.shape === 'circle') {
    return (
      <g key={key} data-pad={withHole ? p.id : undefined}>
        <circle
          cx={cx}
          cy={cy}
          r={Math.min(w, h) / 2}
          fill={fill}
          stroke={stroke}
          strokeWidth={0.5}
          opacity={fill === COPPER ? 1 : 0.85}
        />
        {hole}
      </g>
    )
  }
  const rx =
    p.shape === 'roundrect'
      ? roundRectRadiusMm(p.size.w, p.size.h) * scale
      : p.shape === 'oval'
        ? Math.min(w, h) / 2
        : 0
  return (
    <g key={key} data-pad={withHole ? p.id : undefined}>
      <rect
        x={cx - w / 2}
        y={cy - h / 2}
        width={w}
        height={h}
        rx={rx}
        ry={rx}
        fill={fill}
        stroke={stroke}
        strokeWidth={0.5}
        opacity={fill === COPPER ? 1 : 0.85}
      />
      {hole}
    </g>
  )
}

const nextRotation = (r: Rotation): Rotation => ((r + 90) % 360) as Rotation

export function PcbView({
  board,
  airwires = [],
  traces = [],
  vias = [],
  markers = [],
  mode = 'flat',
  activeLayer = 'f_cu',
  pxPerMm = 12,
  onMove,
  onMoveStart,
  onRotate,
  routeActive = false,
  padBoxes = [],
  pendingPoints,
  routeCursor,
  routeColor = '#ffcf6b',
  onRouteClick,
  onRouteMove,
  viaActive = false,
  onViaClick,
  measureActive = false,
  measureUnit = 'mm',
  measurements = [],
  pendingMeasureA,
  measureCursor,
  onMeasureClick,
  onMeasureMove,
  coordinateGrid = false,
  viewHeight = 460,
  outlineActive = false,
  outlineDragIndex = null,
  onOutlineVertexDown,
  onOutlineMove,
  onOutlineVertexUp,
  pickedPad = null,
  onPadPick,
  onPadEdit,
  isPadEditable,
}: {
  board: Board
  /** Unrouted connections (the ratsnest) — drawn as thin straight lines pad-to-pad. */
  airwires?: Airwire[]
  /** Routed copper on both layers — bottom drawn in blue under everything, top in copper gold. */
  traces?: CopperTrace[]
  /** Plated vias — a copper ring with its drilled hole, joining the two layers. */
  vias?: Via[]
  /** DRC violation spots, in board mm — drawn as red rings on top of everything. */
  markers?: { x: number; y: number }[]
  /** 'flat' = the full editable layout; 'layers' = one lamination sheet at a time (view-only). */
  mode?: 'flat' | 'layers'
  /** The sheet shown in 'layers' mode. */
  activeLayer?: BoardLayerId
  pxPerMm?: number
  /** Move a part's footprint origin to (x, y) mm — supplied by the panel to make the board editable. */
  onMove?: (partId: string, x: number, y: number) => void
  /** A drag has begun to actually MOVE a part (fired once, on the first move — not on a plain click) so
   *  the panel can checkpoint the pre-drag board for undo. */
  onMoveStart?: (partId: string) => void
  /** Turn a part a quarter turn (the R key on the selected part). */
  onRotate?: (partId: string, rotation: Rotation) => void
  /** ROUTE TOOL: when on, clicks lay copper (start on a pad, corners in space, finish on a pad) instead
   *  of dragging parts. `padBoxes` are the clickable pad targets; `pendingPoints` + `routeCursor` draw
   *  the trace being laid; `routeColor` tints it (top = gold, bottom = blue). */
  routeActive?: boolean
  padBoxes?: PadBox[]
  pendingPoints?: { x: number; y: number }[]
  routeCursor?: { x: number; y: number } | null
  routeColor?: string
  /** A click while routing — `pad` is the pad under it (net inference), or null for open board. */
  onRouteClick?: (mm: { x: number; y: number }, pad: PadBox | null) => void
  /** Pointer move while routing — for the rubber-band segment to the cursor. */
  onRouteMove?: (mm: { x: number; y: number }) => void
  /** VIA TOOL: when on, a click on copper (a pad or an existing trace) drops a plated via there that
   *  bridges the two copper layers, carrying that copper's net. */
  viaActive?: boolean
  onViaClick?: (at: { x: number; y: number }, net: string) => void
  /** MEASURE TOOL (a dimensional ruler): click two board points to place a measurement; the live
   *  cursor rubber-bands from the first point, showing the length in `measureUnit` + Δx / Δy. */
  measureActive?: boolean
  measureUnit?: MeasureUnit
  measurements?: Measurement[]
  pendingMeasureA?: { x: number; y: number } | null
  measureCursor?: { x: number; y: number } | null
  onMeasureClick?: (mm: { x: number; y: number }) => void
  onMeasureMove?: (mm: { x: number; y: number }) => void
  /** Draw the coordinate reference behind the board: the x/y axes through the origin (0,0), the four
   *  quadrants (I–IV), and a faint mm grid — the same coordinate system the schematic canvas shows. */
  coordinateGrid?: boolean
  /** On-screen height (px) of the flat board canvas; it fills the pane's width and pans/zooms inside. */
  viewHeight?: number
  /** OUTLINE TOOL: when on, a draggable handle sits on every board-edge corner (outlineRing). Dragging
   *  one reports the new vertex position in mm (onOutlineMove) so the panel can rewrite the board
   *  profile; outlineDragIndex highlights the grabbed corner. The Gerber edge-cut + edge-clearance DRC
   *  follow the reshaped polygon. */
  outlineActive?: boolean
  outlineDragIndex?: number | null
  onOutlineVertexDown?: (index: number) => void
  onOutlineMove?: (mm: { x: number; y: number }) => void
  onOutlineVertexUp?: () => void
  /** BOARD-SIDE PAD EDIT: the pad picked for editing (outlined on the board), and the pick callback —
   *  a click on a part that lands on one of its pads reports that pad (placement-pad-edit.ts). When
   *  `onPadEdit` is set and `isPadEditable` agrees, the pad can be dragged (move) and shows
   *  edge/corner handles (resize); the edit commits through the same placement-pad-edit model as the
   *  inspector's typed fields. */
  pickedPad?: { partId: string; padId: string } | null
  onPadPick?: (partId: string, padId: string) => void
  onPadEdit?: (partId: string, edit: PlacedPadEdit) => void
  /** True when this part's pads may be board-edited (user-owned land, gate clear). Absent ⇒ treat as
   *  editable whenever onPadEdit is set. */
  isPadEditable?: (partId: string) => boolean
}) {
  // Editing (drag / rotate) belongs only to the full flat layout — the layer sheets are view-only, and
  // the route/via tools take over the pointer when on.
  const interactive =
    onMove !== undefined &&
    mode === 'flat' &&
    !routeActive &&
    !viaActive &&
    !measureActive &&
    !outlineActive
  const [selected, setSelected] = useState<string | null>(null)
  const svgRef = useRef<SVGSVGElement | null>(null)
  const drag = useRef<{
    partId: string
    /** The grab point's offset from the part origin (mm), so the part stays under the cursor as it moves. */
    offsetX: number
    offsetY: number
    /** Has this gesture actually moved the part yet? Gates the one-per-drag undo checkpoint so a plain
     *  click (select, no move) never floods the undo stack. */
    moved: boolean
  } | null>(null)
  /** Board-side pad drag: move the picked pad or resize via an edge/corner handle. Preview is local;
   *  `onPadEdit` commits once on release through placement-pad-edit. */
  const padDrag = useRef<{
    partId: string
    handle: PadDragHandle
    start: BoardPadGeom
    originX: number
    originY: number
    /** True once the pointer has actually moved — a plain click must not commit a no-op edit. */
    moved: boolean
    circle: boolean
    /** Latest preview geom (board mm) — also mirrored in React state for the overlay. */
    preview: BoardPadGeom
  } | null>(null)
  const [padPreview, setPadPreview] = useState<BoardPadGeom | null>(null)
  // VIEWPORT (viewBox pan/zoom) — the board draws in content-px (board-mm × pxPerMm) with a FIXED origin
  // (model 0,0 → 0,0), so `view` (the visible content-px window) is what pans/zooms. Because sx/sy never
  // depend on the board's own bbox, a part or outline-vertex drag never reflows the frame under the cursor
  // (no freeze needed — that whole class of bug is gone). Pan by dragging the empty board, zoom on the
  // wheel centred at the cursor, double-click to re-fit — the model the chip canvas uses.
  const o = board.outline
  // Fit to View frames EVERYTHING drawn, not just the outline: a part dragged past the edge (any
  // rotation) or a trace run outside it must stay in frame too.
  const contentBounds = useMemo<Bounds>(() => {
    const parts = board.placements.map((pl) => {
      const fp = footprintByPlacement(pl)
      return fp === undefined
        ? { x: pl.x, y: pl.y, w: 0, h: 0 }
        : placedBox(fp.courtyard, pl.x, pl.y, pl.rotation)
    })
    const copper = traces.flatMap((t) => t.points.map((p) => ({ x: p.x, y: p.y, w: 0, h: 0 })))
    const mm = unionBoxes([{ x: o.x, y: o.y, w: o.w, h: o.h }, ...parts, ...copper]) ?? {
      x: o.x,
      y: o.y,
      w: o.w,
      h: o.h,
    }
    return { x: mm.x * pxPerMm, y: mm.y * pxPerMm, w: mm.w * pxPerMm, h: mm.h * pxPerMm }
  }, [o.x, o.y, o.w, o.h, pxPerMm, board.placements, traces])
  const [view, setView] = useState<View>(() => fitView(contentBounds, 1))
  const pan = useRef<{ px: number; py: number; view: View } | null>(null)
  const contentBoundsRef = useRef(contentBounds)
  contentBoundsRef.current = contentBounds
  // Once the user pans or zooms, the view is THEIRS — auto-fit stops yanking it (a part/outline edit or a
  // pane resize won't reframe). Double-click re-fits and hands control back.
  const userView = useRef(false)
  const fitToBoard = useCallback(() => {
    const el = svgRef.current
    const aspect = el && el.clientWidth > 0 ? el.clientWidth / Math.max(1, el.clientHeight) : 1
    userView.current = false
    setView(fitView(contentBoundsRef.current, aspect))
  }, [])
  // Fit when the pane first gets a real size (the board workspace mounts display:none, so the initial
  // measure is 0) and on any later resize — but only while the user hasn't taken the view over.
  useLayoutEffect(() => {
    const el = svgRef.current
    if (el === null) return
    const ro = new ResizeObserver(() => {
      const target = svgRef.current
      if (target === null) return
      if (!userView.current) {
        fitToBoard()
        return
      }
      // The user owns the view — don't reframe it, but the viewBox aspect MUST stay equal to the pane's
      // or the SVG's default 'meet' scaling letterboxes, and screen↔board mm (clientToView, which assumes
      // the viewBox fills the box) desyncs — mis-placing every click/drag. Keep the vertical scale and
      // centre, widen/narrow the horizontal extent to match the new pane aspect.
      const aspect = target.clientWidth / Math.max(1, target.clientHeight)
      setView((v) => {
        const w = v.h * aspect
        return { x: v.x + v.w / 2 - w / 2, y: v.y, w, h: v.h }
      })
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [fitToBoard])
  // Reframe when the SET of placed parts changes — a different board loaded (File>Open / undo to another
  // layout), or parts added/removed. A part move, rotation, or outline reshape keeps the same set, so an
  // ordinary edit never yanks a view the user has panned; only a genuinely different layout refits. (The
  // ResizeObserver only fires on pane-SIZE changes, so without this a new board loaded into a panned view
  // would sit half off-screen until a double-click.)
  const placementIdentity = useMemo(
    () =>
      board.placements
        .map((p) => p.partId)
        .sort()
        .join('|'),
    [board.placements],
  )
  const prevIdentity = useRef(placementIdentity)
  useLayoutEffect(() => {
    if (prevIdentity.current === placementIdentity) return // same layout (a move/reshape) — keep the view
    prevIdentity.current = placementIdentity
    fitToBoard()
  }, [placementIdentity, fitToBoard])
  const sx = (x: number) => x * pxPerMm
  const sy = (y: number) => y * pxPerMm

  // screen → board mm: client px → content-px (through the view) → mm.
  const eventToMm = (e: { clientX: number; clientY: number }): { x: number; y: number } => {
    const rect = svgRef.current?.getBoundingClientRect()
    if (rect === undefined) return { x: 0, y: 0 }
    const p = clientToView(view, rect, e.clientX, e.clientY)
    return { x: p.x / pxPerMm, y: p.y / pxPerMm }
  }

  const endDrag = (e: ReactPointerEvent) => {
    if (drag.current === null) return
    drag.current = null
    if (svgRef.current?.hasPointerCapture(e.pointerId)) {
      svgRef.current.releasePointerCapture(e.pointerId)
    }
  }
  const boardPadGeom = (partId: string, padId: string): BoardPadGeom | null => {
    const pl = board.placements.find((p) => p.partId === partId)
    if (pl === undefined) return null
    const land = placedLandOf(pl)
    const pad = land?.pads.find((p) => p.id === padId)
    if (pad === undefined) return null
    return {
      id: pad.id,
      x: pad.center.x,
      y: pad.center.y,
      w: pad.size.w,
      h: pad.size.h,
    }
  }
  const grabPadHandle =
    (partId: string, handle: PadDragHandle, start: BoardPadGeom, circle: boolean) =>
    (e: ReactPointerEvent) => {
      if (e.button !== 0 || onPadEdit === undefined) return
      if (isPadEditable !== undefined && !isPadEditable(partId)) return
      e.stopPropagation()
      e.preventDefault()
      setSelected(partId)
      onPadPick?.(partId, start.id)
      const m = eventToMm(e)
      padDrag.current = {
        partId,
        handle,
        start,
        originX: m.x,
        originY: m.y,
        moved: false,
        circle,
        preview: start,
      }
      setPadPreview(start)
      svgRef.current?.setPointerCapture(e.pointerId)
      svgRef.current?.focus({ preventScroll: true })
    }
  const movePadDrag = (e: ReactPointerEvent) => {
    const d = padDrag.current
    if (d === null) return
    if (e.buttons === 0) {
      endPadDrag(e)
      return
    }
    const m = eventToMm(e)
    const dx = m.x - d.originX
    const dy = m.y - d.originY
    if (!d.moved && dx === 0 && dy === 0) return
    d.moved = true
    const edit = padEditFromDrag(d.start, d.handle, dx, dy, { circle: d.circle })
    const next: BoardPadGeom = {
      id: d.start.id,
      x: edit.x ?? d.start.x,
      y: edit.y ?? d.start.y,
      w: edit.w ?? d.start.w,
      h: edit.h ?? d.start.h,
    }
    d.preview = next
    setPadPreview(next)
  }
  const endPadDrag = (e: ReactPointerEvent) => {
    const d = padDrag.current
    if (d === null) return
    padDrag.current = null
    if (svgRef.current?.hasPointerCapture(e.pointerId)) {
      svgRef.current.releasePointerCapture(e.pointerId)
    }
    setPadPreview(null)
    if (!d.moved || onPadEdit === undefined) return
    const p = d.preview
    onPadEdit(
      d.partId,
      d.handle === 'move'
        ? { padId: p.id, x: p.x, y: p.y }
        : { padId: p.id, x: p.x, y: p.y, w: p.w, h: p.h },
    )
  }
  const grabPart = (partId: string, originX: number, originY: number) => (e: ReactPointerEvent) => {
    if (e.button !== 0) return
    e.stopPropagation() // this part owns the gesture — don't also start a background pan
    setSelected(partId)
    const m = eventToMm(e)
    const pl = board.placements.find((p) => p.partId === partId)
    const fp = pl !== undefined ? footprintByPlacement(pl) : undefined
    const padId = pl !== undefined && fp !== undefined ? hitPlacedPad(pl, fp, m) : null
    if (padId !== null) onPadPick?.(partId, padId)
    // Editable pad body: drag moves the pad (not the part). Courtyard / empty copper still moves the part.
    // Built-in / provisional / role-sensitive lands keep ordinary part-drag on the pad copper.
    const padEditable =
      onPadEdit !== undefined &&
      padId !== null &&
      (isPadEditable === undefined || isPadEditable(partId))
    if (padEditable) {
      const geom = boardPadGeom(partId, padId)
      if (geom !== null) {
        const landPad =
          pl !== undefined ? placedLandOf(pl)?.pads.find((p) => p.id === padId) : undefined
        padDrag.current = {
          partId,
          handle: 'move',
          start: geom,
          originX: m.x,
          originY: m.y,
          moved: false,
          circle: landPad?.shape === 'circle',
          preview: geom,
        }
        setPadPreview(geom)
        svgRef.current?.setPointerCapture(e.pointerId)
        e.preventDefault()
        svgRef.current?.focus({ preventScroll: true })
        return
      }
    }
    if (onMove === undefined) return
    drag.current = { partId, offsetX: originX - m.x, offsetY: originY - m.y, moved: false }
    svgRef.current?.setPointerCapture(e.pointerId)
    e.preventDefault()
    svgRef.current?.focus({ preventScroll: true })
  }
  // OUTLINE tool: grab a board-edge corner. Captured on the svg (like a part drag) so moves keep flowing
  // even if the cursor leaves the small handle. No frame freeze needed — the content-px origin is fixed.
  const grabVertex = (index: number) => (e: ReactPointerEvent) => {
    if (e.button !== 0) return
    e.stopPropagation() // this handle owns the gesture — don't deselect or start a pan
    svgRef.current?.setPointerCapture(e.pointerId)
    onOutlineVertexDown?.(index)
    e.preventDefault()
  }
  const endOutlineDrag = (e: ReactPointerEvent) => {
    if (svgRef.current?.hasPointerCapture(e.pointerId)) {
      svgRef.current.releasePointerCapture(e.pointerId)
    }
    onOutlineVertexUp?.()
  }
  const movePart = (e: ReactPointerEvent) => {
    const d = drag.current
    if (d === null || onMove === undefined) return
    if (e.buttons === 0) {
      endDrag(e)
      return
    }
    if (!d.moved) {
      // first real motion of this gesture → checkpoint the pre-drag board ONCE (not on a plain click)
      d.moved = true
      onMoveStart?.(d.partId)
    }
    const m = eventToMm(e)
    onMove(
      d.partId,
      Math.round((m.x + d.offsetX) * 100) / 100,
      Math.round((m.y + d.offsetY) * 100) / 100,
    )
  }
  // PAN — a pointerdown that reaches the svg (i.e. not a part or handle, which stopPropagation) drags the
  // view; the wheel zooms centred on the cursor; double-click re-fits.
  const startPan = (e: ReactPointerEvent) => {
    if (e.button !== 0 || drag.current !== null || padDrag.current !== null) return
    userView.current = true
    pan.current = { px: e.clientX, py: e.clientY, view }
    svgRef.current?.setPointerCapture(e.pointerId)
  }
  const movePan = (e: ReactPointerEvent) => {
    const p = pan.current
    const rect = svgRef.current?.getBoundingClientRect()
    if (p === null || rect === undefined) return
    setView(panByPx(p.view, rect, e.clientX - p.px, e.clientY - p.py))
  }
  const endPan = (e: ReactPointerEvent) => {
    if (pan.current === null) return
    pan.current = null
    if (svgRef.current?.hasPointerCapture(e.pointerId)) {
      svgRef.current.releasePointerCapture(e.pointerId)
    }
  }
  const onWheelZoom = (e: ReactWheelEvent) => {
    const rect = svgRef.current?.getBoundingClientRect()
    if (rect === undefined) return
    userView.current = true
    const factor = e.deltaY > 0 ? 1.12 : 1 / 1.12
    const anchor = clientToView(view, rect, e.clientX, e.clientY)
    const contentW = Math.max(1, contentBounds.w)
    setView((v) => zoomAt(v, factor, anchor, contentW * 0.02, contentW * 8))
  }
  const rotateSelected = () => {
    if (onRotate === undefined || selected === null) return
    const pl = board.placements.find((p) => p.partId === selected)
    if (pl !== undefined) onRotate(selected, nextRotation(pl.rotation))
  }

  // Which layer each feature lives on — so 'layers' mode can show one sheet. In 'flat' mode
  // everything shows at once.
  const show = (layer: BoardLayerId): boolean => mode === 'flat' || activeLayer === layer

  const traceEls = (whichLayer: CopperLayer) =>
    traces
      .filter((t) => t.layer === whichLayer)
      .map((t) => (
        <polyline
          key={`tr${t.net}-${whichLayer}-${t.points[0]?.x},${t.points[0]?.y}-${t.points[t.points.length - 1]?.x},${t.points[t.points.length - 1]?.y}`}
          points={t.points.map((p) => `${sx(p.x)},${sy(p.y)}`).join(' ')}
          fill="none"
          stroke={copperTraceColor(whichLayer)}
          strokeWidth={t.widthMm * pxPerMm}
          strokeLinecap="round"
          strokeLinejoin="round"
          opacity={whichLayer === 'top' ? 1 : 0.85}
          data-trace={t.net}
          data-layer={whichLayer}
          pointerEvents="none"
        />
      ))

  const viaEls = vias.map((v) => (
    <g key={`via${v.at.x},${v.at.y}`} pointerEvents="none" data-via={v.net}>
      <circle
        cx={sx(v.at.x)}
        cy={sy(v.at.y)}
        r={(v.diameterMm / 2) * pxPerMm}
        fill={COPPER}
        stroke={COPPER_EDGE}
        strokeWidth={0.5}
      />
      <circle cx={sx(v.at.x)} cy={sy(v.at.y)} r={(v.drillMm / 2) * pxPerMm} fill={HOLE} />
    </g>
  ))

  // Every drilled hole (through-hole pads + via drills) — what the FR4 core sheet shows.
  const drillEls = () => {
    const holes: { x: number; y: number; d: number; key: string }[] = []
    for (const pl of board.placements) {
      const fp = footprintByPlacement(pl)
      if (fp === undefined) continue
      for (const pad of fp.pads) {
        if (pad.holeDiameter === undefined) continue
        const c = placePoint(pl, pad.center)
        holes.push({ x: c.x, y: c.y, d: pad.holeDiameter, key: `${pl.partId}/${pad.id}` })
      }
    }
    for (const v of vias)
      holes.push({ x: v.at.x, y: v.at.y, d: v.drillMm, key: `via${v.at.x},${v.at.y}` })
    return holes.map((h) => (
      <circle
        key={`drill-${h.key}`}
        cx={sx(h.x)}
        cy={sy(h.y)}
        r={(h.d / 2) * pxPerMm}
        fill={HOLE}
        stroke={COPPER_EDGE}
        strokeWidth={0.4}
        pointerEvents="none"
      />
    ))
  }

  return (
    <div style={{ position: 'relative', width: '100%' }}>
      <svg
        ref={svgRef}
        width="100%"
        height={viewHeight}
        viewBox={`${view.x} ${view.y} ${view.w} ${view.h}`}
        preserveAspectRatio="none"
        style={{
          display: 'block',
          fontFamily: 'system-ui, sans-serif',
          outline: 'none',
          touchAction: 'none',
          cursor:
            routeActive || viaActive || measureActive || outlineActive ? 'crosshair' : undefined,
        }}
        role="img"
        aria-label="PCB layout"
        data-view-w={Math.round(view.w * 100) / 100}
        tabIndex={interactive ? 0 : -1}
        onWheel={onWheelZoom}
        onPointerDown={startPan}
        onDoubleClick={fitToBoard}
        onClick={
          routeActive
            ? (e) => {
                const mm = eventToMm(e)
                onRouteClick?.(mm, hitPad(padBoxes, mm))
              }
            : viaActive
              ? (e) => {
                  const hit = hitCopper(traces, padBoxes, eventToMm(e))
                  if (hit !== null) onViaClick?.(hit.at, hit.net)
                }
              : measureActive
                ? (e) => {
                    // snap to a pad centre when the click lands on one — pad-to-pad reads exact
                    const mm = eventToMm(e)
                    const pad = hitPad(padBoxes, mm)
                    onMeasureClick?.(
                      pad !== null ? { x: pad.x + pad.w / 2, y: pad.y + pad.h / 2 } : mm,
                    )
                  }
                : undefined
        }
        onPointerMove={(e) => {
          if (pan.current !== null) {
            movePan(e)
            return
          }
          if (padDrag.current !== null) {
            movePadDrag(e)
            return
          }
          if (interactive) movePart(e)
          if (routeActive) onRouteMove?.(eventToMm(e))
          if (measureActive) onMeasureMove?.(eventToMm(e))
          if (outlineActive) {
            // Recover a vertex drag whose pointerup was missed (button released off-window): end it on the
            // next move with no button held, exactly as movePart does for a part drag.
            if (e.buttons === 0) {
              if (outlineDragIndex !== null) endOutlineDrag(e)
            } else {
              onOutlineMove?.(eventToMm(e))
            }
          }
        }}
        onPointerUp={(e) => {
          endPan(e)
          endDrag(e)
          endPadDrag(e)
          if (outlineActive) endOutlineDrag(e)
        }}
        onPointerCancel={(e) => {
          endPan(e)
          endDrag(e)
          endPadDrag(e)
          if (outlineActive) endOutlineDrag(e)
        }}
        onKeyDown={(e) => {
          if (isFitToViewKey(e)) {
            e.stopPropagation()
            e.preventDefault()
            fitToBoard()
            return
          }
          if (!interactive || (e.key !== 'r' && e.key !== 'R')) return
          e.stopPropagation()
          e.preventDefault()
          rotateSelected()
        }}
      >
        <title>{`PCB layout — ${board.placements.length} parts placed`}</title>

        {/* coordinate reference behind the board: the mm grid, the x/y axes through the origin (0,0), and
          the four quadrants (I–IV) — our coordinate system, the same one the schematic canvas draws. */}
        {coordinateGrid &&
          (() => {
            const ox = sx(0)
            const oy = sy(0)
            const stepMm = 5
            // the visible board region (mm) from the current view window, in content-px extents
            const xLoMm = view.x / pxPerMm
            const xHiMm = (view.x + view.w) / pxPerMm
            const yLoMm = view.y / pxPerMm
            const yHiMm = (view.y + view.h) / pxPerMm
            const left = view.x
            const right = view.x + view.w
            const top = view.y
            const bottom = view.y + view.h
            const grid: number[][] = []
            // Cap the line count when zoomed far out — the grid is decorative, so drop it past a ~2.5 m span
            // rather than emit thousands of lines.
            if (xHiMm - xLoMm <= 2500 && yHiMm - yLoMm <= 2500) {
              for (let gx = Math.ceil(xLoMm / stepMm) * stepMm; gx <= xHiMm; gx += stepMm)
                grid.push([sx(gx), top, sx(gx), bottom])
              for (let gy = Math.ceil(yLoMm / stepMm) * stepMm; gy <= yHiMm; gy += stepMm)
                grid.push([left, sy(gy), right, sy(gy)])
            }
            return (
              <g pointerEvents="none" data-coord-grid="true">
                {grid.map(([x1, y1, x2, y2]) => (
                  <line
                    key={`cg${x1},${y1},${x2},${y2}`}
                    x1={x1}
                    y1={y1}
                    x2={x2}
                    y2={y2}
                    stroke={AXIS}
                    strokeWidth={0.5}
                    opacity={0.14}
                  />
                ))}
                <line
                  x1={left}
                  y1={oy}
                  x2={right}
                  y2={oy}
                  stroke={AXIS}
                  strokeWidth={1}
                  opacity={0.5}
                />
                <line
                  x1={ox}
                  y1={top}
                  x2={ox}
                  y2={bottom}
                  stroke={AXIS}
                  strokeWidth={1}
                  opacity={0.5}
                />
                <circle
                  cx={ox}
                  cy={oy}
                  r={3}
                  fill="none"
                  stroke={AXIS}
                  strokeWidth={1}
                  opacity={0.6}
                />
                <g
                  fill={AXIS}
                  fontFamily="Georgia, serif"
                  fontStyle="italic"
                  fontSize={13}
                  opacity={0.5}
                >
                  <text x={ox + 8} y={oy - 8}>
                    I
                  </text>
                  <text x={ox - 16} y={oy - 8}>
                    II
                  </text>
                  <text x={ox - 18} y={oy + 16}>
                    III
                  </text>
                  <text x={ox + 8} y={oy + 16}>
                    IV
                  </text>
                  <text x={ox + 6} y={oy - 26} fontSize={11}>
                    y
                  </text>
                  <text x={ox + 26} y={oy - 6} fontSize={11}>
                    x
                  </text>
                </g>
              </g>
            )
          })()}

        {/* the FR4 board with its edge cut — the sheet everything sits on. On the core layer it is
          the solid FR4 slab; on the other sheets it is the faint board outline for context. A hand-drawn
          profile renders as its real polygon; a plain board stays the rounded rectangle. */}
        {board.profile !== undefined ? (
          <polygon
            points={outlineRing(board)
              .map((p) => `${sx(p.x)},${sy(p.y)}`)
              .join(' ')}
            fill={mode === 'flat' || activeLayer === 'core' ? BOARD : 'none'}
            stroke={BOARD_EDGE}
            strokeWidth={1.4}
            strokeLinejoin="round"
            opacity={mode === 'layers' && activeLayer !== 'core' ? 0.4 : 1}
            onPointerDown={interactive ? () => setSelected(null) : undefined}
          />
        ) : (
          <rect
            x={sx(o.x)}
            y={sy(o.y)}
            width={o.w * pxPerMm}
            height={o.h * pxPerMm}
            rx={4}
            fill={mode === 'flat' || activeLayer === 'core' ? BOARD : 'none'}
            stroke={BOARD_EDGE}
            strokeWidth={1.4}
            opacity={mode === 'layers' && activeLayer !== 'core' ? 0.4 : 1}
            onPointerDown={interactive ? () => setSelected(null) : undefined}
          />
        )}

        {/* FR4 core sheet: the drilled holes that pass through the substrate */}
        {show('core') && drillEls()}

        {/* copper traces, deepest layer first so the top gold sits on top: bottom, inner (deep→shallow),
          then top. Inner layers only exist on a 4-/6-layer board. */}
        {[...ALL_COPPER_LAYERS]
          .reverse()
          .map((cl) =>
            show(boardLayerIdForCopper(cl)) ? <g key={`traces-${cl}`}>{traceEls(cl)}</g> : null,
          )}

        {/* vias join the two copper sheets — shown whenever either copper sheet is up */}
        {(show('f_cu') || show('b_cu')) && viaEls}

        {/* pads: all pads on the top copper; only the through-hole pads' rings on the bottom copper */}
        {(show('f_cu') || show('b_cu')) &&
          board.placements.map((pl) => {
            const fp = footprintByPlacement(pl)
            if (fp === undefined) return null
            const isSelected = selected === pl.partId
            // on the bottom sheet only through-hole pads have copper
            const pads = show('f_cu') ? fp.pads : fp.pads.filter((p) => p.type === 'through_hole')
            if (pads.length === 0) return null
            return (
              <g
                key={`pads-${pl.partId}`}
                transform={`translate(${sx(pl.x)} ${sy(pl.y)}) rotate(${pl.rotation})`}
                data-part={pl.partId}
                data-rotation={pl.rotation}
                style={interactive ? { cursor: 'grab' } : undefined}
                onPointerDown={interactive ? grabPart(pl.partId, pl.x, pl.y) : undefined}
              >
                {mode === 'flat' && (
                  <rect
                    x={fp.courtyard.x * pxPerMm}
                    y={fp.courtyard.y * pxPerMm}
                    width={fp.courtyard.w * pxPerMm}
                    height={fp.courtyard.h * pxPerMm}
                    fill={isSelected ? `${SELECT}22` : 'none'}
                    stroke={isSelected ? SELECT : COURTYARD}
                    strokeWidth={isSelected ? 1.2 : 0.6}
                    strokeDasharray={isSelected ? undefined : '3 2'}
                    opacity={isSelected ? 0.9 : 0.35}
                  />
                )}
                {pads.map((p) => padShape(p, pxPerMm, `${pl.partId}-p${p.id}`))}
                {mode === 'flat' &&
                  !(
                    onPadEdit !== undefined &&
                    (isPadEditable === undefined || isPadEditable(pl.partId))
                  ) &&
                  pickedPad?.partId === pl.partId &&
                  (() => {
                    const p = fp.pads.find((q) => q.id === pickedPad.padId)
                    if (p === undefined) return null
                    return (
                      <rect
                        x={(p.center.x - p.size.w / 2) * pxPerMm - 2}
                        y={(p.center.y - p.size.h / 2) * pxPerMm - 2}
                        width={p.size.w * pxPerMm + 4}
                        height={p.size.h * pxPerMm + 4}
                        fill="none"
                        stroke={SELECT}
                        strokeWidth={1.4}
                        pointerEvents="none"
                        data-picked-pad={`${pl.partId}/${p.id}`}
                      />
                    )
                  })()}
              </g>
            )
          })}

        {/* F.Fab sheet: component BODY outlines — only when the footprint has fabrication lines.
          Never redrawn as silk. A footprint with only silk shows nothing here. */}
        {show('f_fab') &&
          board.placements.map((pl) => {
            const fp = footprintByPlacement(pl)
            if (fp === undefined || fp.fabrication.length === 0) return null
            return (
              <g key={`fab-${pl.partId}`} pointerEvents="none" data-fab={pl.partId}>
                {fp.fabrication.map((s) => {
                  const a = placePoint(pl, s.from)
                  const b = placePoint(pl, s.to)
                  return (
                    <line
                      key={`${pl.partId}-fab${s.from.x},${s.from.y},${s.to.x},${s.to.y}`}
                      x1={sx(a.x)}
                      y1={sy(a.y)}
                      x2={sx(b.x)}
                      y2={sy(b.y)}
                      stroke={FAB}
                      strokeWidth={Math.max(0.7, s.width * pxPerMm)}
                      strokeLinecap="round"
                    />
                  )
                })}
              </g>
            )
          })}

        {/* F.Paste sheet: ChipBlocks-derived stencil openings (= SMD pad copper). Through-hole pads
          get no paste. Labeled derived in the layer stack — not a manufacturer aperture. */}
        {show('f_paste') &&
          board.placements.map((pl) => {
            const fp = footprintByPlacement(pl)
            if (fp === undefined) return null
            const pads = fp.pads.filter((p) => p.type === 'smd')
            if (pads.length === 0) return null
            return (
              <g
                key={`paste-${pl.partId}`}
                transform={`translate(${sx(pl.x)} ${sy(pl.y)}) rotate(${pl.rotation})`}
                pointerEvents="none"
                data-paste={pl.partId}
              >
                {pads.map((p) =>
                  padOpening(p, pxPerMm, `${pl.partId}-paste${p.id}`, PASTE, '#9aa3ad', false),
                )}
              </g>
            )
          })}

        {/* F.Mask sheet: ChipBlocks-derived mask openings (= every pad). Vias stay tented (no opening). */}
        {show('f_mask') &&
          board.placements.map((pl) => {
            const fp = footprintByPlacement(pl)
            if (fp === undefined) return null
            return (
              <g
                key={`mask-${pl.partId}`}
                transform={`translate(${sx(pl.x)} ${sy(pl.y)}) rotate(${pl.rotation})`}
                pointerEvents="none"
                data-mask={pl.partId}
              >
                {fp.pads.map((p) =>
                  padOpening(p, pxPerMm, `${pl.partId}-mask${p.id}`, MASK, '#b07ad4', false),
                )}
              </g>
            )
          })}

        {/* F.Silkscreen sheet: the part outlines + courtyards */}
        {show('f_silk') &&
          board.placements.map((pl) => {
            const fp = footprintByPlacement(pl)
            if (fp === undefined) return null
            return (
              <g key={`silk-${pl.partId}`} pointerEvents="none">
                {mode === 'layers' && (
                  <g transform={`translate(${sx(pl.x)} ${sy(pl.y)}) rotate(${pl.rotation})`}>
                    <rect
                      x={fp.courtyard.x * pxPerMm}
                      y={fp.courtyard.y * pxPerMm}
                      width={fp.courtyard.w * pxPerMm}
                      height={fp.courtyard.h * pxPerMm}
                      fill="none"
                      stroke={COURTYARD}
                      strokeWidth={0.6}
                      strokeDasharray="3 2"
                      opacity={0.35}
                    />
                  </g>
                )}
                {fp.silkscreen.map((s) => {
                  const a = placePoint(pl, s.from)
                  const b = placePoint(pl, s.to)
                  return (
                    <line
                      key={`${pl.partId}-s${s.from.x},${s.from.y},${s.to.x},${s.to.y}`}
                      x1={sx(a.x)}
                      y1={sy(a.y)}
                      x2={sx(b.x)}
                      y2={sy(b.y)}
                      stroke={SILK}
                      strokeWidth={Math.max(0.8, s.width * pxPerMm)}
                      strokeLinecap="round"
                    />
                  )
                })}
              </g>
            )
          })}

        {/* reference designators — the REAL silkscreen lettering, on the F.Silkscreen sheet */}
        {show('f_silk') &&
          board.placements.map((pl) => {
            const fp = footprintByPlacement(pl)
            if (fp === undefined) return null
            const text = strokeText(
              pl.designator ?? pl.partId,
              silkReferenceAnchor(pl, fp),
              SILK_TEXT.heightMm,
            )
            return (
              <g key={`ref-${pl.partId}`} pointerEvents="none" data-silk-ref={pl.partId}>
                {text.segments.map((s) => (
                  <line
                    key={`${pl.partId}-t${s.from.x},${s.from.y}-${s.to.x},${s.to.y}`}
                    x1={sx(s.from.x)}
                    y1={sy(s.from.y)}
                    x2={sx(s.to.x)}
                    y2={sy(s.to.y)}
                    stroke={SILK}
                    strokeWidth={Math.max(0.8, SILK_TEXT.thicknessMm * pxPerMm)}
                    strokeLinecap="round"
                  />
                ))}
              </g>
            )
          })}

        {/* the ratsnest (unrouted copper owed) — only on the full flat layout */}
        {mode === 'flat' &&
          airwires.map((a) => (
            <line
              key={`aw${a.from.x},${a.from.y}-${a.to.x},${a.to.y}`}
              x1={sx(a.from.x)}
              y1={sy(a.from.y)}
              x2={sx(a.to.x)}
              y2={sy(a.to.y)}
              stroke={AIRWIRE}
              strokeWidth={1}
              opacity={0.75}
              data-airwire="true"
              pointerEvents="none"
            />
          ))}

        {/* DRC violation markers — a red ring at each spot, on top of everything (both modes) */}
        {markers.map((m) => (
          <g key={`drc${m.x},${m.y}`} pointerEvents="none" data-drc-marker="true">
            <circle
              cx={sx(m.x)}
              cy={sy(m.y)}
              r={7}
              fill="none"
              stroke={VIOLATION}
              strokeWidth={1.6}
            />
            <circle cx={sx(m.x)} cy={sy(m.y)} r={1.8} fill={VIOLATION} />
          </g>
        ))}

        {/* ROUTE/VIA TOOL overlay: the clickable pads (dots) + the trace being laid (committed corners as a
          solid polyline, plus a dashed rubber-band from the last corner to the cursor). */}
        {(routeActive || viaActive) && (
          <g pointerEvents="none" data-route-overlay="true">
            {padBoxes.map((pb) => (
              <circle
                key={`routepad-${pb.pad}`}
                cx={sx(pb.x + pb.w / 2)}
                cy={sy(pb.y + pb.h / 2)}
                r={2.4}
                fill="none"
                stroke={SELECT}
                strokeWidth={1}
                opacity={0.75}
                data-route-pad={pb.pad}
                data-net={pb.net}
              />
            ))}
            {pendingPoints !== undefined && pendingPoints.length > 0 && (
              <>
                {pendingPoints.length > 1 && (
                  <polyline
                    points={pendingPoints.map((p) => `${sx(p.x)},${sy(p.y)}`).join(' ')}
                    fill="none"
                    stroke={routeColor}
                    strokeWidth={3}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    data-pending-route="true"
                  />
                )}
                {routeCursor !== undefined && routeCursor !== null && (
                  <polyline
                    points={(() => {
                      const last = pendingPoints[pendingPoints.length - 1]
                      if (last === undefined) return ''
                      // preview the H-then-V orthogonal segment to the cursor
                      return `${sx(last.x)},${sy(last.y)} ${sx(routeCursor.x)},${sy(last.y)} ${sx(routeCursor.x)},${sy(routeCursor.y)}`
                    })()}
                    fill="none"
                    stroke={routeColor}
                    strokeWidth={2}
                    strokeDasharray="4 3"
                    opacity={0.8}
                  />
                )}
                {pendingPoints.map((p) => (
                  <circle
                    key={`pendingpt-${p.x},${p.y}`}
                    cx={sx(p.x)}
                    cy={sy(p.y)}
                    r={2}
                    fill={routeColor}
                  />
                ))}
              </>
            )}
          </g>
        )}

        {/* MEASURE / RULER overlay: placed measurements (a solid dimension line + endpoints + the length
          & Δx/Δy read-out) plus the pending rubber-band from the first point to the live cursor. */}
        {measureActive && (
          <g pointerEvents="none" data-measure-overlay="true">
            {measurements.map((m) => {
              const dist = measureDistanceMm(m.a, m.b)
              const d = measureDelta(m.a, m.b)
              return (
                <g key={`meas-${m.a.x},${m.a.y}-${m.b.x},${m.b.y}`}>
                  <line
                    x1={sx(m.a.x)}
                    y1={sy(m.a.y)}
                    x2={sx(m.b.x)}
                    y2={sy(m.b.y)}
                    stroke={MEASURE}
                    strokeWidth={1.5}
                  />
                  <circle cx={sx(m.a.x)} cy={sy(m.a.y)} r={2.6} fill={MEASURE} />
                  <circle cx={sx(m.b.x)} cy={sy(m.b.y)} r={2.6} fill={MEASURE} />
                  <MeasureLabel
                    px={(sx(m.a.x) + sx(m.b.x)) / 2}
                    py={(sy(m.a.y) + sy(m.b.y)) / 2}
                    dist={dist}
                    d={d}
                    unit={measureUnit}
                  />
                </g>
              )
            })}
            {pendingMeasureA !== undefined && pendingMeasureA !== null && (
              <>
                <circle
                  cx={sx(pendingMeasureA.x)}
                  cy={sy(pendingMeasureA.y)}
                  r={2.6}
                  fill={MEASURE}
                />
                {measureCursor !== undefined && measureCursor !== null && (
                  <>
                    <line
                      x1={sx(pendingMeasureA.x)}
                      y1={sy(pendingMeasureA.y)}
                      x2={sx(measureCursor.x)}
                      y2={sy(measureCursor.y)}
                      stroke={MEASURE}
                      strokeWidth={1.5}
                      strokeDasharray="4 3"
                      opacity={0.85}
                    />
                    <MeasureLabel
                      px={(sx(pendingMeasureA.x) + sx(measureCursor.x)) / 2}
                      py={(sy(pendingMeasureA.y) + sy(measureCursor.y)) / 2}
                      dist={measureDistanceMm(pendingMeasureA, measureCursor)}
                      d={measureDelta(pendingMeasureA, measureCursor)}
                      unit={measureUnit}
                    />
                  </>
                )}
              </>
            )}
          </g>
        )}

        {/* BOARD-SIDE PAD EDIT: edge/corner handles on the picked pad (board-mm AABB) + live drag preview.
          Only when onPadEdit is set (editable land). Handles sit in board space so a quarter-turned part
          still resizes along board axes — matching PlacedPadEdit / the inspector fields. */}
        {mode === 'flat' &&
          onPadEdit !== undefined &&
          pickedPad !== null &&
          (isPadEditable === undefined || isPadEditable(pickedPad.partId)) &&
          (() => {
            const geom = padPreview ?? boardPadGeom(pickedPad.partId, pickedPad.padId)
            if (geom === null) return null
            const pl = board.placements.find((p) => p.partId === pickedPad.partId)
            const landPad =
              pl !== undefined
                ? placedLandOf(pl)?.pads.find((p) => p.id === pickedPad.padId)
                : undefined
            const circle = landPad?.shape === 'circle'
            const hs = 4 // handle half-size in content px
            const left = geom.x - geom.w / 2
            const right = geom.x + geom.w / 2
            const top = geom.y - geom.h / 2
            const bottom = geom.y + geom.h / 2
            const handles: { id: PadDragHandle; x: number; y: number; cursor: string }[] = [
              { id: 'nw', x: left, y: top, cursor: 'nwse-resize' },
              { id: 'n', x: geom.x, y: top, cursor: 'ns-resize' },
              { id: 'ne', x: right, y: top, cursor: 'nesw-resize' },
              { id: 'e', x: right, y: geom.y, cursor: 'ew-resize' },
              { id: 'se', x: right, y: bottom, cursor: 'nwse-resize' },
              { id: 's', x: geom.x, y: bottom, cursor: 'ns-resize' },
              { id: 'sw', x: left, y: bottom, cursor: 'nesw-resize' },
              { id: 'w', x: left, y: geom.y, cursor: 'ew-resize' },
            ]
            return (
              <g data-pad-edit-overlay={`${pickedPad.partId}/${pickedPad.padId}`}>
                <rect
                  x={sx(left)}
                  y={sy(top)}
                  width={geom.w * pxPerMm}
                  height={geom.h * pxPerMm}
                  fill={padPreview !== null ? `${SELECT}33` : 'none'}
                  stroke={SELECT}
                  strokeWidth={1.4}
                  strokeDasharray={padPreview !== null ? '4 3' : undefined}
                  pointerEvents="none"
                  data-pad-preview={padPreview !== null ? 'true' : undefined}
                />
                {handles.map((h) => (
                  <rect
                    key={`pad-handle-${h.id}`}
                    x={sx(h.x) - hs}
                    y={sy(h.y) - hs}
                    width={hs * 2}
                    height={hs * 2}
                    fill={SELECT}
                    stroke="#0b1220"
                    strokeWidth={1}
                    style={{ cursor: h.cursor }}
                    data-pad-handle={h.id}
                    onPointerDown={grabPadHandle(pickedPad.partId, h.id, geom, circle === true)}
                  />
                ))}
              </g>
            )
          })()}

        {/* OUTLINE tool: a draggable handle on every board-edge corner. Dragging one reshapes the board
          profile (the Gerber edge-cut + the edge-clearance / component-to-edge DRC follow it). Unlike the
          read-only overlays above these are interactive, so each captures its own pointerdown. */}
        {outlineActive && (
          <g data-outline-overlay="true">
            {outlineRing(board).map((p, i) => (
              <circle
                key={`outline-handle-${p.x}-${p.y}`}
                cx={sx(p.x)}
                cy={sy(p.y)}
                r={5}
                fill={i === outlineDragIndex ? SELECT : BOARD_EDGE}
                stroke="#0b1220"
                strokeWidth={1.5}
                style={{ cursor: 'grab' }}
                onPointerDown={grabVertex(i)}
              />
            ))}
          </g>
        )}
      </svg>
      <HelpTip helpId="pcb.fitView">
        <button
          type="button"
          data-testid="pcb-fit-to-view"
          onClick={fitToBoard}
          style={{
            position: 'absolute',
            top: 6,
            right: 6,
            border: `1px solid ${THEME.borderStrong}`,
            background: THEME.surfaceInput,
            color: THEME.textSoft,
            borderRadius: 4,
            fontSize: 11,
            padding: '0 8px',
            cursor: 'pointer',
          }}
        >
          Fit to View
        </button>
      </HelpTip>
    </div>
  )
}
