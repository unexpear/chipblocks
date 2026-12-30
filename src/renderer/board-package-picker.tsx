import { type CSSProperties, useMemo, useSyncExternalStore } from 'react'
import { terminalHandlesFor } from './footprint-assignment.ts'
import { type BoardPart, boardFootprintOptions, boardPackage } from './pcb-board.ts'
import { THEME } from './theme.ts'
import {
  getUserFootprintsSnapshot,
  isUserFootprint,
  subscribeUserFootprints,
} from './user-footprints.ts'
import { resolveUserPart } from './user-parts.ts'

const control: CSSProperties = {
  background: THEME.surfaceInput,
  color: THEME.textPrimary,
  border: `1px solid ${THEME.borderStrong}`,
  borderRadius: 3,
  fontSize: 11,
  padding: '3px 5px',
  cursor: 'pointer',
}

export function BoardPackagePicker({
  part,
  onAssign,
  onNew,
}: {
  part: BoardPart
  onAssign: (id: string | undefined) => void
  onNew?: (() => void) | undefined
}) {
  const library = useSyncExternalStore(
    subscribeUserFootprints,
    getUserFootprintsSnapshot,
    getUserFootprintsSnapshot,
  )
  const options = useMemo(() => {
    void library
    return boardFootprintOptions(part)
  }, [part, library])
  const pins =
    part.chipPins ??
    resolveUserPart(part.definition)?.pins ??
    terminalHandlesFor(part.definition)?.map((id) => ({ id, name: id })) ??
    []
  if (!pins.length)
    return (
      <div style={{ color: THEME.textMuted, fontSize: 11 }}>
        Expose a pin to assign a board package.
      </div>
    )
  const assigned = boardPackage(part)
  const fp = assigned?.footprint
  const selected = part.footprintId ?? ''
  const stale = !!selected && !options.some((option) => option.id === selected)
  const byOrder = assigned?.via && [...assigned.via.values()].includes('declaration-order')
  return (
    <section
      aria-label="Package assignment"
      style={{
        width: 188,
        maxWidth: '100%',
        marginBottom: 10,
        fontSize: 11,
        color: THEME.textSoft,
        overflowWrap: 'anywhere',
      }}
    >
      <label style={{ display: 'grid', gap: 4, fontWeight: 700, color: THEME.textBright }}>
        Board package
        <select
          className="nodrag"
          aria-label="Board package"
          style={{ ...control, width: '100%', minWidth: 0 }}
          value={selected}
          onChange={(event) => onAssign(event.target.value || undefined)}
        >
          <option value="">Auto</option>
          {stale && (
            <option value={selected} disabled>
              {selected} (unavailable)
            </option>
          )}
          {options.map((option) => (
            <option key={option.id} value={option.id}>
              {option.name} · {option.id}
            </option>
          ))}
        </select>
      </label>
      <div style={{ display: 'flex', gap: 4, margin: '4px 0' }}>
        {onNew && (
          <button className="nodrag" type="button" style={control} onClick={onNew}>
            New footprint
          </button>
        )}
        {selected && (
          <button
            className="nodrag"
            type="button"
            style={control}
            onClick={() => onAssign(undefined)}
          >
            Reset
          </button>
        )}
      </div>
      {stale && (
        <div role="alert" style={{ color: THEME.statusWarn }}>
          Package {selected} is missing or incompatible. Select another package or reset.
        </div>
      )}
      {!fp ? (
        <div style={{ color: THEME.statusWarn }}>
          No compatible package placed. Check the pin names and pad assignments.
        </div>
      ) : fp.provisional ? (
        <div style={{ color: THEME.statusWarn }}>
          Provisional · {fp.pads.length} pads. Choose a real package before export.
        </div>
      ) : (
        <div>
          {isUserFootprint(fp.id) ? 'Authored' : 'Library'} · {fp.id}
        </div>
      )}
      {byOrder && !fp?.provisional && (
        <div style={{ color: THEME.statusWarn }}>
          Some pads follow pin order. Check the package drawing.
        </div>
      )}
      {assigned && (
        <div className="nowheel" style={{ marginTop: 4, maxHeight: 126, overflowY: 'auto' }}>
          {pins.map((pin) => {
            const pad = assigned.padMap.get(pin.id)
            return (
              <div
                key={pin.id}
                style={{ display: 'flex', justifyContent: 'space-between', gap: 6 }}
              >
                <span>
                  {pin.name}
                  {pin.name !== pin.id ? ` (${pin.id})` : ''}
                </span>
                <span style={{ color: pad ? THEME.textPrimary : THEME.statusWarn }}>
                  {pad ? `Pad ${pad}` : 'Unmapped'}
                </span>
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}
