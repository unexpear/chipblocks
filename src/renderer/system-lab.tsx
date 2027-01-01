import { useEffect, useMemo, useRef, useState } from 'react'
import { CheckEditor, EventEditor } from './system-lab-controls.tsx'
import type { SystemDesign, SystemDiagnostic } from './system-model.ts'
import { traceSystemPath } from './system-path.ts'
import { SystemPreview } from './system-preview.tsx'
import {
  type Channel,
  MAX_SYSTEM_STEPS,
  type SystemScenario,
  stepsUsed,
} from './system-scenario-data.ts'
import { exercise, newScenario, scenarioReport } from './system-scenarios.ts'
import { type Probes, SystemScope } from './system-scope.tsx'
import { type SystemFrame, systemPartKey } from './system-simulation.ts'
import { download, reading } from './system-ui.ts'
import { SystemCanvas } from './system-ui-canvas.tsx'
import { SystemWhy } from './system-why.tsx'
import type { SystemWorkspaceProps } from './system-workspace.tsx'
import './system-lab.css'

const tools = ['Events', 'Tests', 'Parts', 'Why'] as const
const overlays = ['Voltage', 'Current', 'Loss', 'Rise'] as const
const initial = newScenario('first', 'Startup')
type Props = Pick<
  SystemWorkspaceProps,
  'design' | 'analysis' | 'onOpen' | 'onChange' | 'active' | 'report'
> & { onLocate: (d: SystemDiagnostic) => void }

function Parts({
  design,
  frame,
  boardId,
  partId,
  onSelect,
  onOpen,
  onProbe,
  highlight,
}: {
  design: SystemDesign
  frame: SystemFrame | undefined
  boardId: string
  partId: string
  onSelect: (boardId: string, partId: string) => void
  onOpen: Props['onOpen']
  onProbe: (channel: Channel) => void
  highlight: Set<string>
}) {
  const board = design.boards.find((b) => b.id === boardId) ?? design.boards[0]
  if (!board) return null
  return (
    <>
      <select
        aria-label="Inspect circuit"
        value={board.id}
        onChange={(e) => onSelect(e.target.value, '')}
      >
        {design.boards.map((b) => (
          <option key={b.id} value={b.id}>
            {b.name} · Rev {b.revision}
          </option>
        ))}
      </select>
      <div className="sys-pair">
        <button type="button" onClick={() => onOpen(board.id, 'schematic')}>
          Open circuit
        </button>
        <button type="button" onClick={() => onOpen(board.id, 'board')}>
          Open PCB
        </button>
      </div>
      <SystemPreview
        board={board}
        partId={partId}
        frame={frame}
        onSelect={(id) => onSelect(board.id, id)}
      />
      <p>
        Choose a part to highlight connected wiring loops. Highlighting shows possible paths,
        including open contacts. Moving dots show measured current direction.
      </p>
      <div className="sys-supply">
        Board consumption <code>{reading(frame?.boardWatts.get(board.id), 'W')}</code>
      </div>
      {board.circuit.nodes.map((n) => {
        const key = systemPartKey(board.id, n.id)
        const state = frame?.parts.get(key)
        return (
          <div key={n.id} className="lab-part" data-highlight={highlight.has(key)}>
            <button
              type="button"
              aria-pressed={partId === n.id}
              onClick={() => onSelect(board.id, n.id === partId ? '' : n.id)}
            >
              {n.id} · {n.definition}
            </button>
            <div className="sys-pair">
              {state?.currentA !== undefined && (
                <button
                  type="button"
                  title="Probe branch current"
                  onClick={() => onProbe(['amps', board.id, n.id])}
                >
                  {reading(state.currentA, 'A')}
                </button>
              )}
              {state?.powerW !== undefined && (
                <button
                  type="button"
                  title="Probe part power"
                  onClick={() => onProbe(['watts', board.id, n.id])}
                >
                  {reading(state.powerW, 'W')}
                </button>
              )}
              {state?.rpm !== undefined && (
                <button
                  type="button"
                  title="Probe speed"
                  onClick={() => onProbe(['rpm', board.id, n.id])}
                >
                  {Math.round(state.rpm)} rpm
                </button>
              )}
              {state?.on !== undefined && (
                <button
                  type="button"
                  title="Probe state"
                  onClick={() => onProbe(['state', board.id, n.id])}
                >
                  {state.on ? 'On' : 'Off'}
                </button>
              )}
            </div>
            {partId === n.id &&
              state &&
              Array.from(state.terminalVolts, ([label, value]) => (
                <div className="sys-supply" key={label}>
                  {label}
                  <code>{reading(value, 'V')}</code>
                </div>
              ))}
          </div>
        )
      })}
    </>
  )
}

function usePlayback(active: boolean, length: number) {
  const [index, setIndex] = useState(0)
  const [speed, setSpeed] = useState(1)
  const [running, setRunning] = useState(false)
  const last = Math.max(0, length - 1)
  const sample = Math.min(last, index)
  const position = useRef(sample)
  position.current = sample
  const playing = running && active && sample < last
  useEffect(() => {
    if (!playing) return
    const start = performance.now()
    const origin = position.current
    const timer = setInterval(
      () => {
        const now = origin + Math.floor((performance.now() - start) * speed * 0.05)
        if (now >= last) setRunning(false)
        setIndex(Math.min(last, now))
      },
      Math.max(16, 20 / speed),
    )
    return () => clearInterval(timer)
  }, [playing, speed, last])
  function seek(next: number) {
    setRunning(false)
    setIndex(Math.min(last, Math.max(0, next)))
  }
  return {
    sample,
    playing,
    seek,
    controls: (
      <div className="lab-controls lab-play">
        <button
          type="button"
          className="sys-primary"
          disabled={!last}
          data-testid="system-play"
          onClick={() => {
            if (sample === last) setIndex(0)
            setRunning(!playing)
          }}
        >
          {playing ? 'Pause' : sample === last ? 'Replay' : 'Play'}
        </button>
        <button type="button" aria-label="Rewind" onClick={() => seek(0)}>
          ↤
        </button>
        <button
          type="button"
          aria-label="Previous sample"
          disabled={!sample}
          onClick={() => seek(sample - 1)}
        >
          −
        </button>
        <button
          type="button"
          aria-label="Next sample"
          data-testid="system-step"
          disabled={sample === last}
          onClick={() => seek(sample + 1)}
        >
          +
        </button>
        <input
          type="range"
          aria-label="Timeline sample"
          data-testid="system-scrub"
          min="0"
          max={last}
          value={sample}
          onChange={(e) => seek(Number(e.target.value))}
        />
        <select
          aria-label="Playback speed in samples per second"
          value={speed}
          onChange={(e) => setSpeed(Number(e.target.value))}
        >
          {[0.1, 0.5, 1, 2, 5].map((s) => (
            <option key={s} value={s}>
              {s * 50} steps/s
            </option>
          ))}
        </select>
      </div>
    ),
  }
}

export function SystemLab({ design, analysis, onChange, onOpen, active, report, onLocate }: Props) {
  const [id, setId] = useState('')
  const [board, setBoard] = useState('')
  const [part, setPart] = useState('')
  const [panel, setPanel] = useState<(typeof tools)[number]>('Events')
  const [overlay, setOverlay] = useState<(typeof overlays)[number]>('Voltage')
  const [chosen, setChosen] = useState<Probes>()
  const [sweep, setSweep] = useState(-1)
  const scenarios = design.scenarios ?? []
  const availableSteps = MAX_SYSTEM_STEPS - stepsUsed(scenarios)
  const scenario = scenarios.find((s) => s.id === id) ?? scenarios[0] ?? initial
  const value = scenario.sweep?.values[sweep]
  const result = useMemo(() => {
    // The DC analysis also changes when a project-local part or footprint is rebound.
    void analysis
    return exercise(design, scenario, value)
  }, [design, scenario, value, analysis])
  const { run, channels, checks, events } = result
  const { sample, playing, seek, controls } = usePlayback(active, run.frames.length)
  const frame = run.frames[sample]
  const highlight = useMemo(
    () => traceSystemPath(design, analysis, board, part),
    [design, analysis, board, part],
  )
  const motor = channels.find((c) => c.key[0] === 'rpm')?.key
  const probes: Probes =
    chosen ??
    (motor?.[0] === 'rpm'
      ? [['amps', motor[1], motor[2]], motor]
      : [channels[0]?.key ?? ['total'], channels[1]?.key ?? ['total']])
  const liveIssues = run.diagnostics.filter((d) => d.severity === 'error')
  const broken = new Set(
    events.flatMap((e) =>
      e.cableId && frame && frame.timeMs >= e.atMs && frame.timeMs < (e.untilMs ?? Infinity)
        ? [e.cableId]
        : [],
    ),
  )
  function probe(i: number, key: Channel) {
    setChosen(i ? [probes[0], key] : [key, probes[1]])
  }
  function choose(id: string) {
    setId(id)
    setSweep(-1)
    seek(0)
  }
  function save(next: SystemScenario) {
    choose(next.id)
    onChange({
      ...design,
      scenarios: scenarios.length ? scenarios.map((s) => (s === scenario ? next : s)) : [next],
    })
  }
  function select(boardId: string, partId = '') {
    setBoard(boardId)
    setPart(partId)
    setPanel('Parts')
  }
  return (
    <div className="sys-body sys-lab">
      <main>
        <div className="lab-controls lab-strip">
          <select
            aria-label="Scenario"
            value={scenario.id}
            onChange={(e) => choose(e.target.value)}
          >
            {(scenarios.length ? scenarios : [initial]).map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={scenarios.length >= 8 || availableSteps < 2}
            onClick={() => {
              const next = scenarios.length
                ? newScenario(crypto.randomUUID(), `Scenario ${scenarios.length + 1}`)
                : initial
              onChange({
                ...design,
                scenarios: [...scenarios, { ...next, steps: Math.min(next.steps, availableSteps) }],
              })
              choose(next.id)
              setPanel('Events')
            }}
          >
            {scenarios.length ? '+ New' : 'Keep run'}
          </button>
          {scenarios.length > 0 && (
            <button
              type="button"
              title="Delete scenario"
              onClick={() => {
                const { scenarios: all, ...rest } = design
                const others = all?.filter((s) => s !== scenario) ?? []
                choose('')
                onChange(others.length ? { ...rest, scenarios: others } : rest)
              }}
            >
              Delete
            </button>
          )}
          {scenario.sweep && (
            <select
              aria-label="Sweep value"
              value={value === undefined ? -1 : sweep}
              onChange={(e) => {
                setSweep(Number(e.target.value))
                seek(0)
              }}
            >
              <option value="-1">Base run</option>
              {scenario.sweep.values.map((v, i) => (
                <option key={JSON.stringify([i, v])} value={i}>
                  Sweep {i + 1} · {v}
                </option>
              ))}
            </select>
          )}
          <select
            aria-label="Pin overlay"
            value={overlay}
            onChange={(e) => setOverlay(e.target.value as typeof overlay)}
          >
            {overlays.map((o) => (
              <option key={o} value={o}>
                {o === 'Voltage'
                  ? 'Pin voltage'
                  : o === 'Rise'
                    ? 'Steady rise'
                    : `Lead ${o.toLowerCase()}`}
              </option>
            ))}
          </select>
          <button
            type="button"
            data-testid="system-simulation-status"
            data-pass={run.status === 'solved' && !run.diagnostics.length}
            onClick={() => setPanel('Why')}
          >
            {run.status} {run.diagnostics.length ? `· ${run.diagnostics.length} notes` : ''}
          </button>
        </div>
        {frame ? (
          <SystemCanvas
            design={design}
            analysis={{ ...analysis, ...frame, diagnostics: liveIssues }}
            boardId={board}
            pending={undefined}
            cableId={probes[0][0] === 'current' ? probes[0][1] : undefined}
            live={{ frame, playing, highlight: highlight.cables, overlay, broken }}
            onCancel={() => setPart('')}
            onMove={(next) =>
              onChange({
                ...design,
                boards: design.boards.map((b) => (b.id === next.id ? next : b)),
              })
            }
            onSelect={(id) => select(id)}
            onPin={(end) => probe(0, ['pin', end.boardId, end.connectorId, end.pinId])}
            onWire={(id) => probe(0, ['current', id])}
          />
        ) : (
          <div className="sys-empty">
            <div>
              <h2>Recording unavailable</h2>
              <p>{run.diagnostics.at(-1)?.message}</p>
              <button type="button" onClick={() => setPanel('Why')}>
                Inspect cause
              </button>
            </div>
          </div>
        )}
        <div className="lab-timeline">
          <code data-testid="system-time">
            {frame ? `${Number(frame.timeMs.toPrecision(6))} ms` : '—'}
          </code>
          {controls}
        </div>
        <SystemScope
          channels={channels}
          run={run}
          sample={sample}
          probes={probes}
          probe={probe}
          seek={seek}
        />
      </main>
      <aside>
        <nav aria-label="Simulation tools">
          {tools.map((tab) => (
            <button
              key={tab}
              type="button"
              aria-pressed={panel === tab}
              onClick={() => setPanel(tab)}
              data-testid={`system-lab-${tab.toLowerCase()}`}
            >
              {tab}
            </button>
          ))}
        </nav>
        <div className="sys-details" key={JSON.stringify([scenario.id, panel])}>
          {checks.length > 0 && panel !== 'Tests' && (
            <button
              type="button"
              data-pass={checks.every((c) => c.pass)}
              onClick={() => setPanel('Tests')}
            >
              {checks.filter((c) => c.pass).length} of {checks.length} tests passed
            </button>
          )}
          {panel === 'Events' && <EventEditor scenario={scenario} save={save} design={design} />}
          {panel === 'Tests' && (
            <CheckEditor
              scenario={scenario}
              save={save}
              result={result}
              probes={probes}
              onDownload={() =>
                download((report ?? scenarioReport(design)).text, 'system-tests.txt')
              }
            />
          )}
          {panel === 'Parts' && (
            <Parts
              design={design}
              frame={frame}
              boardId={board}
              partId={part}
              highlight={highlight.parts}
              onSelect={select}
              onOpen={onOpen}
              onProbe={(key) => probe(0, key)}
            />
          )}
          {panel === 'Why' && (
            <SystemWhy
              design={design}
              events={events}
              run={run}
              frame={frame}
              onLocate={onLocate}
            />
          )}
        </div>
      </aside>
    </div>
  )
}
