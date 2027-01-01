import type { SystemDesign, SystemDiagnostic } from './system-model.ts'
import { eventTitle } from './system-scenarios.ts'
import type { SystemEvent, SystemFrame, SystemRun } from './system-simulation.ts'
import { endpointTitle, reading } from './system-ui.ts'

const advice: Record<SystemEvent['kind'], string> = {
  open: 'The conductor no longer carries current. Probe both ends and check for an alternate return or a floating input.',
  missing:
    'The receiving input has lost this connection. Compare the driver and receiver logic levels and check the bias resistor.',
  contact:
    'Added series resistance raises the drop under load. Compare both ends and the lead loss.',
  short:
    'The shunt provides a second current path. Check peak feed current and the source resistance.',
  reverse: 'The supply voltage changes sign. Inspect polarized devices and return connections.',
  voltage:
    'The source voltage overrides its waveform. Compare the load voltage with its nominal input.',
  brownout:
    'Check whether the reduced rail drops below a receiver threshold and whether it recovers.',
  interrupt:
    'This forces zero source voltage. Check stored energy and the recovery time after the supply returns.',
  signal:
    'The source is held at the specified level. Check the receiving pin and its logic threshold.',
  load: 'Changing the resistance changes demand. Check the current clamp and source drop.',
  torque:
    'Compare motor speed and supply current before and during the change. Check the stall margin.',
  switch: 'The contact position changed. Trace its feed and return and check for stored energy.',
  failed: 'The part is open. Check both terminals and any parallel paths.',
  fuse: 'The fuse path opens. Check the downstream load and peak current before replacing it.',
}

export function SystemWhy({
  design,
  events,
  frame,
  run,
  onLocate,
}: {
  design: SystemDesign
  events: SystemEvent[]
  frame: SystemFrame | undefined
  run: SystemRun
  onLocate: (d: SystemDiagnostic) => void
}) {
  return (
    <>
      <h2>Why did it change?</h2>
      <p>
        Check the source, then the cable ends, then the load. Pause and click any pin or cable to
        move probe A.
      </p>
      {run.diagnostics.map((d) => (
        <button
          className="sys-diagnostic"
          data-severity={d.severity}
          type="button"
          disabled={!d.boardId && !d.cableId && !d.endpoint}
          key={JSON.stringify(d)}
          onClick={() => onLocate(d)}
        >
          <strong>{d.severity}</strong>
          {d.message}
        </button>
      ))}
      {!events.length && !run.diagnostics.length && (
        <p>No events or model warnings. Check the test windows for unexpected readings.</p>
      )}
      {events.map((event, i) => {
        const cable = design.cables.find((c) => c.id === event.cableId)
        const current = cable && frame?.cables.get(cable.id)
        const active =
          frame && event.atMs <= frame.timeMs && frame.timeMs < (event.untilMs ?? Infinity)
        return (
          <section className="lab-cause" key={JSON.stringify([event, i])} data-active={!!active}>
            <strong>
              {active ? 'Active · ' : ''}
              {eventTitle(design, event)}
            </strong>
            {cable && (
              <>
                <p>
                  {endpointTitle(design, cable.from)} → {endpointTitle(design, cable.to)}
                </p>
                <code>
                  {reading(current?.currentA, 'A')} · {reading(current?.dropV, 'V')} drop ·{' '}
                  {reading(current?.lossW, 'W')} loss
                </code>
              </>
            )}
            <p>{advice[event.kind]}</p>
          </section>
        )
      })}
      <p>
        The simulator checks sampled electrical behavior. Contact arcing, physical damage and
        temperature over time are unverified. A lead’s rise is its estimated steady rise at that
        load.
      </p>
    </>
  )
}
