import { useState } from 'react'
import { type Channels, units } from './system-measurements.ts'
import type { SystemDesign } from './system-model.ts'
import {
  type Channel,
  cableEvent,
  eventKinds,
  eventUnit,
  MAX_SYSTEM_STEPS,
  type SystemCheck,
  type SystemScenario,
  stepsUsed,
  validScenarios,
} from './system-scenario-data.ts'
import { eventTitle, type exercise } from './system-scenarios.ts'
import type { SystemEvent } from './system-simulation.ts'
import { supportsPartEvent } from './system-simulation-controls.ts'
import { Field } from './system-ui-editors.tsx'

type Edit = { scenario: SystemScenario; save: (scenario: SystemScenario) => void }
type Kind = SystemEvent['kind']

function targets(design: SystemDesign, kind: Kind) {
  if (cableEvent(kind)) return design.cables.map((c) => ({ label: c.name, ref: { cableId: c.id } }))
  return design.boards.flatMap((board) => {
    const headers = new Set(
      board.connectors.flatMap((c) => c.pins.filter((p) => p.role === 'load').map((p) => p.partId)),
    )
    return board.circuit.nodes.flatMap((node) => {
      const d = node.definition
      if (d === 'ground' || (d === 'power_source' && headers.has(node.id) && kind !== 'short'))
        return []
      const matches = supportsPartEvent(kind, d)
      return matches
        ? [
            {
              label: `${board.name} / ${node.id} · ${d}`,
              ref: { boardId: board.id, partId: node.id },
            },
          ]
        : []
    })
  })
}

export function EventEditor({ design, scenario, save }: Edit & { design: SystemDesign }) {
  const [kind, setKind] = useState<Kind>('open')
  const choices = targets(design, kind)
  const unit = eventUnit(kind)
  const { steps, durationMs, events, sweep } = scenario
  const others = design.scenarios?.filter((s) => s.id !== scenario.id) ?? []
  const budget = MAX_SYSTEM_STEPS - stepsUsed(others)
  const minDuration = Math.max(
    0.000001,
    ...events.map((e) => e.untilMs ?? e.atMs),
    ...scenario.checks.map((c) => c.endMs),
  )
  const maxSteps = Math.min(2000, Math.floor(budget / (1 + (sweep?.values.length ?? 0))))
  const [error, setError] = useState('')
  function remove(index: number) {
    const { sweep, ...rest } = scenario
    save({
      ...rest,
      events: events.filter((_, i) => i !== index),
      ...(sweep && sweep.event !== index
        ? { sweep: { ...sweep, event: sweep.event > index ? sweep.event - 1 : sweep.event } }
        : {}),
    })
  }
  return (
    <>
      <Field
        label="Scenario"
        value={scenario.name}
        commit={(name) => save({ ...scenario, name })}
      />
      <div className="sys-pair">
        <Field
          label="Duration (ms)"
          min={minDuration}
          max={60000}
          value={durationMs}
          commit={(v) => save({ ...scenario, durationMs: Number(v) })}
        />
        <Field
          label="Steps"
          min={2}
          max={maxSteps}
          step={1}
          value={steps}
          commit={(v) => save({ ...scenario, steps: Number(v) })}
        />
      </div>
      <p>
        Each step is {Number((durationMs / steps).toPrecision(5))} ms. Set AC waveforms in the
        source circuit and refresh the board.
      </p>
      <h3>Events · {events.length}</h3>
      {events.map((event, i) => (
        <div className="lab-entry" key={JSON.stringify([event, i])}>
          <span>
            {eventTitle(design, event)}
            {sweep?.event === i && <small> Sweep · {sweep.values.join(', ')}</small>}
          </span>
          <button type="button" aria-label={`Remove event ${i + 1}`} onClick={() => remove(i)}>
            Remove
          </button>
        </div>
      ))}
      <form
        className="lab-form"
        onSubmit={(e) => {
          e.preventDefault()
          const form = new FormData(e.currentTarget)
          const ref = choices[Number(form.get('target'))]?.ref
          if (!ref) return
          const atMs = Number(form.get('start'))
          const until = form.get('until')
          if (until && Number(until) <= atMs) {
            setError('End the event after it starts.')
            return
          }
          const event: SystemEvent = {
            kind,
            ...ref,
            atMs,
            ...(until ? { untilMs: Number(until) } : {}),
            ...(unit ? { value: Number(form.get('value')) } : {}),
          }
          const more = String(form.get('sweep') ?? '').trim()
          const values = more.split(',').map((v) => (v.trim() ? Number(v) : NaN))
          if (more && (!values.every(Number.isFinite) || values.length > 8)) {
            setError('Enter up to eight comma-separated values.')
            return
          }
          const next = {
            ...scenario,
            events: [...events, event],
            ...(more ? { sweep: { event: events.length, values } } : {}),
          }
          if (!validScenarios([...others, next])) {
            setError(
              'Check the event and sweep values. The complete suite can use up to 8,000 steps including sweeps.',
            )
            return
          }
          setError('')
          save(next)
        }}
      >
        <label>
          Change or fault
          <select
            data-testid="system-event-kind"
            value={kind}
            onChange={(e) => setKind(e.target.value as Kind)}
          >
            {Object.entries(eventKinds).map(([k, name]) => (
              <option key={k} value={k}>
                {name}
              </option>
            ))}
          </select>
        </label>
        {choices.length ? (
          <>
            <label>
              Apply to
              <select name="target" key={kind} data-testid="system-target">
                {choices.map((c, i) => (
                  <option key={JSON.stringify(c.ref)} value={i}>
                    {c.label}
                  </option>
                ))}
              </select>
            </label>
            <div className="sys-pair">
              <label>
                Start (ms)
                <input
                  type="number"
                  required
                  name="start"
                  step="any"
                  min="0"
                  max={durationMs}
                  defaultValue="0"
                />
              </label>
              <label>
                Until (ms)
                <input
                  type="number"
                  name="until"
                  step="any"
                  min="0"
                  max={durationMs}
                  placeholder="Through end"
                />
              </label>
            </div>
            {kind === 'switch' ? (
              <label>
                Position
                <select name="value">
                  <option value="0">Open / throw A</option>
                  <option value="1">Closed / throw B</option>
                </select>
              </label>
            ) : (
              unit && (
                <label>
                  {kind === 'contact' ? 'Added resistance' : 'Value'} ({unit})
                  <input
                    key={kind}
                    name="value"
                    type="number"
                    step="any"
                    min={unit === 'Ω' ? 1e-12 : kind === 'torque' ? 0 : -1e9}
                    max={1e9}
                    required
                  />
                </label>
              )
            )}
            {unit && !sweep && (
              <label>
                Additional sweep values ({unit})
                <input
                  name="sweep"
                  key={kind}
                  placeholder="Optional, separated by commas"
                  maxLength={150}
                />
              </label>
            )}
            {error && <p role="alert">{error}</p>}
            <button
              className="sys-primary"
              type="submit"
              disabled={events.length >= 64}
              data-testid="system-add-event"
            >
              Add event
            </button>
          </>
        ) : (
          <p>No matching targets. Choose a different event or add the part to a board.</p>
        )}
      </form>
      <p>
        These changes affect this simulation only. Remove an event to repair the fault. The original
        wiring stays intact.
      </p>
    </>
  )
}

export function ChannelPicker({
  label,
  channels,
  channel,
  select,
}: {
  label: string
  channels: Channels
  channel: Channel
  select: (key: Channel) => void
}) {
  const index = channels.findIndex((c) => JSON.stringify(channel) === JSON.stringify(c.key))
  return (
    <select
      aria-label={label}
      value={index}
      onChange={(e) => {
        const found = channels[Number(e.target.value)]
        if (found) select(found.key)
      }}
    >
      {index === -1 && <option value="-1">Unavailable · choose again</option>}
      {channels.map(({ key, label }, i) => (
        <option key={JSON.stringify(key)} value={i}>
          {label} {units[key[0]]}
        </option>
      ))}
    </select>
  )
}
export function CheckEditor({
  scenario,
  save,
  result,
  probes,
  onDownload,
}: Edit & {
  result: ReturnType<typeof exercise>
  probes: [Channel, Channel]
  onDownload: () => void
}) {
  const [mode, setMode] = useState<SystemCheck['mode']>('range')
  const [error, setError] = useState('')
  const { durationMs, checks } = scenario
  const [channel, after] = probes
  const unit = units[channel[0]]
  const target = mode === 'range' ? unit : 'ms'
  return (
    <>
      <h2 data-testid="system-test-outcome">
        {result.checks.filter((c) => c.pass).length} of {checks.length} passed
      </h2>
      <p>
        For the selected run. Every saved scenario and sweep runs again on board changes and before
        export.
      </p>
      {result.checks.map(({ pass, text }, i) => (
        <div className="lab-entry" key={JSON.stringify([text, i])}>
          <span>
            <strong data-pass={pass}>{pass ? 'Pass' : 'Fail'} · </strong>
            {text}
          </span>
          <button
            type="button"
            onClick={() => save({ ...scenario, checks: checks.filter((_, j) => j !== i) })}
            aria-label={`Remove test ${i + 1}`}
          >
            Remove
          </button>
        </div>
      ))}
      <button type="button" onClick={onDownload}>
        Download all test results
      </button>
      <h3>Test probe A</h3>
      <form
        className="lab-form"
        onSubmit={(e) => {
          e.preventDefault()
          const data = new FormData(e.currentTarget)
          const get = (key: string) => Number(data.get(key))
          const shared = {
            channel,
            startMs: get('start'),
            endMs: get('end'),
            min: get('min'),
            max: get('max'),
          }
          if (shared.startMs > shared.endMs || shared.min > shared.max) {
            setError('Start and minimum must be at or below end and maximum.')
            return
          }
          const threshold = get('threshold')
          const check: SystemCheck =
            mode === 'range'
              ? { ...shared, mode }
              : mode === 'delay'
                ? { ...shared, mode, threshold, after, afterThreshold: get('after') }
                : { ...shared, mode, threshold }
          setError('')
          save({ ...scenario, checks: [...checks, check] })
        }}
      >
        <label>
          Expectation
          <select value={mode} onChange={(e) => setMode(e.target.value as SystemCheck['mode'])}>
            <option value="range">All samples in range</option>
            <option value="rise">First rising edge time</option>
            <option value="fall">First falling edge time</option>
            <option value="delay">Delay from B rise to A rise</option>
          </select>
        </label>
        <div className="sys-pair">
          <label>
            From (ms)
            <input
              type="number"
              name="start"
              min={0}
              max={durationMs}
              step="any"
              required
              defaultValue={0}
            />
          </label>
          <label>
            To (ms)
            <input
              type="number"
              name="end"
              min={0}
              max={durationMs}
              step="any"
              required
              key={durationMs}
              defaultValue={durationMs}
            />
          </label>
        </div>
        {mode !== 'range' && (
          <label>
            A threshold ({unit || 'state'})
            <input type="number" name="threshold" step="any" required />
          </label>
        )}
        {mode === 'delay' && (
          <label>
            B threshold ({units[after[0]] || 'state'})
            <input type="number" name="after" step="any" required />
          </label>
        )}
        <div className="sys-pair">
          {['min', 'max'].map((name, i) => (
            <label key={name}>
              {i ? 'Max' : 'Min'} ({target || 'state'})
              <input type="number" name={name} step="any" required />
            </label>
          ))}
        </div>
        {error && <p role="alert">{error}</p>}
        <button className="sys-primary" type="submit" disabled={checks.length >= 64}>
          Add test
        </button>
      </form>
      <p>
        Times use the first sample after a crossing. Both sides of the edge must be in the window.
        No interpolation between steps.
      </p>
    </>
  )
}
