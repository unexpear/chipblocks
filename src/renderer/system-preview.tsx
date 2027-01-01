import {
  applyNodeChanges,
  ConnectionMode,
  Handle,
  type Node,
  type NodeProps,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useNodesInitialized,
  useReactFlow,
} from '@xyflow/react'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { circuitFileToFlow } from './circuit-flow.ts'
import { HealthContext, type NodeHealth, wavelengthToColor } from './health.ts'
import { edgeTypes, type Point, WireGeomContext } from './net-edge.tsx'
import {
  blownFuse,
  type Parameters,
  relayWithCoilState,
  replacedFuse,
  sourceTerminalCount,
  spdtOnA,
  switchClosed,
  toggledSpdt,
  toggledSwitch,
} from './part-defaults.ts'
import { type DeviceNodeData, nodeTypes } from './symbols.tsx'
import type { SystemBoard } from './system-model.ts'
import { type SystemFrame, systemPartKey } from './system-simulation.ts'
import { reading } from './system-ui.ts'
import { markableWireCrossings, WireCrossingsOverlay } from './wire-crossings.tsx'
import './system-preview.css'

type Props = {
  board: SystemBoard
  frame: SystemFrame | undefined
  partId: string
  onSelect: (partId: string) => void
}

function liveParameters(definition: string, parameters: Parameters | undefined, on: boolean) {
  if (definition === 'fuse') return on ? replacedFuse(parameters) : blownFuse(parameters)
  if (definition === 'relay')
    return relayWithCoilState(parameters, on ? 'energized' : 'de_energized')
  if (definition === 'switch_spdt' && spdtOnA(parameters) === on) return toggledSpdt(parameters)
  if (
    (definition === 'switch_spst_toggle' || definition === 'switch_spst_momentary') &&
    switchClosed(parameters) !== on
  )
    return toggledSwitch(parameters)
  return parameters
}

// Reuse the schematic's DeviceNode and BlockNode. They own rotated handle measurement,
// custom symbol sizes and pin numbers. Only disposable node data receives replay state.
export function previewParts(
  nodes: Node[],
  boardId: string,
  frame: SystemFrame | undefined,
  partId: string,
) {
  const health = new Map<string, NodeHealth>()
  const parts = nodes.map((n) => {
    const { definition, parameters } = n.data as DeviceNodeData
    const sample = frame?.parts.get(systemPartKey(boardId, n.id))
    const live =
      sample?.on === undefined ? parameters : liveParameters(definition, parameters, sample.on)
    if ((definition === 'led' || definition === 'led_uv_algan') && sample?.on) {
      const nm = parameters?.peak_wavelength?.value
      const glow =
        nm && typeof nm === 'object' && 'amount' in nm && typeof nm.amount === 'number'
          ? wavelengthToColor(nm.amount)
          : undefined
      health.set(n.id, { lit: true, ...(glow ? { glow } : {}) })
    }
    return {
      ...n,
      ariaLabel: `${n.id} · ${n.type === 'inputHeader' ? 'external supply input' : definition}`,
      selected: n.id === partId,
      className: Math.abs(Number(n.data.rotation) % 180) === 90 ? 'sys-preview-vertical' : '',
      ...(live !== parameters ? { data: { ...n.data, parameters: live } } : {}),
    }
  })
  return { parts, health }
}

const padding = 0.18

function InputHeader({ id, data }: NodeProps) {
  const { rotation = 0 } = data as DeviceNodeData
  return (
    <div className="sys-input-header" style={{ transform: `rotate(${rotation}deg)` }}>
      <Handle
        id="terminal_positive"
        type="source"
        position={Position.Left}
        style={{ background: 'var(--statusDanger)' }}
      />
      <Handle
        id="terminal_negative"
        type="source"
        position={Position.Right}
        style={{ background: 'var(--accentBlue)' }}
      />
      <svg
        width="80"
        height="44"
        style={{ overflow: 'visible' }}
        aria-label="External supply input"
        role="img"
      >
        <path d="M0,22 H22 M58,22 H80" stroke="currentColor" strokeWidth="2" fill="none" />
        <rect
          x="22"
          y="11"
          width="36"
          height="22"
          stroke="currentColor"
          strokeWidth="2"
          fill="none"
        />
        <rect x="27" y="19" width="6" height="6" fill="currentColor" />
        <circle cx="50" cy="22" r="3" fill="currentColor" />
        <g textAnchor="middle" fontSize="12" fill="currentColor">
          <text x="12" y="17" transform={`rotate(${-rotation} 12 13)`}>
            +
          </text>
          <text x="68" y="17" transform={`rotate(${-rotation} 68 13)`}>
            −
          </text>
          <text
            x="40"
            y={Math.abs(rotation % 180) === 90 ? 76 : 55}
            fontSize="9"
            transform={`rotate(${-rotation} 40 22)`}
          >
            {id.length > 12 ? `${id.slice(0, 10)}…` : id} · input
          </text>
        </g>
      </svg>
    </div>
  )
}
const previewNodeTypes = { ...nodeTypes, inputHeader: InputHeader }
export function previewNodes(board: SystemBoard, nodes: Node[]) {
  const inputs = new Set(
    board.connectors.flatMap((c) =>
      c.pins
        .filter((p) => p.role === 'load' && p.terminal === 'terminal_positive')
        .map((p) => p.partId),
    ),
  )
  return nodes.map((n) =>
    inputs.has(n.id) &&
    n.data.definition === 'power_source' &&
    sourceTerminalCount((n.data as DeviceNodeData).parameters) === 2
      ? { ...n, type: 'inputHeader' }
      : n,
  )
}

export function previewBounds(board: SystemBoard, nodes: Node[]) {
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity
  const include = (x: number, y: number) => {
    minX = Math.min(minX, x)
    minY = Math.min(minY, y)
    maxX = Math.max(maxX, x)
    maxY = Math.max(maxY, y)
  }
  for (const n of nodes) {
    const { x, y } = n.position
    const w = n.measured?.width ?? 0,
      h = n.measured?.height ?? 0
    const radians = (Number(n.data.rotation ?? 0) * Math.PI) / 180
    const cos = Math.abs(Math.cos(radians)),
      sin = Math.abs(Math.sin(radians))
    const radiusX = (w * cos + h * sin) / 2,
      radiusY = (w * sin + h * cos) / 2
    include(x + w / 2 - radiusX, y + h / 2 - radiusY)
    include(x + w / 2 + radiusX, y + h / 2 + radiusY + 16)
  }
  for (const wire of board.circuit.wires) for (const p of wire.waypoints ?? []) include(p.x, p.y)
  return { x: minX - 6, y: minY - 6, width: maxX - minX + 12, height: maxY - minY + 12 }
}

function Picture({ board, frame, partId, onSelect, large }: { large: boolean } & Props) {
  const flow = useMemo(() => circuitFileToFlow(board.circuit), [board.circuit])
  const [measured, setMeasured] = useState(() => (flow.ok ? flow.nodes : []))
  const id = useId()
  const { fitView, fitBounds, zoomIn, zoomOut } = useReactFlow()
  const fitAll = useCallback(
    () => void fitBounds(previewBounds(board, measured), { padding }),
    [board, measured, fitBounds],
  )
  const initialized = useNodesInitialized()
  const panel = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!initialized || !panel.current) return
    const observer = new ResizeObserver(fitAll)
    observer.observe(panel.current)
    return () => observer.disconnect()
  }, [initialized, fitAll])
  const gathered = useRef(new Map<string, Point[]>())
  const scheduled = useRef<number | null>(null)
  useEffect(
    () => () => {
      if (scheduled.current !== null) cancelAnimationFrame(scheduled.current)
      scheduled.current = null
    },
    [],
  )
  const [geometry, setGeometry] = useState(new Map<string, Point[]>())
  const report = useCallback((id: string, points: Point[]) => {
    gathered.current.set(id, points)
    if (scheduled.current === null)
      scheduled.current = requestAnimationFrame(() => {
        setGeometry(new Map(gathered.current))
        scheduled.current = null
      })
  }, [])
  const marks = useMemo(
    () => (flow.ok ? markableWireCrossings(geometry, flow.edges, 2000) : undefined),
    [flow, geometry],
  )
  const display = useMemo(
    () =>
      flow.ok ? previewParts(previewNodes(board, measured), board.id, frame, partId) : undefined,
    [board, flow, frame, partId, measured],
  )
  if (!flow.ok) return <p>{flow.reason}</p>
  if (!marks || !display?.parts.length) return <p>No parts on this board.</p>
  const selected = frame?.parts.get(systemPartKey(board.id, partId))
  return (
    <>
      {large && (
        <div className="sys-actions">
          <button type="button" onClick={fitAll}>
            Fit circuit
          </button>
          <button
            type="button"
            disabled={!partId}
            onClick={() => void fitView({ nodes: [{ id: partId }], maxZoom: 2, padding })}
          >
            Find part
          </button>
          <button type="button" aria-label="Zoom out" onClick={() => void zoomOut()}>
            −
          </button>
          <button type="button" aria-label="Zoom in" onClick={() => void zoomIn()}>
            +
          </button>
        </div>
      )}
      <div ref={panel} className="sys-circuit-preview" data-testid="system-preview">
        <WireGeomContext.Provider value={report}>
          <HealthContext.Provider value={display.health}>
            <ReactFlow
              id={id}
              nodes={display.parts}
              edges={flow.edges}
              nodeTypes={previewNodeTypes}
              edgeTypes={edgeTypes}
              nodesDraggable={false}
              nodesConnectable={false}
              edgesFocusable={false}
              edgesReconnectable={false}
              connectionMode={ConnectionMode.Loose}
              deleteKeyCode={null}
              multiSelectionKeyCode={null}
              selectionKeyCode={null}
              onNodesChange={(changes) => {
                const sizes = changes.filter((c) => c.type === 'dimensions')
                if (sizes.length) setMeasured((prev) => applyNodeChanges(sizes, prev))
                for (const change of changes)
                  if (change.type === 'select' && change.selected) onSelect(change.id)
              }}
              panOnDrag={large}
              zoomOnScroll={large}
              zoomOnDoubleClick={false}
              preventScrolling={large}
              minZoom={0.001}
              proOptions={{ hideAttribution: true }}
            >
              <WireCrossingsOverlay {...marks} readOnly onJoin={() => {}} light={false} />
            </ReactFlow>
          </HealthContext.Provider>
        </WireGeomContext.Provider>
      </div>
      {large && (
        <div className="sys-supply">
          <span>
            {partId || 'Choose a part'}
            {frame && ` · ${Number(frame.timeMs.toPrecision(5))} ms`}
          </span>
          {selected && (
            <code>
              {[
                selected.currentA === undefined ? '' : reading(selected.currentA, 'A'),
                selected.powerW === undefined ? '' : reading(selected.powerW, 'W'),
                selected.rpm === undefined ? '' : `${Math.round(selected.rpm)} rpm`,
              ]
                .filter(Boolean)
                .join(' · ')}
            </code>
          )}
        </div>
      )}
    </>
  )
}

export function SystemPreview(props: Props) {
  const { board } = props
  const dialog = useRef<HTMLDialogElement>(null)
  const [large, setLarge] = useState(false)
  if (typeof ResizeObserver === 'undefined')
    return <p>Preview needs canvas sizing support. Open the circuit to inspect its wiring.</p>
  const picture = (
    <ReactFlowProvider key={JSON.stringify([board.id, board.revision])}>
      <Picture {...props} large={large} />
    </ReactFlowProvider>
  )
  return (
    <>
      {!large && picture}
      <button
        type="button"
        onClick={() => {
          dialog.current?.showModal()
          setLarge(true)
        }}
      >
        Enlarge circuit
      </button>
      <dialog
        className="sys-preview-dialog"
        ref={dialog}
        aria-label="Expanded circuit"
        onClose={() => setLarge(false)}
      >
        <div className="sys-supply">
          <strong>
            {board.name} · Rev {board.revision}
          </strong>
          <button type="button" onClick={() => dialog.current?.close()}>
            Close
          </button>
        </div>
        {large && picture}
      </dialog>
    </>
  )
}
