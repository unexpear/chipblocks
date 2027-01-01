import { type PointerEvent, useEffect, useRef, useState } from 'react'
import {
  type Endpoint,
  endpointKey,
  type SystemAnalysis,
  type SystemBoard,
  type SystemDesign,
} from './system-model.ts'
import { type SystemFrame, systemPartKey } from './system-simulation.ts'
import { reading } from './system-ui.ts'

type Point = { x: number; y: number }
type Frame = Point & { zoom: number }
type Jack = Point & { side: number }
const WIDTH = 245
const HEADER = 68
const STRIP = 31
const PIN = 36
const height = (b: SystemBoard) =>
  HEADER +
  (b.connectors.length ? b.connectors.reduce((h, c) => h + STRIP + PIN * c.pins.length, 0) : 42) +
  12

function fitBoards(boards: SystemBoard[], size: { width: number; height: number }): Frame {
  const left = Math.min(...boards.map((b) => b.x))
  const top = Math.min(...boards.map((b) => b.y))
  const w = Math.max(...boards.map((b) => b.x + WIDTH)) - left
  const h = Math.max(...boards.map((b) => b.y + height(b))) - top
  const zoom = Math.max(0.15, Math.min(1.15, (size.width - 72) / w, (size.height - 54) / h))
  return {
    zoom,
    x: (size.width - w * zoom) / 2 - left * zoom,
    y: (size.height - h * zoom) / 2 - top * zoom,
  }
}

function path(a: Jack, b: Jack, boards: SystemBoard[], lane: number) {
  const dx = b.x - a.x
  const left = Math.min(a.x, b.x),
    right = Math.max(a.x, b.x)
  const obstacles = boards.filter(
    (board) =>
      board.x > left &&
      board.x + WIDTH < right &&
      board.y < Math.max(a.y, b.y) &&
      board.y + height(board) > Math.min(a.y, b.y),
  )
  if (obstacles.length) {
    const top = Math.min(...obstacles.map((b) => b.y)) - 18 - lane * 4
    const bottom = Math.max(...obstacles.map((b) => b.y + height(b))) + 18 + lane * 4
    const y =
      Math.abs(a.y - top) + Math.abs(b.y - top) < Math.abs(a.y - bottom) + Math.abs(b.y - bottom)
        ? top
        : bottom
    const x1 = a.x + a.side * (28 + lane * 5),
      x2 = b.x + b.side * (28 + lane * 5)
    return `M${a.x} ${a.y} H${x1} V${y} H${x2} V${b.y} H${b.x}`
  }
  const offset = Math.max(54 + lane * 16, Math.abs(dx) * 0.42)
  return `M${a.x} ${a.y} C ${a.x + a.side * offset} ${a.y}, ${b.x + b.side * offset} ${b.y}, ${b.x} ${b.y}`
}

export function SystemCanvas({
  design,
  analysis,
  boardId,
  cableId,
  pending,
  onSelect,
  onWire,
  onPin,
  onMove,
  onCancel,
  live,
}: {
  live?: {
    frame: SystemFrame | undefined
    playing: boolean
    highlight: Set<string>
    overlay: 'Voltage' | 'Current' | 'Loss' | 'Rise'
    broken: Set<string>
  }
  design: SystemDesign
  analysis: SystemAnalysis
  boardId: string | undefined
  cableId: string | undefined
  pending: Endpoint | undefined
  onSelect: (id: string, end?: Endpoint) => void
  onWire: (id: string) => void
  onPin: (end: Endpoint) => void
  onMove: (board: SystemBoard) => void
  onCancel: () => void
}) {
  const viewport = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ width: 920, height: 440 })
  const [manual, setManual] = useState<Frame | null>(null)
  useEffect(() => {
    if (!viewport.current || typeof ResizeObserver === 'undefined') return
    const resize = new ResizeObserver(([entry]) => {
      if (!entry || entry.contentRect.width <= 0) return
      setSize({ width: entry.contentRect.width, height: entry.contentRect.height })
      setManual(null)
    })
    resize.observe(viewport.current)
    return () => resize.disconnect()
  }, [])
  const [drag, setDrag] = useState<{
    start: Point
    origin: Frame
    board: SystemBoard | undefined
    target: Point
  } | null>(null)
  const frame = manual ?? fitBoards(design.boards, size)
  function zoom(factor: number) {
    const zoom = Math.max(0.15, Math.min(2.5, frame.zoom * factor))
    const centered = (n: number, offset: number) => n / 2 + ((offset - n / 2) * zoom) / frame.zoom
    setManual({ zoom, x: centered(size.width, frame.x), y: centered(size.height, frame.y) })
  }
  function start(e: PointerEvent, board?: SystemBoard) {
    if (e.button !== 0) return
    e.currentTarget.setPointerCapture?.(e.pointerId)
    setDrag({ start: { x: e.clientX, y: e.clientY }, board, origin: frame, target: board ?? frame })
  }
  function move(e: PointerEvent) {
    if (!drag) return
    const { origin, board, start } = drag
    const x = e.clientX - start.x
    const y = e.clientY - start.y
    const target = board
      ? { x: Math.round(board.x + x / origin.zoom), y: Math.round(board.y + y / origin.zoom) }
      : { x: origin.x + x, y: origin.y + y }
    setDrag({ ...drag, target })
  }
  function stop() {
    if (!drag) return
    if (drag.board) {
      const { board, target } = drag
      if (board.x !== target.x || board.y !== target.y) {
        setManual(drag.origin)
        onMove({ ...board, ...target })
      }
    } else if (drag.origin.x !== drag.target.x || drag.origin.y !== drag.target.y)
      setManual({ ...drag.origin, ...drag.target })
    else onCancel()
    setDrag(null)
  }
  const view = drag && !drag.board ? { ...frame, ...drag.target } : frame
  const boards = design.boards.map((b) => (drag?.board?.id === b.id ? { ...b, ...drag.target } : b))
  const center = (Math.min(...boards.map((b) => b.x)) + Math.max(...boards.map((b) => b.x))) / 2
  const jacks = new Map<string, Jack>()
  const issues = analysis.diagnostics
  const badPins = new Set(
    issues.flatMap((i) => (i.endpoint && !i.cableId ? [endpointKey(i.endpoint)] : [])),
  )
  const broken = new Set(badPins)
  const faultyWires = new Set([...issues.map((d) => d.cableId), ...(live?.broken ?? [])])
  const atPin = new Map<string, string[]>()
  const peers = new Map<string, number>()
  const selectedEnds = new Set<string>()
  const locations = new Map(boards.map((b) => [b.id, b.x]))
  for (const wire of design.cables) {
    // Route each jack toward its peer, including both sides of a middle board.
    for (const [end, peer] of [
      [wire.from, wire.to],
      [wire.to, wire.from],
    ] as const) {
      const key = endpointKey(end)
      atPin.set(key, [...(atPin.get(key) ?? []), wire.id])
      peers.set(key, locations.get(peer.boardId) ?? center)
      if (wire.id === cableId || live?.highlight.has(wire.id)) selectedEnds.add(key)
      if (faultyWires.has(wire.id)) broken.add(key)
    }
  }
  const cards = boards.map((b, i) => {
    const watts = analysis.supplyWatts.get(b.id)
    const consumed = live?.frame?.boardWatts.get(b.id)
    const states = live
      ? b.circuit.nodes.flatMap((node) => {
          const state = live.frame?.parts.get(systemPartKey(b.id, node.id))
          if (state?.rpm === undefined && state?.on === undefined) return []
          return [{ id: node.id, on: state.on, rpm: state.rpm }]
        })
      : []
    const flagged = issues.some((d) => d.boardId === b.id || d.endpoint?.boardId === b.id)
    let y = b.y + HEADER
    return (
      <section
        key={b.id}
        className="sys-card"
        data-testid="system-board"
        data-board-id={b.id}
        aria-label={b.name}
        style={{ left: b.x, top: b.y, width: WIDTH, height: height(b) }}
        data-selected={boardId === b.id}
        data-issue={flagged}
      >
        <button
          className="sys-grip"
          type="button"
          style={{ height: HEADER }}
          onClick={() => onSelect(b.id)}
          title="Drag to move or use the arrow keys"
          aria-label={`Select ${b.name}`}
          onPointerDown={(e) => start(e, b)}
          onKeyDown={(e) => {
            const delta: Record<string, number[]> = {
              ArrowLeft: [-1, 0],
              ArrowRight: [1, 0],
              ArrowUp: [0, -1],
              ArrowDown: [0, 1],
            }
            const d = delta[e.key]
            if (!d) return
            e.preventDefault()
            e.stopPropagation()
            onSelect(b.id)
            onMove({ ...b, x: b.x + (d[0] ?? 0) * 10, y: b.y + (d[1] ?? 0) * 10 })
          }}
        >
          <span className="sys-index">{String(i + 1).padStart(2, '0')}</span>
          <span>
            <strong>{b.name}</strong>
            <small>
              Rev {b.revision}
              {watts !== undefined
                ? ` · ${reading(watts, 'W')} out`
                : consumed !== undefined
                  ? ` · ${reading(consumed, 'W')} in`
                  : ''}
            </small>
            {states.length > 0 && (
              <span className="lab-state">
                {states.map(({ id, on, rpm }) => (
                  <span
                    key={id}
                    data-on={on ?? !!rpm}
                    title={
                      id +
                      ' · ' +
                      (rpm === undefined ? (on ? 'on' : 'off') : `${Math.round(rpm)} rpm`)
                    }
                  >
                    {rpm !== undefined && (
                      <span
                        className="lab-rotor"
                        style={{
                          animationPlayState: live?.playing && rpm ? 'running' : 'paused',
                          animationDuration: `${60 / Math.max(1, Math.abs(rpm))}s`,
                          animationDirection: rpm < 0 ? 'reverse' : 'normal',
                        }}
                      >
                        ✣
                      </span>
                    )}
                    {id} {rpm === undefined ? (on ? 'on' : 'off') : `${Math.round(rpm)} rpm`}
                  </span>
                ))}
              </span>
            )}
          </span>
          <span aria-hidden="true">{flagged ? '!' : '⠿'}</span>
        </button>
        {!b.connectors.length && (
          <button className="sys-no-pins" type="button" onClick={() => onSelect(b.id)}>
            + Add a connector
          </button>
        )}
        {b.connectors.map((c) => {
          y += STRIP
          return (
            <div key={c.id}>
              <button
                type="button"
                style={{ height: STRIP }}
                className="sys-strip"
                onClick={() =>
                  onSelect(b.id, { boardId: b.id, connectorId: c.id, pinId: c.pins[0]?.id ?? '' })
                }
              >
                <strong>{c.name}</strong> {c.kind}
              </button>
              {c.pins.map((pin, pinIndex) => {
                const end = { boardId: b.id, connectorId: c.id, pinId: pin.id }
                const key = endpointKey(end)
                const selected = pending && endpointKey(pending) === key
                const leads = atPin.get(key) ?? []
                const lead =
                  cableId && leads.includes(cableId)
                    ? cableId
                    : leads.length === 1
                      ? leads[0]
                      : undefined
                const sample = lead ? analysis.cables.get(lead) : undefined
                const value =
                  live && live.overlay !== 'Voltage' && leads.length > 1 && !lead
                    ? 'Select lead'
                    : live?.overlay === 'Current'
                      ? reading(sample?.currentA, 'A')
                      : live?.overlay === 'Loss'
                        ? reading(sample?.lossW, 'W')
                        : live?.overlay === 'Rise'
                          ? reading(sample?.riseC, '°C')
                          : reading(analysis.pinVolts.get(key), 'V')
                const side = b.x > (peers.get(key) ?? center) ? -1 : 1
                jacks.set(key, { x: b.x + (side === 1 ? WIDTH : 0), y: y + PIN / 2, side })
                y += PIN
                return (
                  <button
                    type="button"
                    key={pin.id}
                    style={{ height: PIN }}
                    className="sys-pin"
                    data-testid="system-pin"
                    data-board-id={b.id}
                    data-connector-id={c.id}
                    data-pin-id={pin.id}
                    data-kind={c.kind}
                    data-side={side}
                    data-issue={broken.has(key)}
                    data-hot={!!selected || selectedEnds.has(key)}
                    data-wired={peers.has(key)}
                    aria-label={`${b.name} · ${c.name} · ${pin.label}`}
                    title={`${pin.partId} / ${pin.terminal} · pad ${pin.pad} · ${pin.role}${pin.required ? ' · required' : ''}`}
                    onClick={() => onPin(end)}
                  >
                    <strong title={`Pin ${pinIndex + 1} · ${pin.label}`}>
                      {pinIndex + 1} · {pin.label}
                    </strong>
                    <small>{pin.role}</small>
                    <code>{value}</code>
                  </button>
                )
              })}
            </div>
          )
        })}
      </section>
    )
  })
  return (
    <div
      className="sys-viewport"
      ref={viewport}
      onPointerMove={move}
      onPointerUp={stop}
      onPointerCancel={() => setDrag(null)}
    >
      <button
        type="button"
        className="sys-background"
        tabIndex={-1}
        aria-label="Drag to pan"
        onPointerDown={(e) => start(e)}
        style={{
          backgroundPosition: `${view.x}px ${view.y}px`,
          backgroundSize: `${24 * view.zoom}px ${24 * view.zoom}px`,
        }}
      />
      <div
        className="sys-scene"
        style={{ transform: `translate(${view.x}px,${view.y}px) scale(${view.zoom})` }}
      >
        <svg width="1" height="1" className="sys-leads" aria-label="Wiring">
          <title>Wiring</title>
          {design.cables.map((c, i) => {
            const a = jacks.get(endpointKey(c.from)),
              b = jacks.get(endpointKey(c.to))
            if (!a || !b) return null
            const issue =
              faultyWires.has(c.id) ||
              badPins.has(endpointKey(c.from)) ||
              badPins.has(endpointKey(c.to))
            const d = path(a, b, boards, i % 4)
            const amps = analysis.cables.get(c.id)?.currentA
            const highlighted = live?.highlight.has(c.id)
            return (
              <g
                key={c.id}
                data-cable-id={c.id}
                data-selected={cableId === c.id || highlighted}
                data-issue={issue}
                data-kind={c.kind}
                data-dim={!!live?.highlight.size && !highlighted && cableId !== c.id}
              >
                <title>
                  {c.name} · {reading(amps, 'A')}
                </title>
                <path d={d} stroke="var(--sys-base)" strokeWidth={8} />
                <path
                  d={d}
                  stroke="currentColor"
                  strokeWidth={cableId === c.id || highlighted ? 5 : 3}
                />
                {live && amps !== undefined && Math.abs(amps) > 1e-9 && (
                  <path
                    d={d}
                    className="lab-flow"
                    style={{
                      animationDirection: amps < 0 ? 'reverse' : 'normal',
                      animationPlayState: live.playing ? 'running' : 'paused',
                    }}
                  />
                )}
                {/* biome-ignore lint/a11y/useSemanticElements: SVG hit areas follow each wire path. The wire list has matching HTML buttons. */}
                <path
                  d={d}
                  stroke="transparent"
                  strokeWidth={18}
                  role="button"
                  tabIndex={0}
                  aria-label={`Inspect ${c.name}`}
                  onClick={() => onWire(c.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      onWire(c.id)
                    }
                  }}
                />
              </g>
            )
          })}
        </svg>
        {cards}
      </div>
      <div className="sys-zoom">
        <button type="button" aria-label="Zoom out" onClick={() => zoom(0.8)}>
          −
        </button>
        <button type="button" title="Fit all boards" onClick={() => setManual(null)}>
          Fit · {Math.round(view.zoom * 100)}%
        </button>
        <button type="button" aria-label="Zoom in" onClick={() => zoom(1.25)}>
          +
        </button>
      </div>
    </div>
  )
}
