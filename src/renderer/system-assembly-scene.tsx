import { type PointerEvent, useEffect, useMemo, useRef, useState } from 'react'
import {
  buildBoardScene,
  defaultCamera,
  type Face,
  type GridRef,
  makeProjector,
  projectToScreen,
  rayPlaneZ,
  renderScene,
  type Scene,
  screenRay,
  type Vec3,
} from './pcb-3d.ts'
import {
  type BoardPose,
  type InstalledBoard,
  type inspectAssembly,
  MM_LIMIT,
  toAssembly,
} from './system-assembly.ts'

type Inspection = ReturnType<typeof inspectAssembly>
function rectangle(lo: Vec3, hi: Vec3, z: number): Vec3[] {
  return [
    { x: lo.x, y: lo.y, z },
    { x: hi.x, y: lo.y, z },
    { x: hi.x, y: hi.y, z },
    { x: lo.x, y: hi.y, z },
  ]
}

function frame(hi: Vec3): GridRef {
  const lines: GridRef['lines'] = []
  const lo = { x: 0, y: 0, z: 0 }
  const rim = rectangle(lo, hi, 0)
  for (const [i, a] of rim.entries()) {
    const b = rim[(i + 1) % 4]
    if (!b) continue
    lines.push(
      { a, b, axis: true },
      { a: { ...a, z: hi.z }, b: { ...b, z: hi.z }, axis: true },
      { a, b: { ...a, z: hi.z }, axis: true },
    )
  }
  const step = 10 ** Math.ceil(Math.log10(Math.max(hi.x, hi.y) / 25))
  if (step > 0) {
    for (let x = step; x < hi.x; x += step)
      lines.push({ a: { ...lo, x }, b: { ...lo, x, y: hi.y }, axis: false })
    for (let y = step; y < hi.y; y += step)
      lines.push({ a: { ...lo, y }, b: { ...lo, y, x: hi.x }, axis: false })
  }
  return {
    lines,
    labels: [
      { at: { ...lo, x: hi.x }, text: '+X' },
      { at: { ...lo, y: hi.y }, text: '+Y' },
      { at: { ...lo, z: hi.z }, text: '+Z' },
      { at: lo, text: '0' },
    ],
  }
}

function boardFaces(b: InstalledBoard, lift: number): Face[] {
  const { board, stackup, pose, state } = b
  const scene = buildBoardScene(
    board,
    { traces: state.traces, vias: state.vias, unrouted: [] },
    stackup,
    0,
    false,
    state.recesses,
  )
  const shifted = { ...pose, z: pose.z + lift }
  const world = (p: Vec3) => toAssembly(board, shifted, p)
  const faces = scene.faces.map((f) => ({
    ...f,
    verts: f.verts.map(world),
    decals: f.decals.map((d) => ({ ...d, verts: d.verts.map(world) })),
  }))
  for (const post of b.posts) {
    const base = rectangle(post.lo, post.hi, 0)
    for (const [i, a] of base.entries()) {
      const c = base[(i + 1) % 4]
      if (c)
        faces.push({
          verts: [a, c, { ...c, z: post.hi.z }, { ...a, z: post.hi.z }],
          color: '#ae8854',
          decals: [],
        })
    }
    faces.push({ verts: rectangle(post.lo, post.hi, post.hi.z), color: '#f2c78a', decals: [] })
  }
  return faces
}

export function assemblyScene({ boards, layout }: Inspection, exploded: boolean) {
  const gap = exploded ? Math.max(...boards.map((b) => b.bounds.hi.z - b.bounds.lo.z), 0) + 5 : 0
  const lifts = new Map(boards.map((b, i) => [b.source.id, (i + 1) * gap]))
  const lift = (id: string) => lifts.get(id) ?? 0
  const faces = boards.flatMap((b) => boardFaces(b, lift(b.source.id)))
  const { x, y, z } = layout.enclosure
  const height = Math.max(z, ...boards.map((b) => b.bounds.hi.z + lift(b.source.id)))
  const scene: Scene = {
    faces,
    grid: frame(layout.enclosure),
    center: { x: x / 2, y: y / 2, z: height / 2 },
    diagonal: Math.hypot(x, y, height),
    copperZ: { top: 0, bottom: 0 },
  }
  return { scene, lift }
}

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v))
const initialView = { azimuthDeg: -66, elevationDeg: 40, zoom: 1.22 }
type Drag = {
  x: number
  y: number
  view: typeof initialView
  id: number
  start: { x: number; y: number } | null
}
export function AssemblyScene({
  inspection,
  active,
  select,
  move,
  cableId,
}: {
  inspection: Inspection
  active: InstalledBoard
  select: (id: string) => void
  move: (pose: BoardPose) => void
  cableId: string | undefined
}) {
  const [exploded, setExploded] = useState(false)
  const [view, setView] = useState(initialView)
  const [moving, setMoving] = useState(false)
  const [preview, setPreview] = useState<{ x: number; y: number }>()
  const [size, setSize] = useState({ width: 0, height: 0 })
  const canvas = useRef<HTMLCanvasElement>(null)
  const drag = useRef<Drag | null>(null)
  const { width, height } = size
  const { scene, lift } = useMemo(() => assemblyScene(inspection, exploded), [inspection, exploded])
  const { camera, projector } = useMemo(() => {
    const base = defaultCamera(scene)
    const camera = {
      ...base,
      ...view,
      distance: (base.distance * Math.max(1, height / Math.max(width, 1))) / view.zoom,
    }
    return { camera, projector: makeProjector(camera, width, height) }
  }, [scene, width, height, view])
  useEffect(() => {
    const el = canvas.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const resize = () => setSize({ width: el.clientWidth, height: el.clientHeight })
    const observer = new ResizeObserver(resize)
    observer.observe(el)
    const refreshTheme = () => setView((v) => ({ ...v }))
    window.addEventListener('chipblocks:theme', refreshTheme)
    function wheel(e: WheelEvent) {
      e.preventDefault()
      setView((v) => ({ ...v, zoom: clamp(v.zoom * Math.exp(-e.deltaY * 0.001), 0.5, 5) }))
    }
    el.addEventListener('wheel', wheel, { passive: false })
    return () => {
      observer.disconnect()
      window.removeEventListener('chipblocks:theme', refreshTheme)
      el.removeEventListener('wheel', wheel)
    }
  }, [])
  useEffect(() => {
    const el = canvas.current
    if (!el || width === 0 || height === 0) return
    const ctx = el.getContext('2d')
    if (!ctx) return
    const ratio = window.devicePixelRatio || 1
    el.width = Math.round(width * ratio)
    el.height = Math.round(height * ratio)
    const color = (token: string) => getComputedStyle(el).getPropertyValue(`--sys-${token}`).trim()
    renderScene(ctx, scene, camera, width, height, ratio, color('base'))
    const draw = (points: Vec3[], ink: string, stroke: number, markers = false) => {
      ctx.strokeStyle = ink
      ctx.fillStyle = ink
      ctx.lineWidth = stroke
      ctx.beginPath()
      let begun = false
      const projected = points.map((p) => projectToScreen(projector, p))
      for (const p of projected) {
        if (!p) {
          begun = false
          continue
        }
        if (begun) ctx.lineTo(p.x, p.y)
        else ctx.moveTo(p.x, p.y)
        begun = true
      }
      ctx.stroke()
      if (markers)
        for (const p of projected)
          if (p) {
            ctx.beginPath()
            ctx.arc(p.x, p.y, stroke + 1, 0, 2 * Math.PI)
            ctx.fill()
          }
    }
    const ink = color('accent')
    const { lo, hi } = active.slab
    const rim = rectangle(lo, hi, hi.z + lift(active.source.id))
    draw([...rim, ...rim.slice(0, 1)], ink, 1.8)
    if (preview) {
      const marker = rim.map((p) => ({ ...p, x: p.x + preview.x, y: p.y + preview.y }))
      ctx.setLineDash([5, 3])
      draw([...marker, ...marker.slice(0, 1)], ink, 2)
      ctx.setLineDash([])
    }
    for (const path of inspection.paths) {
      const { cable } = path
      const selected = cable.id === cableId
      const points = path.points.map((p, i) => ({
        ...p,
        z:
          p.z +
          (i === 0
            ? lift(cable.from.boardId)
            : i === path.points.length - 1
              ? lift(cable.to.boardId)
              : 0),
      }))
      const short = path.lengthMm > cable.lengthM * 1000 + 1e-7
      ctx.globalAlpha = !cableId || selected ? 1 : 0.45
      draw(points, color('base'), selected ? 6 : 4)
      draw(
        points,
        short ? color('danger') : selected ? color('warn') : color('teal'),
        selected ? 3 : 1.8,
        true,
      )
      ctx.globalAlpha = 1
    }
    ctx.font = '600 12px system-ui'
    ctx.textBaseline = 'middle'
    for (const [index, b] of inspection.boards.entries()) {
      const pos = projectToScreen(projector, { ...b.slab.lo, z: b.slab.hi.z + lift(b.source.id) })
      if (!pos) continue
      const label = String(index + 1).padStart(2, '0')
      ctx.fillStyle = b === active ? ink : color('panel')
      ctx.fillRect(pos.x - 13, pos.y - 10, 26, 20)
      ctx.fillStyle = b === active ? color('base') : color('fg')
      ctx.fillText(label, pos.x - 8, pos.y)
    }
  }, [active, cableId, inspection, width, height, scene, camera, projector, lift, preview])

  function ray(e: PointerEvent<HTMLCanvasElement>) {
    const rect = e.currentTarget.getBoundingClientRect()
    return screenRay(projector, e.clientX - rect.left, e.clientY - rect.top)
  }
  function delta(e: PointerEvent<HTMLCanvasElement>, origin: Drag) {
    const p = rayPlaneZ(ray(e), active.slab.hi.z + lift(active.source.id))
    if (!p || !origin.start) return
    return {
      x: Math.round((p.x - origin.start.x) * 10) / 10,
      y: Math.round((p.y - origin.start.y) * 10) / 10,
    }
  }
  function begin(e: PointerEvent<HTMLCanvasElement>) {
    if (e.button !== 0 || drag.current) return
    e.currentTarget.setPointerCapture(e.pointerId)
    drag.current = {
      id: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      view,
      start: moving ? rayPlaneZ(ray(e), active.slab.hi.z + lift(active.source.id)) : null,
    }
  }
  function motion(e: PointerEvent<HTMLCanvasElement>) {
    const origin = drag.current
    if (!origin || origin.id !== e.pointerId) return
    if (moving) {
      setPreview(delta(e, origin))
      return
    }
    setView({
      ...view,
      azimuthDeg: origin.view.azimuthDeg + (e.clientX - origin.x) * 0.45,
      elevationDeg: clamp(origin.view.elevationDeg + (e.clientY - origin.y) * 0.4, 5, 90),
    })
  }
  function release(e: PointerEvent<HTMLCanvasElement>) {
    const origin = drag.current
    if (!origin || origin.id !== e.pointerId) return
    drag.current = null
    setPreview(undefined)
    if (moving) {
      const diff = delta(e, origin)
      if (diff && (diff.x || diff.y)) {
        const p = active.pose
        move({
          ...p,
          x: clamp(p.x + diff.x, -MM_LIMIT, MM_LIMIT),
          y: clamp(p.y + diff.y, -MM_LIMIT, MM_LIMIT),
        })
      }
      return
    }
    if (Math.hypot(origin.x - e.clientX, origin.y - e.clientY) > 4) return
    const hit = [...inspection.boards]
      .sort((a, b) => b.slab.hi.z + lift(b.source.id) - (a.slab.hi.z + lift(a.source.id)))
      .find((b) => {
        const { lo, hi } = b.slab
        const p = rayPlaneZ(ray(e), hi.z + lift(b.source.id))
        return p && p.x >= lo.x && p.x <= hi.x && p.y >= lo.y && p.y <= hi.y
      })
    if (hit) select(hit.source.id)
  }
  return (
    <>
      <div className="sys-tools">
        <div className="sys-actions">
          <button type="button" aria-pressed={!moving} onClick={() => setMoving(false)}>
            Orbit
          </button>
          <button type="button" aria-pressed={moving} onClick={() => setMoving(true)}>
            Move board
          </button>
          <button type="button" aria-pressed={exploded} onClick={() => setExploded(!exploded)}>
            Exploded
          </button>
        </div>
        <div className="sys-actions">
          <button type="button" onClick={() => setView({ ...view, elevationDeg: 90 })}>
            Top
          </button>
          <button type="button" onClick={() => setView({ ...view, elevationDeg: 20 })}>
            Low
          </button>
          <button type="button" onClick={() => setView(initialView)}>
            Reset view
          </button>
        </div>
      </div>
      <div className="sys-viewport">
        <canvas
          className="sys-assembly-canvas"
          data-testid="system-assembly-scene"
          role="img"
          aria-label="Physical board layout in the enclosure"
          ref={canvas}
          onPointerDown={begin}
          onPointerMove={motion}
          onPointerUp={release}
          onLostPointerCapture={() => {
            drag.current = null
            setPreview(undefined)
          }}
        />
        <div className="sys-zoom">
          <button
            type="button"
            aria-label="Zoom out"
            onClick={() => setView({ ...view, zoom: Math.max(0.5, view.zoom / 1.3) })}
          >
            −
          </button>
          <button
            type="button"
            aria-label="Zoom in"
            onClick={() => setView({ ...view, zoom: Math.min(5, view.zoom * 1.3) })}
          >
            +
          </button>
        </div>
      </div>
      <div className="sys-hint">
        {moving
          ? 'Drag to shift the selected board in X and Y.'
          : 'Drag to orbit. Click a board to select it.'}{' '}
        Scroll to zoom.{' '}
        {exploded
          ? 'Exploded positions are illustrative. Checks use installed positions.'
          : 'Cable paths are shown through boards.'}
      </div>
    </>
  )
}
