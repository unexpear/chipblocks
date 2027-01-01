import { useState } from 'react'
import { SystemAcView } from './system-ac-view.tsx'
import { SystemAssembly } from './system-assembly-view.tsx'
import { SystemLab } from './system-lab.tsx'
import {
  type Endpoint,
  endpointKey,
  resolveEndpoint,
  type SystemAnalysis,
  type SystemDesign,
  type SystemDiagnostic,
} from './system-model.ts'
import type { scenarioReport } from './system-scenarios.ts'
import { cableAt, endpointTitle, reading } from './system-ui.ts'
import { SystemCanvas } from './system-ui-canvas.tsx'
import { BoardEditor, CableEditor } from './system-ui-editors.tsx'
import { DEFAULT_WIRE_GAUGE_AWG } from './wire-length.ts'
import './system-workspace.css'

export type SystemWorkspaceProps = {
  name: string
  active: boolean
  light: boolean
  design: SystemDesign
  analysis: SystemAnalysis
  availableBoards: { tabId: string; name: string }[]
  onChange: (design: SystemDesign) => void
  onAdd: (tabId: string) => void
  onRefresh: (boardId: string, tabId: string) => void
  onOpen: (boardId: string, mode: 'board' | 'schematic') => void
  onDemo: () => void
  onSave: () => void
  saving: boolean
  onExport: () => void
  exportNote: string | null
  report?: ReturnType<typeof scenarioReport>
  exportProblems: string[]
  canUndo: boolean
  canRedo: boolean
  onUndo: () => void
  onRedo: () => void
}

type Panel = 'Board' | 'Wire' | 'Checks'

export function SystemWorkspace(props: SystemWorkspaceProps) {
  const { design, analysis, availableBoards, onChange, exportProblems } = props
  const { boards, cables } = design
  const [panel, setPanel] = useState<Panel>('Board')
  const [view, setView] = useState<'Wiring' | 'Simulate' | 'AC' | '3D fit'>('Wiring')
  const [boardId, setBoardId] = useState('')
  const [wireId, setWireId] = useState('')
  const [first, setFirst] = useState<Endpoint>()
  const [initialPin, setInitialPin] = useState<Endpoint>()
  const [tabId, setTabId] = useState('')
  const source = availableBoards.find((t) => t.tabId === tabId) ?? availableBoards[0]
  const board = boards.find((b) => b.id === boardId) ?? boards[0]
  const cable = cables.find((c) => c.id === wireId) ?? cables[0]
  const pending =
    first && resolveEndpoint(design, first) && !cableAt(design, first) ? first : undefined
  const current = panel === 'Wire' && !cable ? 'Board' : panel
  const issues = analysis.diagnostics
  const terminal = boards.some((b) => b.connectors.some((c) => c.kind === 'terminal'))
  const status =
    analysis.status === 'solved'
      ? 'DC solved'
      : analysis.status === 'invalid'
        ? 'Invalid wiring'
        : 'Incomplete'
  function select(id: string, end?: Endpoint) {
    setInitialPin(end)
    setBoardId(id)
    setPanel('Board')
    setFirst(undefined)
  }
  function inspect(id: string) {
    setWireId(id)
    setPanel('Wire')
    setFirst(undefined)
  }
  function pin(end: Endpoint) {
    const existing = cableAt(design, end)
    if (existing) {
      inspect(existing.id)
      return
    }
    if (!pending || pending.boardId === end.boardId) {
      select(end.boardId, end)
      if (!pending || endpointKey(pending) !== endpointKey(end)) setFirst(end)
      return
    }
    if (cables.length >= 512) return
    const id = crypto.randomUUID()
    let n = 1
    while (cables.some((c) => c.name === `W${n}`)) n++
    onChange({
      ...design,
      cables: [
        ...cables,
        {
          id,
          name: `W${n}`,
          kind: 'wire',
          from: pending,
          to: end,
          lengthM: 0.3,
          gaugeAwg: DEFAULT_WIRE_GAUGE_AWG,
        },
      ],
    })
    inspect(id)
  }
  function locate(d: SystemDiagnostic) {
    if (d.cableId && cables.some((c) => c.id === d.cableId)) inspect(d.cableId)
    else if (d.boardId || d.endpoint) select(d.boardId ?? d.endpoint?.boardId ?? '', d.endpoint)
  }
  return (
    <div
      className="cb-system"
      data-testid="system-workspace"
      data-light={props.light}
      hidden={!props.active}
    >
      <header className="sys-header">
        <div className="sys-title">
          <svg
            width="34"
            height="34"
            viewBox="0 0 34 34"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.7"
          >
            <title>Connected boards</title>
            <rect x="2" y="5" width="11" height="17" rx="2" />
            <rect x="21" y="12" width="11" height="17" rx="2" />
            <path d="M13 10h3a3 3 0 0 1 3 3v3a2 2 0 0 0 2 2M13 16a2 2 0 0 1 2 2v3a3 3 0 0 0 3 3h3M6 10h3m-3 4h3m16 6h3m-3 4h3" />
          </svg>
          <div>
            <small>System</small>
            <h1>{props.name}</h1>
          </div>
        </div>
        {board && (
          <nav className="sys-actions sys-modes" aria-label="System views">
            {(['Wiring', 'Simulate', 'AC', '3D fit'] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                data-testid={`system-${mode.split(' ')[0]?.toLowerCase()}`}
                aria-pressed={view === mode}
                onClick={() => {
                  setFirst(undefined)
                  setView(mode)
                }}
              >
                {mode}
              </button>
            ))}
          </nav>
        )}
        <div className="sys-actions">
          <button
            type="button"
            data-testid="system-undo"
            onClick={props.onUndo}
            disabled={!props.canUndo}
          >
            Undo
          </button>
          <button
            type="button"
            data-testid="system-redo"
            onClick={props.onRedo}
            disabled={!props.canRedo}
          >
            Redo
          </button>
        </div>
        <div className="sys-actions">
          <button
            type="button"
            data-testid="system-save"
            disabled={props.saving}
            onClick={props.onSave}
          >
            {props.saving ? 'Saving…' : 'Save'}
          </button>
          <button
            type="button"
            data-testid="system-export"
            className="sys-primary"
            disabled={!boards.length || !!exportProblems.length}
            title={exportProblems[0] ?? 'Export the assembly ZIP'}
            onClick={props.onExport}
          >
            Export assembly
          </button>
        </div>
      </header>
      {props.exportNote && (
        <div role="status" className="sys-note">
          {props.exportNote}
        </div>
      )}
      {board && view === 'AC' ? (
        <SystemAcView design={design} analysis={analysis} />
      ) : board && view === '3D fit' ? (
        <SystemAssembly design={design} onChange={onChange} onOpen={props.onOpen} />
      ) : board && view === 'Simulate' ? (
        <SystemLab
          {...props}
          onLocate={(d) => {
            locate(d)
            setView('Wiring')
          }}
        />
      ) : (
        <div className="sys-body">
          <main>
            <div className="sys-tools">
              {source ? (
                <div className="sys-actions">
                  <select
                    aria-label="Open board tabs"
                    data-testid="system-source"
                    value={source.tabId}
                    onChange={(e) => setTabId(e.target.value)}
                  >
                    {availableBoards.map((tab) => (
                      <option key={tab.tabId} value={tab.tabId}>
                        {tab.name}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    data-testid="system-add-board"
                    disabled={boards.length >= 32}
                    onClick={() => {
                      props.onAdd(source.tabId)
                      setFirst(undefined)
                    }}
                  >
                    + Add board
                  </button>
                </div>
              ) : (
                <span>Open a board tab to add it here.</span>
              )}
              {board && (
                <button
                  type="button"
                  data-testid="system-checks"
                  className="sys-status"
                  data-issue={
                    issues.length > 0 || analysis.status !== 'solved' || exportProblems.length > 0
                  }
                  onClick={() => setPanel('Checks')}
                >
                  {status} ·{' '}
                  {issues.length
                    ? `${issues.length} issue${issues.length === 1 ? '' : 's'}`
                    : exportProblems.length
                      ? 'Check export'
                      : 'Checks'}
                </button>
              )}
            </div>
            {board ? (
              <>
                <SystemCanvas
                  key={boards.length}
                  design={design}
                  analysis={analysis}
                  boardId={current === 'Board' ? board.id : undefined}
                  cableId={current === 'Wire' ? cable?.id : undefined}
                  pending={pending}
                  onSelect={select}
                  onWire={inspect}
                  onPin={pin}
                  onMove={(next) =>
                    onChange({
                      ...design,
                      boards: boards.map((b) => (b.id === next.id ? next : b)),
                    })
                  }
                  onCancel={() => setFirst(undefined)}
                />
                <div className="sys-hint" aria-live="polite">
                  {cables.length >= 512 ? (
                    '512 wires connected. Remove one to add another.'
                  ) : pending ? (
                    <>
                      <strong>{endpointTitle(design, pending)}</strong> · Choose a pin on another
                      board.{' '}
                      <button type="button" onClick={() => setFirst(undefined)}>
                        Cancel
                      </button>
                    </>
                  ) : terminal ? (
                    'Select pins on different boards. A terminal can take multiple wires.'
                  ) : (
                    'Connect two free pins on different boards. Select a wire to inspect it.'
                  )}
                </div>
                <section className="sys-table" aria-label="Wires">
                  <div className="sys-columns">
                    <span>Wires · {cables.length}</span>
                    <span>From</span>
                    <span>To</span>
                    <span>Current</span>
                    <span>Drop</span>
                  </div>
                  {!cables.length && <p>Connected wires and DC readings will appear here.</p>}
                  {cables.map((c) => {
                    const values = analysis.cables.get(c.id)
                    const from = endpointTitle(design, c.from),
                      to = endpointTitle(design, c.to)
                    return (
                      <button
                        type="button"
                        className="sys-columns"
                        data-testid="system-cable"
                        key={c.id}
                        data-cable-id={c.id}
                        onClick={() => inspect(c.id)}
                        data-issue={issues.some((d) => d.cableId === c.id)}
                        aria-pressed={current === 'Wire' && cable === c}
                        title={`${c.name} · ${c.kind} · ${from} → ${to} · ${c.lengthM} m / ${c.gaugeAwg} AWG`}
                      >
                        <strong>{c.name}</strong>
                        <span>{from}</span>
                        <span>{to}</span>
                        <code>{reading(values?.currentA, 'A')}</code>
                        <code>{reading(values?.dropV, 'V')}</code>
                      </button>
                    )
                  })}
                </section>
              </>
            ) : (
              <div className="sys-empty">
                <div>
                  <small>System workspace</small>
                  <h2>Wire boards together</h2>
                  <p>
                    Add a snapshot from an open board tab. Expose its pads as connector pins, then
                    connect boards and check the voltage at each end.
                  </p>
                  <button
                    type="button"
                    data-testid="system-demo"
                    className="sys-primary"
                    onClick={props.onDemo}
                  >
                    Try the two-board example
                  </button>
                </div>
              </div>
            )}
          </main>
          {board && (
            <aside>
              <nav aria-label="System inspector">
                {(['Board', 'Wire', 'Checks'] as const).map((tab) => (
                  <button
                    type="button"
                    key={tab}
                    aria-pressed={current === tab}
                    disabled={tab === 'Wire' && !cable}
                    onClick={() => setPanel(tab)}
                  >
                    {tab}
                    {tab === 'Checks' && issues.length ? ` (${issues.length})` : ''}
                  </button>
                ))}
              </nav>
              <div className="sys-details" key={current}>
                {current === 'Board' && (
                  <>
                    <select
                      aria-label="Inspect board"
                      value={board.id}
                      onChange={(e) => select(e.target.value)}
                    >
                      {boards.map((b, i) => (
                        <option key={b.id} value={b.id}>
                          {i + 1} · {b.name} / Rev {b.revision}
                        </option>
                      ))}
                    </select>
                    <BoardEditor
                      key={initialPin ? endpointKey(initialPin) : board.id}
                      initialPin={initialPin}
                      {...props}
                      board={board}
                      source={source}
                      onSelect={select}
                    />
                  </>
                )}
                {current === 'Wire' && cable && (
                  <CableEditor key={cable.id} {...props} cable={cable} />
                )}
                {current === 'Checks' && (
                  <>
                    <h2>{status}</h2>
                    {!issues.length && analysis.status === 'solved' && (
                      <p>No system wiring issues found.</p>
                    )}
                    {issues.map((d) => (
                      <button
                        type="button"
                        key={JSON.stringify(d)}
                        className="sys-diagnostic"
                        data-testid="system-diagnostic"
                        data-severity={d.severity}
                        disabled={!d.boardId && !d.endpoint && !d.cableId}
                        onClick={() => locate(d)}
                      >
                        <strong>{d.severity}</strong>
                        {d.message}
                      </button>
                    ))}
                    <h3>Supply power</h3>
                    {boards.map((b) => (
                      <div className="sys-supply" key={b.id}>
                        {b.name}
                        <code>{reading(analysis.supplyWatts.get(b.id), 'W')}</code>
                      </div>
                    ))}
                    <h3>Assembly export</h3>
                    {exportProblems.length ? (
                      [...new Set(exportProblems)].map((problem) => <p key={problem}>{problem}</p>)
                    ) : (
                      <p>Ready to export.</p>
                    )}
                  </>
                )}
              </div>
            </aside>
          )}
        </div>
      )}
    </div>
  )
}
