import { useMemo, useState } from 'react'
import type { BoardReadings } from './board-readings.ts'
import type { Board, Ratsnest } from './pcb-board.ts'
import type { BoardRouting } from './pcb-route.ts'
import { THEME } from './theme.ts'
import { formatEng } from './units.ts'

type Props = {
  board: Board
  ratsnest: Ratsnest
  routing: BoardRouting
  readings: BoardReadings
  problems: readonly string[]
  manual: Pick<BoardRouting, 'traces' | 'vias'>
  onInspect: (partId: string) => void
  onRemoveTrace: (index: number) => void
  onRemoveVia: (index: number) => void
}

export function BoardConnections({
  board,
  ratsnest,
  routing,
  readings,
  problems,
  manual,
  onInspect,
  onRemoveTrace,
  onRemoveVia,
}: Props) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [limit, setLimit] = useState(50)
  const connections = useMemo(() => {
    const bad = new Set(routing.unrouted.map((wire) => wire.net))
    const routed = new Set(ratsnest.airwires.map((wire) => wire.net))
    const names = new Map(board.placements.map((p) => [p.partId, p.designator ?? p.partId]))
    return ratsnest.padBoxes.flatMap((box) => {
      if (!box.pin) return []
      const { partId, terminal } = box.pin
      const id = box.pad.slice(partId.length + 1)
      const part = names.get(partId) ?? partId
      const state = bad.has(box.net) ? 'Open' : routed.has(box.net) ? 'Routed' : 'Single pad'
      const volts = readings.padVolts.get(box.pad)
      const amps = readings.padCurrents.get(box.pad)
      return [
        {
          key: box.pad,
          net: box.net,
          partId,
          part,
          id,
          terminal,
          state,
          voltage: volts === undefined ? '—' : formatEng(volts, 'V'),
          current: amps === undefined ? '—' : formatEng(amps, 'A'),
        },
      ]
    })
  }, [board, ratsnest, routing, readings])
  const needle = search.trim().toLowerCase()
  const rows = needle
    ? connections.filter((r) =>
        [r.partId, r.part, r.terminal, r.net, r.state, r.key].some((v) =>
          v.toLowerCase().includes(needle),
        ),
      )
    : connections
  const showCopper = manual.traces.length + manual.vias.length > 0
  if (!connections.length && !showCopper && !board.placements.length) return null
  return (
    <div style={{ color: THEME.textSoft, fontSize: 11, overflowWrap: 'anywhere' }}>
      {problems.length > 0 && (
        <div
          role="status"
          data-testid="pcb-blocker"
          style={{ color: THEME.statusWarn, marginBottom: 5 }}
        >
          Export blocked · {problems[0]}
          {problems.length > 1 ? ` (+${problems.length - 1} more)` : ''}
        </div>
      )}
      <details onToggle={(e) => setOpen(e.currentTarget.open)} data-testid="pcb-connections">
        <summary style={{ cursor: 'pointer', color: THEME.textBright }}>
          Connections and checks · {connections.length} mapped{' '}
          {connections.length === 1 ? 'pin' : 'pins'}
        </summary>
        {open && (
          <div style={{ maxHeight: 240, overflow: 'auto', padding: '6px 2px' }}>
            {problems.length > 0 && (
              <ul style={{ paddingLeft: 16, margin: '0 0 8px' }}>
                {problems.map((problem) => (
                  <li key={problem}>{problem}</li>
                ))}
              </ul>
            )}
            {showCopper && (
              <div style={{ marginBottom: 8 }}>
                <strong>Hand-drawn copper</strong>
                {manual.traces.map((trace, index) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: saved copper has no ID and identical duplicate traces must be removable separately.
                  <div key={`trace-${index}-${trace.net}`}>
                    Trace {index + 1} · {trace.layer} · {trace.net}{' '}
                    <button
                      type="button"
                      onClick={() => onRemoveTrace(index)}
                      aria-label={`Remove trace ${index + 1}`}
                    >
                      Remove
                    </button>
                  </div>
                ))}
                {manual.vias.map((via, index) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: duplicate drills have the same coordinates and no individual ID.
                  <div key={`via-${index}-${via.net}`}>
                    Via {index + 1} · {via.net}{' '}
                    <button
                      type="button"
                      onClick={() => onRemoveVia(index)}
                      aria-label={`Remove via ${index + 1}`}
                    >
                      Remove
                    </button>
                  </div>
                ))}
              </div>
            )}
            {connections.length > 0 && (
              <>
                <input
                  type="search"
                  aria-label="Filter board connections"
                  placeholder="Part, pin, net or status"
                  value={search}
                  onChange={(e) => {
                    setSearch(e.target.value)
                    setLimit(50)
                  }}
                  style={{ width: '100%', boxSizing: 'border-box', padding: 4, marginBottom: 6 }}
                />
                <div style={{ color: THEME.textFaint, marginBottom: 4 }}>
                  Select a pin to inspect its part. A dash means no reading.
                </div>
                <table
                  aria-label="Pin to pad connections"
                  style={{
                    width: '100%',
                    textAlign: 'left',
                    borderSpacing: '4px',
                    fontVariantNumeric: 'tabular-nums',
                  }}
                >
                  <thead>
                    <tr>
                      <th>Part · pin</th>
                      <th>Pad</th>
                      <th>Net</th>
                      <th>Copper</th>
                      <th>Voltage</th>
                      <th>Current</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.slice(0, limit).map((r) => (
                      <tr key={r.key}>
                        <td>
                          <button
                            type="button"
                            onClick={() => onInspect(r.partId)}
                            title={r.partId}
                            style={{
                              color: THEME.accentBlue,
                              font: 'inherit',
                              padding: 0,
                              background: 'none',
                              border: 0,
                              cursor: 'pointer',
                              textAlign: 'left',
                            }}
                          >
                            {r.part} · {r.terminal}
                          </button>
                        </td>
                        <td>{r.id}</td>
                        <td>{r.net}</td>
                        <td
                          style={{
                            color: r.state === 'Open' ? THEME.statusDanger : THEME.textSoft,
                          }}
                        >
                          {r.state}
                        </td>
                        <td>{r.voltage}</td>
                        <td>{r.current}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {!rows.length && <span>No matching pins.</span>}
                {rows.length > limit && (
                  <button type="button" onClick={() => setLimit((n) => n + 50)}>
                    Show more pins
                  </button>
                )}
              </>
            )}
          </div>
        )}
      </details>
    </div>
  )
}
