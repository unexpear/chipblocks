import { useEffect, useRef, useState } from 'react'
import type { AcPoint } from '../ac-analysis.ts'
import { type AcSelection, acCsv, acTargets, systemAcResponse } from './system-ac.ts'
import type { SystemAnalysis, SystemDesign } from './system-model.ts'
import { download } from './system-ui.ts'
import { formatEng } from './units.ts'
import './system-ac-view.css'

function label(value: number) {
  if (Math.abs(value) < 1e-10) return '0'
  return Number(value.toPrecision(4)).toString()
}

function ResponsePlot({ points }: { points: AcPoint[] }) {
  const chart = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(640)
  const [sample, setSample] = useState(Math.floor(points.length / 2))
  const reading = points[sample]
  useEffect(() => {
    if (!chart.current || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setWidth(Math.max(290, Math.floor(entry.contentRect.width)))
    })
    observer.observe(chart.current)
    return () => observer.disconnect()
  }, [])
  if (!reading) return null
  const left = 76,
    right = width - 28
  const x = (i: number) => left + ((right - left) * i) / (points.length - 1)
  const tickCount = width < 550 ? 2 : 4
  const ticks = Array.from({ length: tickCount + 1 }, (_, i) =>
    Math.round((i * (points.length - 1)) / tickCount),
  )
  return (
    <div className="sys-ac-plot" ref={chart}>
      <div className="sys-ac-sample" aria-live="polite">
        <strong>{formatEng(reading.frequencyHz, 'Hz')}</strong>
        <span>{label(reading.gain)} V/V</span>
        <span>{label(reading.gainDb)} dB</span>
        <span>{label(reading.phaseDeg)}°</span>
      </div>
      <svg
        viewBox={`0 0 ${width} 366`}
        role="img"
        aria-label="Logarithmic gain and phase plot"
        onPointerMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect()
          if (!rect.width) return
          const pos = ((e.clientX - rect.left) * width) / rect.width
          setSample(
            Math.max(
              0,
              Math.min(
                points.length - 1,
                Math.round(((pos - left) / (right - left)) * (points.length - 1)),
              ),
            ),
          )
        }}
      >
        <title>Gain and phase versus frequency</title>
        {ticks.map((i) => (
          <g key={i}>
            <line x1={x(i)} x2={x(i)} y1={32} y2={318} />
            <text
              x={x(i)}
              y={343}
              textAnchor={i === 0 ? 'start' : i === points.length - 1 ? 'end' : 'middle'}
            >
              {formatEng(points[i]?.frequencyHz ?? 0, 'Hz')}
            </text>
          </g>
        ))}
        <line x1={x(sample)} x2={x(sample)} y1={32} y2={318} className="sys-ac-cursor" />
        {(['gainDb', 'phaseDeg'] as const).map((metric, row) => {
          const values = points.map((p) => p[metric])
          const low = Math.min(...values),
            high = Math.max(...values)
          const padding = Math.max((high - low) * 0.1, 0.01)
          const top = 32 + row * 166
          const span = high - low + 2 * padding
          const y = (v: number) => top + ((high + padding - v) * 120) / span
          const color = row ? 'var(--sys-teal)' : 'var(--sys-accent)'
          return (
            <g key={metric}>
              <text x={left} y={top - 14} style={{ fill: color, fontWeight: 650 }}>
                {row ? 'Phase (°)' : 'Gain (dB)'}
              </text>
              {[0, 0.5, 1].map((f) => (
                <g key={f}>
                  <line x1={left} x2={right} y1={top + f * 120} y2={top + f * 120} />
                  <text x={left - 8} y={top + f * 120 + 4} textAnchor="end">
                    {label(high + padding - f * span)}
                  </text>
                </g>
              ))}
              <path
                d={values
                  .map((v, i) => {
                    const wrap = metric === 'phaseDeg' && Math.abs(v - (values[i - 1] ?? v)) > 180
                    return `${i === 0 || wrap ? 'M' : 'L'}${x(i)} ${y(v)}`
                  })
                  .join(' ')}
                stroke={color}
                strokeWidth={2.25}
                fill="none"
              />
              <circle cx={x(sample)} cy={y(reading[metric])} r={4} fill={color} />
            </g>
          )
        })}
      </svg>
      <input
        type="range"
        aria-label="Inspect frequency"
        min={0}
        max={points.length - 1}
        value={sample}
        aria-valuetext={formatEng(reading.frequencyHz, 'Hz')}
        onChange={(e) => setSample(e.target.valueAsNumber)}
      />
    </div>
  )
}

export function SystemAcView({
  design,
  analysis,
}: {
  design: SystemDesign
  analysis?: SystemAnalysis
}) {
  const { sources, pins } = acTargets(design)
  const [source, setSource] = useState(sources[0]?.key ?? '')
  const [positive, setPositive] = useState(
    pins.find((p) => p.role === 'load')?.key ?? pins[0]?.key ?? '',
  )
  const [negative, setNegative] = useState(
    pins.find(
      (p) => p.role === 'return' && p.boardId === pins.find((x) => x.key === positive)?.boardId,
    )?.key ??
      pins.find((p) => p.key !== positive)?.key ??
      '',
  )
  const [start, setStart] = useState('1'),
    [stop, setStop] = useState('10000')
  const [count, setCount] = useState(41)
  const selection: AcSelection = {
    source,
    positive,
    negative,
    startHz: Number(start),
    stopHz: Number(stop),
    count,
  }
  const key = JSON.stringify(selection)
  const ready =
    sources.some((s) => s.key === source) &&
    pins.some((p) => p.key === positive) &&
    pins.some((p) => p.key === negative) &&
    positive !== negative
  const [trace, setTrace] = useState(() =>
    ready ? { design, analysis, key, result: systemAcResponse(design, selection) } : undefined,
  )
  const result =
    trace?.design === design && trace.analysis === analysis && trace.key === key
      ? trace.result
      : undefined
  return (
    <div className="sys-ac">
      <form
        onSubmit={(e) => {
          e.preventDefault()
          setTrace({ design, analysis, key, result: systemAcResponse(design, selection) })
        }}
      >
        <h2>AC response</h2>
        <p>Measure how a small signal changes as it travels between boards.</p>
        <label>
          Drive source
          <select value={source} onChange={(e) => setSource(e.target.value)}>
            {!sources.some((s) => s.key === source) && <option value="">Select a source</option>}
            {sources.map((s) => (
              <option key={s.key} value={s.key}>
                {s.label}
              </option>
            ))}
          </select>
        </label>
        {(
          [
            ['Positive probe', positive, setPositive],
            ['Reference probe', negative, setNegative],
          ] as const
        ).map(([name, value, setter]) => (
          <label key={name}>
            {name}
            <select value={value} onChange={(e) => setter(e.target.value)}>
              {!pins.some((p) => p.key === value) && <option value="">Select a wired pin</option>}
              {pins.map((p) => (
                <option key={p.key} value={p.key}>
                  {p.label}
                </option>
              ))}
            </select>
          </label>
        ))}
        <div className="sys-ac-band">
          <label>
            Start (Hz)
            <input
              type="number"
              required
              step="any"
              min={0}
              value={start}
              onChange={(e) => setStart(e.target.value)}
            />
          </label>
          <label>
            Stop (Hz)
            <input
              type="number"
              required
              step="any"
              min={0}
              value={stop}
              onChange={(e) => setStop(e.target.value)}
            />
          </label>
        </div>
        <label>
          Samples
          <select value={count} onChange={(e) => setCount(Number(e.target.value))}>
            {[21, 41, 81, 161].map((n) => (
              <option key={n} value={n}>
                {n} · logarithmic
              </option>
            ))}
          </select>
        </label>
        <button type="submit" data-testid="system-ac-run" className="sys-primary" disabled={!ready}>
          Run sweep
        </button>
        <p>
          The sweep uses the wiring and steady switch positions. Scheduled changes and faults apply
          in Simulate.
        </p>
      </form>
      <section>
        <header>
          <h2>Gain and phase</h2>
          {!!result?.points.length && (
            <button
              type="button"
              onClick={() => download(acCsv(result.points), 'system-response.csv')}
            >
              Download CSV
            </button>
          )}
        </header>
        {result?.error ? (
          <strong role="alert">{result.error}</strong>
        ) : result ? (
          <div data-testid="system-ac-result">
            <ResponsePlot key={key} points={result.points} />
            <p>
              Move over the graph or use the slider to inspect a frequency. Gain compares the
              difference between probes with the drive signal before source resistance.
            </p>
          </div>
        ) : (
          <p role="status">
            {ready
              ? 'Run the sweep to update the curves.'
              : 'Select a power source and two different wired pins. Connect the boards in Wiring first.'}
          </p>
        )}
        {!!result?.warnings.length && (
          <div className="sys-ac-notes">
            <h3>Model notes</h3>
            {[...new Set(result.warnings)].map((message) => (
              <p key={message}>{message}</p>
            ))}
          </div>
        )}
      </section>
    </div>
  )
}
