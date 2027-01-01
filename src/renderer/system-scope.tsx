import { useMemo, useState } from 'react'
import { ChannelPicker } from './system-lab-controls.tsx'
import { type Channels, differential, readChannel, scopeCsv, units } from './system-measurements.ts'
import type { Channel } from './system-scenario-data.ts'
import type { SystemRun } from './system-simulation.ts'
import { download, reading } from './system-ui.ts'

export type Probes = [Channel, Channel]
type ScopeProps = {
  channels: Channels
  run: SystemRun
  sample: number
  probes: Probes
  probe: (index: number, key: Channel) => void
  seek: (index: number) => void
}

function trace(run: SystemRun, key: Channel, threshold: number, logic: boolean) {
  const raw = run.frames.map((f) => readChannel(f, key))
  const values = raw.map((value) =>
    value !== undefined && logic ? Number(value >= threshold) : value,
  )
  const numbers = values.filter((v): v is number => v !== undefined && Number.isFinite(v))
  const low = Math.min(...numbers),
    high = Math.max(...numbers)
  // Ignore only roundoff below the smallest display unit, not real ripple
  // on a large DC offset that happens to round to the same three digits.
  const range = high - low < 1e-15 ? 0 : high - low
  let line = '',
    connected = false
  for (const [i, value] of values.entries()) {
    if (value === undefined || !Number.isFinite(value)) {
      connected = false
      continue
    }
    const x = (i * 900) / Math.max(1, values.length - 1)
    const y = range ? 56 - (52 * (value - low)) / range : 30
    line += !connected ? `M${x} ${y}` : logic ? `H${x}V${y}` : `L${x} ${y}`
    connected = true
  }
  return { line, low, high, raw }
}

function Lane({
  run,
  channel,
  threshold,
  logic,
  sample,
  letter,
  seek,
}: {
  run: SystemRun
  channel: Channel
  threshold: number
  logic: boolean
  sample: number
  letter: string
  seek: (index: number) => void
}) {
  const digital = logic && channel[0] === 'pin'
  const { line, low, high, raw } = useMemo(
    () => trace(run, channel, threshold, digital),
    [run, channel, threshold, digital],
  )
  const value = raw[sample],
    unit = units[channel[0]]
  const level = digital && value !== undefined ? (value >= threshold ? 'High' : 'Low') : null
  const last = run.frames.length - 1
  const x = (900 * sample) / Math.max(1, last)
  return (
    <div className="lab-lane" data-channel={letter}>
      <code data-testid={`system-value-${letter}`}>
        {letter} · {reading(value, unit)}
        {level && <strong>{level}</strong>}
      </code>
      <button
        type="button"
        className="lab-plot"
        aria-label={`Seek trace ${letter}`}
        disabled={last < 1}
        onClick={(e) => {
          const rect = e.currentTarget.getBoundingClientRect()
          if (e.detail) seek(Math.round((last * (e.clientX - rect.left)) / rect.width))
        }}
      >
        <svg viewBox="0 0 900 60" preserveAspectRatio="none">
          <title>{letter} · independently scaled with time in milliseconds</title>
          <path
            d={line}
            stroke="currentColor"
            strokeWidth="1.8"
            vectorEffect="non-scaling-stroke"
            fill="none"
          />
          <path
            d={`M${x} 0v60`}
            stroke="var(--sys-fg)"
            strokeWidth="1.2"
            vectorEffect="non-scaling-stroke"
          />
        </svg>
      </button>
      <code
        title={Number.isFinite(high) ? `Max ${high}, min ${low} ${digital ? '' : unit}` : undefined}
      >
        {reading(high, digital ? '' : unit)}
        <br />
        {reading(low, digital ? '' : unit)}
      </code>
    </div>
  )
}

export function SystemScope({ channels, run, sample, probes, probe, seek }: ScopeProps) {
  const [mode, setMode] = useState(false)
  const [level, setLevel] = useState('2.5')
  const threshold = Number(level)
  const valid = !!level.trim() && Number.isFinite(threshold)
  const [a, b] = probes
  const hasPins = a[0] === 'pin' || b[0] === 'pin'
  const logic = mode && hasPins
  const frame = run.frames[sample]
  const diff = frame && differential(run, frame, a, b)
  return (
    <section className="lab-scope" aria-label="Synchronized probes">
      <div className="lab-probes">
        {probes.map((channel, i) => (
          <ChannelPicker
            key={i === 0 ? 'A' : 'B'}
            label={`Probe ${i === 0 ? 'A' : 'B'}`}
            channels={channels}
            channel={channel}
            select={(next) => probe(i, next)}
          />
        ))}
      </div>
      <div className="lab-controls">
        <button
          type="button"
          aria-pressed={logic}
          disabled={!hasPins}
          title="Choose a voltage pin for logic levels"
          onClick={() => setMode(!mode)}
        >
          Logic
        </button>
        {logic && (
          <label>
            High ≥{' '}
            <input
              aria-label="Logic threshold in volts"
              type="number"
              step="any"
              required
              value={level}
              onChange={(e) => setLevel(e.target.value)}
            />{' '}
            V
          </label>
        )}
        {a[0] === 'pin' && b[0] === 'pin' && (
          <code data-testid="system-meter">
            A − B · {diff === undefined ? 'No shared reading' : reading(diff, 'V')}
          </code>
        )}
        <button
          type="button"
          disabled={!frame || (logic && !valid)}
          data-testid="system-csv"
          onClick={() =>
            download(
              scopeCsv(run, channels, probes, logic ? threshold : undefined),
              'system-traces.csv',
            )
          }
        >
          Save CSV
        </button>
      </div>
      {probes.map((channel, i) => (
        <Lane
          key={i === 0 ? 'A' : 'B'}
          run={run}
          sample={sample}
          channel={channel}
          threshold={threshold}
          logic={logic && valid}
          seek={seek}
          letter={i === 0 ? 'A' : 'B'}
        />
      ))}
      <div className="lab-axis">
        <span>0 ms</span>
        <span>Independent scales · max / min</span>
        <span>{run.frames.at(-1)?.timeMs.toPrecision(5)} ms</span>
      </div>
    </section>
  )
}
