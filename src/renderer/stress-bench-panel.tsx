/**
 * The stress-bench panel — ramp ambient temperature, the supply voltage, or a component's value across a
 * range and see, part by part, the safe operating window and exactly where each part gives out (and why).
 * The sweep is the real electro-thermal solver + failure checks (stress-bench.ts) run at each point; every
 * result is the actual physics, not an estimate.
 */

import type { Edge, Node } from '@xyflow/react'
import { type JSX, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { blockAnalysisInputKey } from './block-analysis.ts'
import type { Point } from './net-edge.tsx'
import {
  MAX_STRESS_STEPS,
  runStressSweep,
  type StressAxis,
  type StressResult,
} from './stress-bench.ts'
import { HelpTip } from './tooltip.tsx'
import { getUserPartsSnapshot, subscribeUserParts } from './user-parts.ts'

type Mode = 'ambient' | 'supply' | 'component'

const paramAmount = (node: Node, param: string): number | undefined => {
  const p = (node.data as { parameters?: Record<string, { value?: { amount?: number } }> })
    .parameters
  return p?.[param]?.value?.amount
}
const isSupply = (n: Node): boolean =>
  (n.data as { definition?: string }).definition === 'power_source' &&
  paramAmount(n, 'nominal_voltage') !== undefined
const isLoad = (n: Node): boolean => paramAmount(n, 'resistance') !== undefined
const labelOf = (n: Node): string => {
  const d = n.data as { label?: string; definition?: string }
  return d.label ?? d.definition ?? n.id
}

export function StressBench({
  nodes,
  edges,
  baseAmbientC,
  routedGeoms,
  onClose,
}: {
  nodes: Node[]
  edges: Edge[]
  baseAmbientC: number
  routedGeoms?: Map<string, Point[]> | undefined
  onClose: () => void
}): JSX.Element {
  const [mode, setMode] = useState<Mode>('ambient')
  const [componentId, setComponentId] = useState('')
  const [from, setFrom] = useState('-20')
  const [to, setTo] = useState('150')
  const [steps, setSteps] = useState('24')
  const [result, setResult] = useState<{ inputKey: string; sweep: StressResult } | null>(null)

  const userParts = useSyncExternalStore(
    subscribeUserParts,
    getUserPartsSnapshot,
    getUserPartsSnapshot,
  )
  const inputKey = useMemo(
    () => blockAnalysisInputKey(nodes, edges, baseAmbientC, routedGeoms, userParts),
    [nodes, edges, baseAmbientC, routedGeoms, userParts],
  )
  const supplies = useMemo(() => nodes.filter(isSupply), [nodes])
  const loads = useMemo(() => nodes.filter(isLoad), [nodes])

  // Sensible default range + reset the last run when the axis changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only re-defaults on a mode switch
  useEffect(() => {
    setResult(null)
    if (mode === 'ambient') {
      setFrom('-20')
      setTo('150')
    } else if (mode === 'supply') {
      const v = Math.max(...supplies.map((s) => paramAmount(s, 'nominal_voltage') ?? 0), 5)
      setFrom('0')
      setTo(String(Math.round(v * 2)))
    } else {
      const load = loads.find((l) => l.id === componentId) ?? loads[0]
      if (load) setComponentId(load.id)
      const r = load ? (paramAmount(load, 'resistance') ?? 100) : 100
      setFrom(String(r / 2))
      setTo(String(r * 2))
    }
  }, [mode])

  const unit = mode === 'ambient' ? '°C' : mode === 'supply' ? 'V' : 'Ω'
  const axis: StressAxis | null =
    mode === 'ambient'
      ? { kind: 'ambient' }
      : mode === 'supply'
        ? supplies.length > 0
          ? {
              kind: 'param',
              targets: supplies.map((s) => ({ nodeId: s.id, param: 'nominal_voltage' })),
            }
          : null
        : // guard against a stale id (the chosen component was deleted): disable Sweep rather than
          // silently solving the unchanged circuit
          componentId && loads.some((l) => l.id === componentId)
          ? { kind: 'param', targets: [{ nodeId: componentId, param: 'resistance' }] }
          : null

  const stepCount = Number(steps)
  const problem = (): string | undefined => {
    if (!axis)
      return mode === 'supply' ? 'Add a voltage source to sweep.' : 'Select a resistor to sweep.'
    if (inputKey === null)
      return 'The circuit could not be read. Check the parts and ambient temperature.'
    if (!from || !to || !Number.isFinite(Number(to) - Number(from)))
      return 'Enter both ends of the sweep range.'
    if (!Number.isInteger(stepCount) || stepCount < 2 || stepCount > MAX_STRESS_STEPS)
      return `Enter a whole number of steps from 2 to ${MAX_STRESS_STEPS}.`
    return undefined
  }
  const disabledReason = problem()
  const run = () => {
    if (disabledReason || !axis || inputKey === null) return
    setResult({
      inputKey,
      sweep: runStressSweep(
        nodes,
        edges,
        axis,
        Number(from),
        Number(to),
        stepCount,
        baseAmbientC,
        routedGeoms,
      ),
    })
  }

  const fmt = (v: number | null): string =>
    v === null ? '—' : `${Number(v.toPrecision(5))}${unit}`

  return (
    <div
      style={{
        position: 'absolute',
        top: 16,
        bottom: 16,
        right: 16,
        width: 660,
        maxWidth: 'calc(100% - 32px)',
        boxSizing: 'border-box',
        display: 'flex',
        flexDirection: 'column',
        background: 'var(--surfacePanel)',
        border: '1px solid var(--borderStrong)',
        borderRadius: 8,
        zIndex: 60,
        boxShadow: '0 8px 30px rgba(0,0,0,0.45)',
        overflow: 'hidden',
      }}
    >
      <header
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '8px 12px',
          borderBottom: '1px solid var(--borderSubtle)',
          color: 'var(--textBright)',
          fontSize: 13,
          fontWeight: 600,
        }}
      >
        <span>Stress bench</span>
        <HelpTip helpId="stress.close">
          <button
            type="button"
            onClick={onClose}
            aria-label="Close stress"
            style={{
              background: 'transparent',
              border: 0,
              color: 'var(--textSoft)',
              cursor: 'pointer',
              fontSize: 16,
            }}
          >
            ×
          </button>
        </HelpTip>
      </header>

      <div
        style={{
          padding: 12,
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
          overflow: 'auto',
          minHeight: 0,
        }}
      >
        {/* axis picker */}
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {(['ambient', 'supply', 'component'] as Mode[]).map((m) => {
            const disabled =
              (m === 'supply' && supplies.length === 0) || (m === 'component' && loads.length === 0)
            const label = m === 'ambient' ? 'Ambient °C' : m === 'supply' ? 'Supply V' : 'Component'
            const helpId =
              m === 'ambient'
                ? 'stress.ambient'
                : m === 'supply'
                  ? 'stress.supply'
                  : 'stress.component'
            const whyOff =
              m === 'supply' && supplies.length === 0
                ? 'This sheet has no voltage source to sweep.'
                : m === 'component' && loads.length === 0
                  ? 'This sheet has no resistor to sweep.'
                  : undefined
            return (
              <HelpTip key={m} helpId={helpId} detail={whyOff}>
                <button
                  type="button"
                  aria-pressed={mode === m}
                  disabled={disabled}
                  onClick={() => setMode(m)}
                  style={{
                    padding: '5px 12px',
                    borderRadius: 6,
                    border: '1px solid var(--borderStrong)',
                    background: mode === m ? 'var(--accentBlueDeep)' : 'var(--surfaceRaised)',
                    color: disabled
                      ? 'var(--textFaint)'
                      : mode === m
                        ? 'var(--white)'
                        : 'var(--textPrimary)',
                    cursor: disabled ? 'default' : 'pointer',
                    fontSize: 12,
                  }}
                >
                  {label}
                </button>
              </HelpTip>
            )
          })}
          {mode === 'component' && loads.length > 0 && (
            <select
              aria-label="Resistor to sweep"
              value={axis ? componentId : ''}
              onChange={(e) => {
                setComponentId(e.target.value)
                setResult(null) // a stale result for the old component would be misleading
              }}
              style={{
                background: 'var(--surfaceInput)',
                color: 'var(--textPrimary)',
                border: '1px solid var(--borderStrong)',
                borderRadius: 6,
                padding: '4px 8px',
                fontSize: 12,
              }}
            >
              {!axis && (
                <option value="" disabled>
                  Select a resistor
                </option>
              )}
              {loads.map((l) => (
                <option key={l.id} value={l.id}>
                  {labelOf(l)} (resistance)
                </option>
              ))}
            </select>
          )}
        </div>

        {/* range */}
        <div
          style={{
            display: 'flex',
            gap: 10,
            alignItems: 'center',
            flexWrap: 'wrap',
            fontSize: 12,
            color: 'var(--textSoft)',
          }}
        >
          {(
            [
              ['from', from, setFrom],
              ['to', to, setTo],
              ['steps', steps, setSteps],
            ] as const
          ).map(([name, val, set]) => (
            <label key={name}>
              {name}{' '}
              <input
                type="number"
                value={val}
                min={name === 'steps' ? 2 : undefined}
                max={name === 'steps' ? MAX_STRESS_STEPS : undefined}
                step={name === 'steps' ? 1 : 'any'}
                onChange={(e) => {
                  set(e.target.value)
                  setResult(null)
                }}
                style={{
                  width: 64,
                  background: 'var(--surfaceInput)',
                  color: 'var(--textPrimary)',
                  border: '1px solid var(--borderStrong)',
                  borderRadius: 6,
                  padding: '4px 6px',
                  fontSize: 12,
                }}
              />
              {name !== 'steps' ? unit : ''}
            </label>
          ))}
          <HelpTip helpId="stress.sweep" detail={disabledReason}>
            <button
              type="button"
              onClick={run}
              disabled={Boolean(disabledReason)}
              style={{
                padding: '6px 14px',
                borderRadius: 6,
                border: '1px solid var(--borderStrong)',
                background: disabledReason ? 'var(--surfaceRaised)' : 'var(--accentBlueDeep)',
                color: disabledReason ? 'var(--textFaint)' : 'var(--white)',
                cursor: disabledReason ? 'default' : 'pointer',
                fontSize: 12,
                fontWeight: 600,
              }}
            >
              ▸ Sweep
            </button>
          </HelpTip>
        </div>

        <div role="status">
          {disabledReason ? (
            <span style={{ color: 'var(--statusWarn)', fontSize: 12 }}>{disabledReason}</span>
          ) : result && result.inputKey !== inputKey ? (
            <span style={{ color: 'var(--statusWarn)', fontSize: 12 }}>
              The circuit changed. Run the sweep again to update the results.
            </span>
          ) : (
            result && <StressResults result={result.sweep} fmt={fmt} />
          )}
        </div>
      </div>
    </div>
  )
}

function StressResults({
  result,
  fmt,
}: {
  result: StressResult
  fmt: (v: number | null) => string
}): JSX.Element {
  if (result.warning) {
    return <div style={{ fontSize: 12, color: 'var(--statusWarn)' }}>{result.warning}</div>
  }
  const lo = result.values[0] ?? 0
  const hi = result.values[result.values.length - 1] ?? 0
  const unchecked = result.points.filter((point) => !point.converged)
  const reasons = [...new Set(unchecked.map((point) => point.reason))]
  const complete = unchecked.length === 0
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={{ fontSize: 12, color: 'var(--textSoft)' }}>
        {fmt(lo)} to {fmt(hi)} · {result.points.length - unchecked.length} of {result.points.length}{' '}
        points checked · {result.totalParts} parts with readings
      </div>
      {reasons.map((reason) => (
        <div key={reason} style={{ fontSize: 12, color: 'var(--statusWarn)' }}>
          ⚠ {reason}
        </div>
      ))}
      {complete && result.failingParts.length === 0 ? (
        <div style={{ color: 'var(--statusOk)', fontSize: 12 }}>
          ✓ No rated limit was exceeded at the sampled points.
        </div>
      ) : result.failingParts.length > 0 && unchecked.length < result.points.length ? (
        <div style={{ fontSize: 12, color: 'var(--textBright)' }}>
          {result.safeWindow ? (
            <>
              Longest checked range within limits{' '}
              <strong style={{ color: 'var(--statusOk)' }}>
                {fmt(result.safeWindow.from)} to {fmt(result.safeWindow.to)}
              </strong>
            </>
          ) : (
            <strong style={{ color: 'var(--statusDanger)' }}>
              A limit was exceeded at every checked point.
            </strong>
          )}
        </div>
      ) : null}

      {/* per failing part: a safe(green)/fail(red) bar across the swept axis + the reason */}
      {result.failingParts.map((p) => (
        <div key={p.partId} style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
            <span style={{ color: 'var(--textBright)', fontWeight: 600 }}>{p.label}</span>
            <span style={{ color: 'var(--statusDanger)' }}>
              First failure at {fmt(p.firstFailValue)} · worst {p.worstNote}
            </span>
          </div>
          <div
            style={{
              display: 'flex',
              height: 14,
              borderRadius: 3,
              overflow: 'hidden',
              border: '1px solid var(--borderStrong)',
            }}
          >
            {result.points.map((pt, i) => {
              const failure = pt.failures.find((f) => f.partId === p.partId)
              return (
                <HelpTip
                  // biome-ignore lint/suspicious/noArrayIndexKey: sweep values can repeat (from === to)
                  key={i}
                  helpId="stress.point"
                  name={fmt(pt.value)}
                  detail={
                    failure?.note ?? pt.reason ?? 'This part stayed within its checked limits.'
                  }
                >
                  <div
                    style={{
                      flex: 1,
                      background: failure
                        ? 'var(--statusDanger)'
                        : !pt.converged
                          ? 'var(--statusWarn)'
                          : 'var(--statusOk)',
                    }}
                  />
                </HelpTip>
              )
            })}
          </div>
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              fontSize: 10,
              color: 'var(--textFaint)',
            }}
          >
            <span>{fmt(lo)}</span>
            <span>
              {p.safeFrom === null
                ? 'No checked point within limits'
                : `Within limits ${fmt(p.safeFrom)} to ${fmt(p.safeTo)}`}
            </span>
            <span>{fmt(hi)}</span>
          </div>
        </div>
      ))}

      <div style={{ fontSize: 11, color: 'var(--textFaint)', lineHeight: 1.5 }}>
        Only declared ratings can be checked. Values between samples are untested.
        {!complete && ' Unchecked points are excluded from all ranges.'}
      </div>
    </div>
  )
}
