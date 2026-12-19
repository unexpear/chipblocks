import { MONTE_CARLO_DEFAULT_SAMPLES, type MonteCarloResult } from './monte-carlo.ts'
import { THEME } from './theme.ts'
import { formatEng } from './units.ts'
import type {
  DeratingBand,
  DeratingResult,
  MarginFailure,
  Quantity,
  WorstCaseEntry,
  WorstCaseResult,
} from './worst-case.ts'

/**
 * The margins panel (S21-v3-10; Monte-Carlo + derating added later). Three views of the
 * same circuit's headroom, all from the REAL solver:
 *  - Derating: every rated reading as a fraction of its OWN limit right now, banded
 *    green / amber / red -- the "how much margin is left" scorecard;
 *  - Worst-case: observed min/max across the selected tolerance corners, vs rating;
 *  - Monte Carlo (on demand): estimated distribution and failures among simulated boards.
 */

const QUANTITY_LABEL: Record<Quantity, string> = {
  current: 'I',
  voltage: 'V',
  power: 'P',
  temperature: 'T',
}

const BAND_COLOR: Record<DeratingBand, string> = {
  safe: THEME.statusOk,
  caution: THEME.statusWarn,
  critical: THEME.statusDanger,
}

const fmt = (q: Quantity, v: number): string =>
  q === 'temperature'
    ? `${v.toFixed(1)} °C`
    : formatEng(v, q === 'current' ? 'A' : q === 'voltage' ? 'V' : 'W', { signed: true })

const unitSymbol = (unit: string): string =>
  unit === 'ohm' ? 'Ω' : unit === 'farad' ? 'F' : unit === 'henry' ? 'H' : unit

const fractionLabel = (quantity: Quantity, fraction: number, rating: number) =>
  quantity === 'temperature'
    ? `${Math.round(fraction * 100)}% of thermal headroom (${fmt(quantity, rating)} limit)`
    : `${Math.round(fraction * 100)}% of ${fmt(quantity, rating)}`

const failureQuantity: Record<string, Quantity> = {
  volt: 'voltage',
  ampere: 'current',
  watt: 'power',
  celsius: 'temperature',
}

function failureLine(failure: MarginFailure, samples?: number) {
  const quantity = failureQuantity[failure.units]
  const format = (v: number) => (quantity ? fmt(quantity, v) : `${v} ${failure.units}`)
  return (
    <div
      key={`${failure.source}:${failure.code}`}
      style={{ color: THEME.statusDanger, padding: '2px 0' }}
    >
      <strong>{failure.source}</strong> · {failure.code.replaceAll('-', ' ')}
      {samples ? ` on ${failure.count} of ${samples} boards` : ''} · {format(failure.measured)}{' '}
      exceeds {format(failure.rated)}
    </div>
  )
}

export function WorstCasePanel({
  result,
  derating,
  monteCarlo,
  monteCarloRunning,
  onRunMonteCarlo,
  onCancel,
  onClose,
  light,
}: {
  result: WorstCaseResult | null
  derating: DeratingResult | null
  monteCarlo: MonteCarloResult | null
  monteCarloRunning: boolean
  onRunMonteCarlo: () => void
  onCancel?: () => void
  onClose: () => void
  light: boolean
}) {
  const border = light ? `1px solid ${THEME.textPrimary}` : `1px solid ${THEME.borderSubtle}`
  const textColor = light ? THEME.borderSubtle : THEME.textPrimary
  const dimColor = light ? THEME.textFaint : THEME.textMuted
  const sectionTitleStyle: React.CSSProperties = {
    fontWeight: 700,
    color: dimColor,
    margin: '14px 0 4px',
  }

  const entries = result?.entries ?? []
  // Keep the named capacitor diagnosis, including the measured and rated voltages.
  const exceed = entries.filter(
    (e) =>
      e.exceedsRating &&
      !(
        e.quantity === 'voltage' &&
        result?.failures.some((f) => f.source === e.partId && f.code === 'capacitor-overvoltage')
      ),
  )
  const tight = entries.filter((e) => !e.exceedsRating && (e.worstFractionOfRating ?? 0) >= 0.8)
  // The detector can also flag the same power, current or temperature limit shown below.
  const extraFailures = (result?.failures ?? []).filter(
    (f) =>
      !exceed.some(
        (e) =>
          e.partId === f.source && e.quantity === failureQuantity[f.units] && e.rating === f.rated,
      ),
  )
  const failed = exceed.length > 0 || extraFailures.length > 0
  const byPart = new Map<string, WorstCaseEntry[]>()
  for (const entry of entries) {
    const rows = byPart.get(entry.partId)
    if (rows) rows.push(entry)
    else byPart.set(entry.partId, [entry])
  }

  const findingLine = (e: WorstCaseEntry, color: string) => (
    <div key={`${e.partId}:${e.quantity}`} style={{ padding: '2px 0', color }}>
      <strong>{e.partId}</strong> · {QUANTITY_LABEL[e.quantity]} · worst {fmt(e.quantity, e.max)}{' '}
      uses {fractionLabel(e.quantity, e.worstFractionOfRating ?? 0, e.rating ?? 0)}{' '}
      <span style={{ color: dimColor }}>(nominal {fmt(e.quantity, e.nominal)})</span>
    </div>
  )

  return (
    <section
      aria-label="Margins over tolerances"
      className="nodrag nopan"
      style={{
        position: 'absolute',
        top: 16,
        left: '50%',
        transform: 'translateX(-50%)',
        zIndex: 55,
        width: 'min(594px, 100% - 24px)',
        boxSizing: 'border-box',
        overflowWrap: 'anywhere',
        maxHeight: 'calc(100% - 32px)',
        overflowY: 'auto',
        scrollbarWidth: 'thin',
        background: light ? THEME.textBright : THEME.surfaceBase,
        border,
        borderRadius: 8,
        boxShadow: '0 10px 32px rgba(0,0,0,0.5)',
        padding: '12px 16px 16px',
        fontFamily: 'system-ui, sans-serif',
        fontSize: 12,
        color: textColor,
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          position: 'sticky',
          top: -12,
          background: light ? THEME.textBright : THEME.surfaceBase,
          zIndex: 1,
          marginTop: -12,
          padding: '12px 0 10px',
          borderBottom: border,
          marginBottom: 10,
          gap: 6,
        }}
      >
        <div style={{ fontSize: 14, fontWeight: 700 }}>Margins over tolerances</div>
        <button
          type="button"
          onClick={!result || monteCarloRunning ? (onCancel ?? onClose) : onClose}
          style={{
            marginLeft: 'auto',
            padding: '3px 10px',
            borderRadius: 4,
            cursor: 'pointer',
            fontSize: 11,
            background: light ? THEME.white : THEME.surfaceRaised,
            border,
            color: textColor,
          }}
        >
          {!result || monteCarloRunning ? 'Cancel' : '✕ Close'}
        </button>
      </div>

      <div style={{ marginBottom: 8 }}>
        DC operating point only. AC signals, transients and ratings without a modeled check are
        unassessed.
      </div>
      {result && result.unassessed.length > 0 && (
        <div style={{ color: THEME.statusWarn, marginBottom: 8 }}>
          <strong>Unassessed ratings</strong> · {result.unassessed.join(', ')}
        </div>
      )}
      {!result ? (
        <div role="status">Checking tolerance corners…</div>
      ) : result.problem ? (
        <div role="status" style={{ color: THEME.statusWarn, marginBottom: 8 }}>
          {result.problem}
        </div>
      ) : result.swept ? (
        <div style={{ color: dimColor, fontSize: 11, marginBottom: 8 }}>
          Swept {result.toleranceParts.length} toleranced part
          {result.toleranceParts.length === 1 ? '' : 's'} over{' '}
          {result.toleranceParts
            .map(
              (p) =>
                `${p.id} ${formatEng(p.nominal, unitSymbol(p.unit))} ±${Number((p.tolFraction * 100).toPrecision(6))}%`,
            )
            .join(', ')}
          . The sweep checks corners selected from each reading’s response to a part change.
          Nonlinear responses can have extremes between the points checked.
        </div>
      ) : (
        <div style={{ color: dimColor, fontSize: 11, marginBottom: 8 }}>
          Showing nominal readings. No resistor, capacitor or inductor has a positive tolerance to
          vary.
        </div>
      )}

      {derating !== null && derating.entries.length > 0 ? (
        <>
          <div style={sectionTitleStyle}>Derating at nominal values</div>
          {derating.entries.some((e) => e.quantity === 'temperature') && (
            <div style={{ color: dimColor }}>
              Temperature percentages show how much of the rise from ambient to the limit is used.
            </div>
          )}
          {derating.entries.map((e) => {
            const pct = Math.round(e.fraction * 100)
            const color = BAND_COLOR[e.band]
            return (
              <div
                key={`${e.partId}:${e.quantity}`}
                style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '2px 0' }}
              >
                <span style={{ width: 96, flexShrink: 0 }}>
                  <strong>{e.partId}</strong>
                  <span style={{ color: dimColor }}> · {QUANTITY_LABEL[e.quantity]}</span>
                </span>
                <span
                  style={{
                    flex: 1,
                    height: 9,
                    background: light ? THEME.textBright : THEME.surfaceRaised,
                    borderRadius: 4,
                    overflow: 'hidden',
                  }}
                >
                  <span
                    style={{
                      display: 'block',
                      height: '100%',
                      width: `${Math.min(100, pct)}%`,
                      background: color,
                    }}
                  />
                </span>
                <span style={{ width: '40%', textAlign: 'right', color }}>
                  {fractionLabel(e.quantity, e.fraction, e.rating)}
                </span>
              </div>
            )
          })}
        </>
      ) : null}

      {failed ? (
        <>
          <div style={{ fontWeight: 700, color: THEME.statusDanger, margin: '12px 0 4px' }}>
            ⚠ DC limits exceeded
          </div>
          {exceed.map((e) => findingLine(e, THEME.statusDanger))}
          {extraFailures.map((f) => failureLine(f))}
        </>
      ) : null}

      {tight.length > 0 ? (
        <>
          <div style={{ fontWeight: 700, color: THEME.statusWarn, margin: '12px 0 4px' }}>
            Tight margin (at least 80% used)
          </div>
          {tight.map((e) => findingLine(e, THEME.statusWarn))}
        </>
      ) : null}

      {result?.swept && !failed && !entries.some((entry) => entry.rating !== undefined) ? (
        <div style={{ color: dimColor, margin: '8px 0' }}>
          No rated readings are available for comparison.
        </div>
      ) : result?.swept && !failed && tight.length === 0 && !result.unassessed.length ? (
        <div style={{ color: THEME.statusOk, margin: '8px 0' }}>
          ✓ No DC limit violations found at the points checked.
        </div>
      ) : null}

      {entries.length > 0 ? (
        <div style={sectionTitleStyle}>Reading ranges (nominal → observed min … max)</div>
      ) : null}
      {[...byPart].map(([partId, rows]) => {
        return (
          <div
            key={partId}
            style={{ margin: '5px 0', padding: '5px 8px', border, borderRadius: 5 }}
          >
            <div style={{ fontWeight: 700 }}>{partId}</div>
            {rows.map((e) => {
              const spread = e.max - e.min
              const color = e.exceedsRating ? THEME.statusDanger : textColor
              return (
                <div key={e.quantity} style={{ padding: '1px 0', color }}>
                  {QUANTITY_LABEL[e.quantity]}: {fmt(e.quantity, e.nominal)}{' '}
                  {spread > Math.abs(e.nominal) * 1e-6 ? (
                    <span style={{ color: dimColor }}>
                      → [{fmt(e.quantity, e.min)} … {fmt(e.quantity, e.max)}]
                    </span>
                  ) : (
                    <span style={{ color: dimColor }}>(fixed)</span>
                  )}
                  {e.quantity === 'voltage' && e.max < 0 ? (
                    <span style={{ color: dimColor }}> · reverse bias</span>
                  ) : e.rating !== undefined ? (
                    <span style={{ color: dimColor }}>
                      {' '}
                      · {fractionLabel(e.quantity, e.worstFractionOfRating ?? 0, e.rating)}
                    </span>
                  ) : null}
                </div>
              )
            })}
          </div>
        )
      })}

      {result && (
        <>
          <div style={{ ...sectionTitleStyle, display: 'flex', alignItems: 'center', gap: 8 }}>
            Monte Carlo · estimated DC spread
            <button
              type="button"
              onClick={onRunMonteCarlo}
              disabled={monteCarloRunning || !result.swept}
              style={{
                marginLeft: 'auto',
                padding: '3px 10px',
                borderRadius: 4,
                cursor: monteCarloRunning || !result.swept ? 'default' : 'pointer',
                fontSize: 11,
                opacity: !result.swept ? 0.5 : 1,
                background: light ? THEME.white : THEME.surfaceRaised,
                border,
                color: textColor,
              }}
            >
              {monteCarloRunning
                ? 'Running…'
                : monteCarlo
                  ? 'Re-run'
                  : `Run ${MONTE_CARLO_DEFAULT_SAMPLES} samples`}
            </button>
          </div>
          {result.problem ? (
            <div style={{ color: dimColor }}>Resolve the incomplete analysis before sampling.</div>
          ) : !result.swept ? (
            <div style={{ color: dimColor }}>Needs a toleranced part to sample.</div>
          ) : monteCarloRunning ? (
            <div role="status">Checking {MONTE_CARLO_DEFAULT_SAMPLES} DC samples…</div>
          ) : monteCarlo === null ? (
            <div style={{ color: dimColor }}>
              Component values are sampled independently from a normal distribution (±tolerance =
              3σ) and clamped to their tolerance bands. Each board counts once if any checked limit
              is exceeded.
            </div>
          ) : monteCarlo.problem ? (
            <div role="status" style={{ color: THEME.statusWarn }}>
              {monteCarlo.problem}
            </div>
          ) : (
            <>
              {monteCarlo.failedBoards === undefined ? (
                <div style={{ color: dimColor }}>Yield requires at least one rated reading.</div>
              ) : monteCarlo.failedBoards > 0 ? (
                <div style={{ color: THEME.statusDanger, margin: '2px 0 6px' }}>
                  {monteCarlo.failedBoards} of {monteCarlo.samples} sampled boards (
                  {((monteCarlo.failedBoards / monteCarlo.samples) * 100).toFixed(1)}%) exceeded at
                  least one checked DC limit.
                </div>
              ) : (
                <div
                  style={{
                    color: result.unassessed.length ? dimColor : THEME.statusOk,
                    margin: '2px 0 6px',
                  }}
                >
                  {!result.unassessed.length && '✓ '}0 of {monteCarlo.samples} sampled boards
                  exceeded a checked DC limit.
                </div>
              )}
              {monteCarlo.failures.map((f) => failureLine(f, monteCarlo.samples))}
              {monteCarlo.stats
                .filter((s) => s.stdDev > 0 || (s.exceedFraction ?? 0) > 0)
                .map((s) => (
                  <div key={`${s.partId}:${s.quantity}`} style={{ padding: '1px 0' }}>
                    <strong>{s.partId}</strong> · {QUANTITY_LABEL[s.quantity]}:{' '}
                    {fmt(s.quantity, s.mean)} ± {fmt(s.quantity, s.stdDev)}{' '}
                    <span style={{ color: dimColor }}>
                      (1st–99th percentiles [{fmt(s.quantity, s.p1)} … {fmt(s.quantity, s.p99)}])
                    </span>
                    {s.exceedFraction !== undefined && s.exceedFraction > 0 ? (
                      <span style={{ color: THEME.statusDanger }}>
                        {' '}
                        · {(s.exceedFraction * 100).toFixed(1)}% over
                      </span>
                    ) : null}
                  </div>
                ))}
            </>
          )}
        </>
      )}
    </section>
  )
}
