import { useCallback, useContext, useState } from 'react'
import { parseProvisionalFootprintId } from './footprint.ts'
import { availablePins } from './system-boards.ts'
import { pairedReturn } from './system-cables.ts'
import { SystemFieldContext } from './system-fields.ts'
import {
  type Endpoint,
  endpointKey,
  type PinTarget,
  resolveEndpoint,
  type SystemBoard,
  type SystemCable,
  type SystemConnector,
  type SystemPin,
} from './system-model.ts'
import { endpointTitle, reading, reversePlug } from './system-ui.ts'
import type { SystemWorkspaceProps } from './system-workspace.tsx'
import { WIRE_GAUGES } from './wire-length.ts'

// Text and numeric edits form a single undo step on commit. Keep the incomplete
// draft local so a keystroke can never put e.g. a NaN length into the document.
export function Field({
  label,
  value,
  commit,
  min,
  max,
  step = 'any',
  optional = false,
  testId,
}: {
  label: string
  value: string | number | undefined
  commit: (v: string) => void
  min?: number
  max?: number
  step?: number | 'any'
  optional?: boolean
  testId?: string
}) {
  const track = useContext(SystemFieldContext)
  const register = useCallback(
    (input: HTMLInputElement | null) => {
      if (input && track) return () => track(input, false)
    },
    [track],
  )
  const numeric = min !== undefined
  const initial = value === undefined ? '' : String(value)
  return (
    <label>
      {label}
      <input
        key={initial}
        ref={register}
        onInput={(e) => {
          const input = e.currentTarget
          input.setCustomValidity(
            !numeric && !optional && !input.value.trim()
              ? 'Enter a name or press Escape to cancel.'
              : '',
          )
          track?.(input, !input.validity.valid || input.value.trim() !== initial)
        }}
        type={numeric ? 'number' : 'text'}
        data-testid={testId}
        defaultValue={initial}
        min={min}
        max={max}
        maxLength={128}
        required={!optional}
        step={step}
        placeholder={optional ? 'Unset' : undefined}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.currentTarget.setCustomValidity('')
            e.currentTarget.value = initial
            e.currentTarget.blur()
          }
          if (e.key === 'Enter') e.currentTarget.blur()
        }}
        onBlur={(e) => {
          const input = e.currentTarget
          const v = input.value.trim()
          if (
            !input.validity.valid ||
            (!v && !optional) ||
            (numeric && v && !Number.isFinite(Number(v)))
          ) {
            track?.(input, true)
            return
          }
          track?.(input, false)
          // The new key installs the accepted value. A rejected edit must
          // leave the original value visible even when validation spans fields.
          input.value = initial
          if (v !== initial) commit(v)
        }}
      />
    </label>
  )
}

type EditorProps = Pick<SystemWorkspaceProps, 'design' | 'analysis' | 'onChange'>

function withOptional<T extends object, K extends keyof T>(
  item: T,
  key: K,
  value: T[K] | undefined,
) {
  const next = { ...item }
  if (value === undefined) delete next[key]
  else next[key] = value
  return next
}

export function CableEditor({
  design,
  analysis,
  onChange,
  cable,
}: EditorProps & { cable: SystemCable }) {
  const replace = (next: SystemCable) =>
    onChange({
      ...design,
      cables: design.cables.map((c) => (c.id === cable.id ? next : c)),
    })
  const update = (patch: Partial<SystemCable>) => replace({ ...cable, ...patch })
  const flipped = reversePlug(design, cable)
  const values = analysis.cables.get(cable.id)
  const returns = design.cables.filter((c) => pairedReturn(design, cable, c))
  const electrical = (
    key: 'contactOhm' | 'maxCurrentA' | 'thermalCPerW' | 'inductanceH' | 'capacitanceF',
    label: string,
  ) => (
    <Field
      label={label}
      value={cable[key]}
      optional
      min={key === 'contactOhm' ? 0 : Number.MIN_VALUE}
      commit={(v) => replace(withOptional(cable, key, v ? Number(v) : undefined))}
    />
  )
  const ends = design.boards.flatMap((b) =>
    b.connectors.flatMap((c) =>
      c.pins.map((p) => ({ boardId: b.id, connectorId: c.id, pinId: p.id })),
    ),
  )
  const occupied = new Set(
    design.cables
      .filter((c) => c !== cable)
      .flatMap((c) => [endpointKey(c.from), endpointKey(c.to)]),
  )
  const group = design.cables.filter((c) => c.kind === cable.kind && c.name === cable.name)
  return (
    <>
      <div className="sys-pair">
        <Field
          label={cable.kind === 'wire' ? 'Wire name' : 'Bundle name'}
          value={cable.name}
          commit={(name) => update({ name })}
        />
        <label>
          Type
          <select
            value={cable.kind}
            onChange={(e) => update({ kind: e.target.value as SystemCable['kind'] })}
          >
            <option value="wire">Wire</option>
            <option value="ribbon">Ribbon</option>
            <option value="harness">Harness</option>
          </select>
        </label>
      </div>
      {cable.kind !== 'wire' && (
        <p>{group.length} in this bundle. Give conductors the same name and type to group them.</p>
      )}
      {(['from', 'to'] as const).map((side) => (
        <label key={side}>
          {side === 'from' ? 'From' : 'To'}
          <select
            value={endpointKey(cable[side])}
            onChange={(e) => {
              const target = ends.find((end) => endpointKey(end) === e.target.value)
              if (target) update({ [side]: target })
            }}
          >
            {!resolveEndpoint(design, cable[side]) && (
              <option value={endpointKey(cable[side])}>Missing pin</option>
            )}
            {ends.map((end) => {
              const terminal = resolveEndpoint(design, end)?.connector.kind === 'terminal'
              const other = cable[side === 'from' ? 'to' : 'from']
              return (
                <option
                  key={endpointKey(end)}
                  value={endpointKey(end)}
                  disabled={
                    end.boardId === other.boardId || (!terminal && occupied.has(endpointKey(end)))
                  }
                >
                  {endpointTitle(design, end)}
                </option>
              )
            })}
          </select>
        </label>
      ))}
      <div className="sys-pair">
        <Field
          label="Length (m)"
          value={cable.lengthM}
          commit={(v) => update({ lengthM: Number(v) })}
          min={0.001}
          max={10000}
          testId="system-length"
        />
        <label>
          Gauge (AWG)
          <select
            data-testid="system-gauge"
            value={cable.gaugeAwg}
            onChange={(e) => update({ gaugeAwg: Number(e.target.value) })}
          >
            {WIRE_GAUGES.map(({ awg }) => (
              <option key={awg}>{awg}</option>
            ))}
          </select>
        </label>
      </div>
      <div className="sys-metrics">
        <span>
          Resistance<code>{reading(values?.resistanceOhm, 'Ω')}</code>
        </span>
        <span>
          Current<code>{reading(values?.currentA, 'A')}</code>
        </span>
        <span>
          Drop<code>{reading(values?.dropV, 'V')}</code>
        </span>
        <span>
          Loss<code>{reading(values?.lossW, 'W')}</code>
        </span>
        <span>
          Rise<code>{reading(values?.riseC, '°C')}</code>
        </span>
        <span>
          Rating<code>{reading(cable.maxCurrentA, 'A')}</code>
        </span>
      </div>
      <details className="sys-extra">
        <summary>Contacts, heat and timing</summary>
        <p>
          Use values for the whole lead, including both contacts. Blank fields omit the effect or
          check.
        </p>
        <div className="sys-pair">
          {electrical('contactOhm', 'Contacts (Ω)')}
          {electrical('maxCurrentA', 'Current limit (A)')}
        </div>
        {electrical('thermalCPerW', 'Thermal resistance (°C/W)')}
        <p>
          Rise estimates steady heating at the DC current. Copper resistance stays at its 20 °C
          value.
        </p>
        <div className="sys-pair">
          {electrical('inductanceH', 'Series L (H)')}
          {electrical('capacitanceF', 'Shunt C (F)')}
        </div>
        <label>
          Return for C
          <select
            value={cable.capacitanceReturnId ?? ''}
            data-issue={
              !!cable.capacitanceF && !returns.some((c) => c.id === cable.capacitanceReturnId)
            }
            onChange={(e) =>
              replace(withOptional(cable, 'capacitanceReturnId', e.target.value || undefined))
            }
          >
            <option value="">Choose a return</option>
            {cable.capacitanceReturnId &&
              !returns.some((c) => c.id === cable.capacitanceReturnId) && (
                <option value={cable.capacitanceReturnId}>Missing return</option>
              )}
            {returns.map((c) => (
              <option key={c.id} value={c.id}>
                W{design.cables.indexOf(c) + 1} · {c.name}
              </option>
            ))}
          </select>
        </label>
        <p>
          Time simulation adds series inductance and capacitance to the selected return at the To
          end. Use scientific notation such as 1e-6 H for 1 µH.
        </p>
      </details>
      {flipped ? (
        <p>
          Reverse the pin order at {endpointTitle(design, cable.to).split(' · ')[0]}. This changes
          the circuit.
        </p>
      ) : (
        <p>Connect two wires or a bundle across the same pair of connectors to reverse a plug.</p>
      )}
      <div className="sys-actions">
        <button
          type="button"
          data-testid="system-reverse"
          disabled={!flipped}
          onClick={() => {
            if (flipped) onChange(flipped)
          }}
        >
          Reverse cable
        </button>
        <button
          type="button"
          className="sys-remove"
          onClick={() =>
            onChange({ ...design, cables: design.cables.filter((c) => c.id !== cable.id) })
          }
        >
          Remove wire
        </button>
      </div>
    </>
  )
}

const targetKey = (pin: PinTarget) =>
  JSON.stringify([pin.partId, pin.terminal, pin.footprintId, pin.pad])
function targetTitle(pin: PinTarget) {
  const provisional = parseProvisionalFootprintId(pin.footprintId) !== undefined
  return `${provisional ? 'Provisional · ' : ''}${pin.partId} / ${pin.terminal} · pad ${pin.pad}`
}
function PinEditor({
  pin,
  targets,
  update,
  remove,
}: {
  pin: SystemPin
  targets: PinTarget[]
  update: (pin: SystemPin) => void
  remove: () => void
}) {
  const stale = !targets.some((t) => targetKey(t) === targetKey(pin))
  return (
    <div className="sys-pin-editor">
      <label>
        Board pad
        <select
          value={targetKey(pin)}
          data-issue={stale}
          onChange={(e) => {
            const t = targets.find((t) => targetKey(t) === e.target.value)
            if (t) update({ ...pin, ...t })
          }}
        >
          {stale && <option value={targetKey(pin)}>Missing · {targetTitle(pin)}</option>}
          {targets.map((t) => (
            <option value={targetKey(t)} key={targetKey(t)}>
              {targetTitle(t)}
            </option>
          ))}
        </select>
      </label>
      {parseProvisionalFootprintId(pin.footprintId) !== undefined && (
        <p>Provisional pad for simulation. Assign a matching board package before export.</p>
      )}
      <div className="sys-pair">
        <Field label="Label" value={pin.label} commit={(label) => update({ ...pin, label })} />
        <label>
          Role
          <select
            value={pin.role}
            onChange={(e) => update({ ...pin, role: e.target.value as SystemPin['role'] })}
          >
            {['supply', 'load', 'return', 'input', 'output', 'passive'].map((role) => (
              <option key={role}>{role}</option>
            ))}
          </select>
        </label>
      </div>
      <div className="sys-pair">
        <Field
          label="Voltage (V)"
          value={pin.voltageV}
          min={0}
          optional
          commit={(v) => {
            const next = { ...pin }
            if (v) next.voltageV = Number(v)
            else delete next.voltageV
            update(next)
          }}
        />
        <Field
          label="Max current (A)"
          value={pin.maxCurrentA}
          min={Number.MIN_VALUE}
          optional
          commit={(v) => {
            const next = { ...pin }
            if (v) next.maxCurrentA = Number(v)
            else delete next.maxCurrentA
            update(next)
          }}
        />
      </div>
      <Field
        label="Rail or return domain"
        value={pin.domain}
        optional
        commit={(v) => update(withOptional(pin, 'domain', v || undefined))}
      />
      <p>
        Give pins on the same rail the same domain. A wire joining different names fails checks.
      </p>
      <div className="sys-actions">
        <label>
          <input
            type="checkbox"
            checked={pin.required}
            onChange={(e) => update({ ...pin, required: e.target.checked })}
          />
          Required
        </label>
        <button type="button" className="sys-remove" onClick={remove}>
          Remove pin
        </button>
      </div>
    </div>
  )
}

export function BoardEditor({
  design,
  analysis,
  onChange,
  board,
  onOpen,
  onRefresh,
  onSelect,
  source,
  initialPin,
}: EditorProps &
  Pick<SystemWorkspaceProps, 'onOpen' | 'onRefresh'> & {
    board: SystemBoard
    initialPin: Endpoint | undefined
    onSelect: (id: string) => void
    source: { tabId: string; name: string } | undefined
  }) {
  const [active, setActive] = useState(initialPin?.connectorId ?? '')
  const [activePin, setActivePin] = useState(initialPin?.pinId ?? '')
  const [target, setTarget] = useState('')
  const connector = board.connectors.find((c) => c.id === active) ?? board.connectors[0]
  const reference = design.boards.find((b) => b.id === analysis.domains?.get(board.id))
  const pin = connector?.pins.find((p) => p.id === activePin) ?? connector?.pins[0]
  const targets = availablePins(board)
  const padKey = (pin: PinTarget) => JSON.stringify([pin.partId, pin.pad])
  const used = new Set(board.connectors.flatMap((c) => c.pins.map(padKey)))
  const free = targets.filter((t) => !used.has(padKey(t)))
  const selected = free.find((t) => targetKey(t) === target) ?? free[0]
  const change = (patch: Partial<SystemBoard>, remove?: (end: Endpoint) => boolean) =>
    onChange({
      ...design,
      boards: design.boards.map((b) => (b.id === board.id ? { ...b, ...patch } : b)),
      cables: remove
        ? design.cables.filter((c) => !remove(c.from) && !remove(c.to))
        : design.cables,
    })
  const replace = (next: SystemConnector, remove?: (end: Endpoint) => boolean) =>
    change(
      {
        connectors: board.connectors.map((c) => (c.id === next.id ? next : c)),
      },
      remove,
    )
  const update = (patch: Partial<SystemConnector>, remove?: (end: Endpoint) => boolean) => {
    if (connector) replace({ ...connector, ...patch }, remove)
  }
  const duplicate = () => {
    const copy = {
      ...board,
      id: crypto.randomUUID(),
      name: `${board.name.slice(0, 123)} copy`,
      x: Math.max(...design.boards.map((b) => b.x)) + 360,
    }
    onChange({ ...design, boards: [...design.boards, copy] })
    onSelect(copy.id)
  }
  const addConnector = () => {
    const id = crypto.randomUUID()
    let number = 1
    while (board.connectors.some((c) => c.name === `J${number}`)) number++
    change({
      connectors: [...board.connectors, { id, name: `J${number}`, kind: 'header', pins: [] }],
    })
    setActive(id)
  }
  return (
    <>
      <Field label="Board name" value={board.name} commit={(name) => change({ name })} />
      {reference && <p>Voltages relative to {reference.name} ground.</p>}
      <div className="sys-actions">
        <button
          type="button"
          data-testid="system-open-board"
          onClick={() => onOpen(board.id, 'board')}
        >
          Open board
        </button>
        <button
          type="button"
          data-testid="system-open-schematic"
          onClick={() => onOpen(board.id, 'schematic')}
        >
          Schematic
        </button>
      </div>
      <div className="sys-actions">
        <button type="button" disabled={design.boards.length >= 32} onClick={duplicate}>
          Duplicate
        </button>
        <button
          className="sys-remove"
          type="button"
          title="Remove this board and its wires"
          onClick={() =>
            onChange({
              ...design,
              boards: design.boards.filter((b) => b.id !== board.id),
              cables: design.cables.filter(
                (c) => c.from.boardId !== board.id && c.to.boardId !== board.id,
              ),
            })
          }
        >
          Remove board
        </button>
      </div>
      {source && (
        <button
          type="button"
          className="sys-refresh"
          data-testid="system-refresh"
          title={`Replace board snapshot with ${source.name} from open tabs`}
          onClick={() => onRefresh(board.id, source.tabId)}
        >
          Refresh from {source.name}
        </button>
      )}
      <h3>Connectors</h3>
      <div className="sys-actions">
        {board.connectors.map((c) => (
          <button
            type="button"
            key={c.id}
            aria-pressed={c === connector}
            onClick={() => setActive(c.id)}
          >
            {c.name}
          </button>
        ))}
        <button type="button" disabled={board.connectors.length >= 64} onClick={addConnector}>
          + Connector
        </button>
      </div>
      {connector && (
        <>
          <div className="sys-pair">
            <Field
              label="Connector name"
              value={connector.name}
              commit={(name) => update({ name })}
            />
            <label>
              Kind
              <select
                value={connector.kind}
                onChange={(e) => update({ kind: e.target.value as SystemConnector['kind'] })}
              >
                {['header', 'socket', 'plug', 'terminal'].map((k) => (
                  <option key={k}>{k}</option>
                ))}
              </select>
            </label>
          </div>
          <details className="sys-extra">
            <summary>Connector compatibility</summary>
            <div className="sys-pair">
              <Field
                label="Family"
                optional
                value={connector.family}
                commit={(v) => replace(withOptional(connector, 'family', v || undefined))}
              />
              <Field
                label="Pitch (mm)"
                optional
                min={Number.MIN_VALUE}
                value={connector.pitchMm}
                commit={(v) =>
                  replace(withOptional(connector, 'pitchMm', v ? Number(v) : undefined))
                }
              />
            </div>
            <p>
              Checks compare declared values at both ends. Bare leads at terminals bypass matching.
            </p>
          </details>
          <div className="sys-actions">
            {connector.pins.map((p) => (
              <button
                type="button"
                aria-pressed={p === pin}
                key={p.id}
                onClick={() => setActivePin(p.id)}
              >
                {p.label}
              </button>
            ))}
          </div>
          {pin && (
            <PinEditor
              key={pin.id}
              pin={pin}
              targets={targets.filter((t) => !used.has(padKey(t)) || padKey(t) === padKey(pin))}
              update={(next) => update({ pins: connector.pins.map((p) => (p === pin ? next : p)) })}
              remove={() =>
                update(
                  { pins: connector.pins.filter((p) => p !== pin) },
                  (end) =>
                    end.boardId === board.id &&
                    end.connectorId === connector.id &&
                    end.pinId === pin.id,
                )
              }
            />
          )}
          {selected && connector.pins.length < 128 ? (
            <div className="sys-actions">
              <select
                aria-label="Unexposed pad"
                value={targetKey(selected)}
                onChange={(e) => setTarget(e.target.value)}
              >
                {free.map((t) => (
                  <option key={targetKey(t)} value={targetKey(t)}>
                    {targetTitle(t)}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() => {
                  const id = crypto.randomUUID()
                  update({
                    pins: [
                      ...connector.pins,
                      {
                        ...selected,
                        id,
                        label: `${selected.partId}.${selected.terminal}`.slice(0, 128),
                        role: 'passive',
                        required: false,
                      },
                    ],
                  })
                  setActivePin(id)
                }}
              >
                + Pin
              </button>
            </div>
          ) : (
            <p>
              {connector.pins.length >= 128
                ? 'This connector has 128 pins. Add another connector to expose more pads.'
                : targets.length
                  ? 'Every available pad is exposed.'
                  : 'Place parts on the board, then refresh its snapshot to expose pads.'}
            </p>
          )}
          <button
            className="sys-remove"
            type="button"
            onClick={() =>
              change(
                { connectors: board.connectors.filter((c) => c !== connector) },
                (end) => end.boardId === board.id && end.connectorId === connector.id,
              )
            }
          >
            Remove connector
          </button>
        </>
      )}
    </>
  )
}
