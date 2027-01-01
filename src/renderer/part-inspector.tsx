import { type CSSProperties, useEffect, useRef, useState } from 'react'
import { acLossParameters } from '../ac-analysis.ts'
import { BoardPackagePicker } from './board-package-picker.tsx'
import { boardPartOfNode } from './board-parts.ts'
import { footprintOptions } from './footprint-assignment.ts'
import { FootprintView } from './footprint-view.tsx'
import {
  defaultParameters,
  defaultProvenance,
  type Parameters,
  type SourceWaveform,
  sourceTerminalCount,
  sourceWaveform,
} from './part-defaults.ts'
import type { PartReading } from './part-readings.ts'
import { boardPackage } from './pcb-board.ts'
import type { PlacedPadEdit } from './placement-pad-edit.ts'
import { THEME } from './theme.ts'
import { HelpTip } from './tooltip.tsx'
import { formatEng } from './units.ts'
import { isUserFootprint } from './user-footprints.ts'
import { getUserPart } from './user-parts.ts'
import { ratingFor } from './worst-case.ts'

/**
 * Properties inspector (Sprint 19). For the selected part it shows:
 *  - LIVE READINGS — current through / voltage across / power, each against its
 *    rating where one applies (e.g. "14.9 mA · 74% of 20 mA"). Real solved data.
 *  - EDITABLE VALUES — scalar params as number fields (edit → live re-solve), a
 *    switch's state as a dropdown, an LED color picker, and material refs as a
 *    dropdown of catalog materials.
 *  - PROVENANCE — the cited source behind a value, shown while it's the default.
 */

type ScalarValue = { kind: 'scalar'; amount: number; unit: string }

function asScalar(value: unknown): ScalarValue | null {
  if (typeof value !== 'object' || value === null) return null
  const v = value as Record<string, unknown>
  if (v.kind !== 'scalar' || typeof v.amount !== 'number' || typeof v.unit !== 'string') return null
  return { kind: 'scalar', amount: v.amount, unit: v.unit }
}

const amountOf = (parameters: Parameters | undefined, key: string): number | undefined =>
  asScalar(parameters?.[key]?.value)?.amount

/**
 * Params that can legitimately be ≤ 0, so editing them must NOT clamp the sign: a tempco
 * (NTC is negative), a FET threshold (PMOS is negative), a source EMF (a user may type a
 * negative to reverse it), a generator's drive speed (spin the shaft backward and EMF, current
 * and every field direction reverse with it — the dynamo demo), and any temperature in °C
 * (sub-zero is real). Every other edited value is a physical magnitude, so `paramMin` floors it
 * at 0 — the inspector won't commit a negative resistance / capacitance / current. Zero is left
 * to the solver (a degenerate 0 reads as open, not a crash); 0 Hz / 0 V AC are legitimate anyway.
 */
const SIGNED_PARAM_KEYS = new Set([
  'temperature_coefficient',
  'threshold_voltage',
  'nominal_voltage',
  'drive_speed',
])
export function paramMin(key: string, unit: string): number | undefined {
  if (SIGNED_PARAM_KEYS.has(key)) return undefined
  if (unit === 'celsius' || unit === 'degC') return undefined
  return 0
}

const humanize = (key: string): string =>
  key.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase())

/**
 * The unit + one-line meaning of each parameter a part can carry its AC loss through. The parameter LIST comes
 * from the AC engine (acLossParameters), so this cannot offer a value the engine does not read; only the unit
 * to seed a fresh field with, and the hint that explains it, live here.
 */
const AC_LOSS_PARAMETER_FIELDS: Record<string, { unit: string; hint: string }> = {
  esr: { unit: 'ohm', hint: 'equivalent series resistance — the capacitor as ESR − j/(ωC)' },
  dissipation_factor: {
    unit: 'dimensionless',
    hint: 'loss angle tan δ — the same loss as a ratio (ESR = tanδ/ωC)',
  },
  winding_resistance: { unit: 'ohm', hint: "the coil wire's own DC resistance (datasheet DCR)" },
  primary_resistance: { unit: 'ohm', hint: 'primary winding copper resistance' },
  secondary_resistance: { unit: 'ohm', hint: 'secondary winding copper resistance' },
  core_loss_resistance: { unit: 'ohm', hint: 'iron loss, as a resistance across the primary' },
  series_resistance: { unit: 'ohm/meter', hint: "the line conductor's resistance per metre" },
  shunt_conductance: { unit: 'siemens/meter', hint: 'dielectric leakage per metre' },
  loss_tangent: { unit: 'dimensionless', hint: 'dielectric loss tangent (G = ωC·tanδ)' },
}

/**
 * The AC loss parameters this part could declare but does not carry at all. Until now a value absent from the
 * dropped part's defaults could not be added from anywhere in the app, so a capacitor's ESR was unreachable and
 * "every capacitor is lossless at AC" stayed true no matter what the engine could read.
 */
function addableAcLossParameters(definition: string, parameters: Parameters | undefined): string[] {
  return acLossParameters(definition).filter(
    (key) => parameters?.[key] === undefined && AC_LOSS_PARAMETER_FIELDS[key] !== undefined,
  )
}

const stepButton = (disabled: boolean): CSSProperties => ({
  width: 20,
  height: 20,
  borderRadius: 4,
  border: `1px solid ${THEME.borderSubtle}`,
  background: THEME.surfaceRaised,
  color: disabled ? THEME.textFaint : THEME.textPrimary,
  cursor: disabled ? 'default' : 'pointer',
  fontSize: 12,
  lineHeight: 1,
})

const LED_DEFINITIONS = new Set(['led', 'led_uv_algan'])
/** Enum parameters editable as dropdowns — one entry per enum a shipped part exposes (the
 *  bespoke design_mode / state selects predate this map and stay as they are). Exported so a
 *  test can pin that every shipped enum parameter actually has an editor. */
export const ENUM_PARAM_OPTIONS: Record<string, { value: string; label: string }[]> = {
  stator_connection: [
    { value: 'wye', label: 'wye (star point on the neutral)' },
    { value: 'delta', label: 'delta (~3× starting torque + current)' },
  ],
}
const MATERIAL_REF_KEYS = new Set([
  'resistive_material',
  'n_side',
  'p_side',
  'contact_material',
  'body_region',
  'source_drain_regions',
  'gate_dielectric',
])

/** Motor "design it" depth: the lumped values that DERIVE in design mode (so they are
 *  hidden then), and the design inputs that only apply in design mode (hidden in block). */
const MOTOR_BLOCK_ONLY = new Set(['armature_resistance', 'motor_constant', 'rotor_inertia'])
const MOTOR_DESIGN_ONLY = new Set([
  'winding_turns',
  'wire_gauge',
  'magnet_remanence',
  'core_relative_permeability',
  'magnet_length',
  'air_gap',
  'rotor_diameter',
  'stack_length',
  'rotor_density',
])

/**
 * LED emission-color presets. Picking one sets a CONSISTENT real LED — the
 * peak_wavelength (glow color), the semiconductor it would actually be made of,
 * AND that material's typical forward voltage — so the chemistry backs the color
 * (a blue LED is InGaN at ~3 V, not red AlGaInP at 2 V). Forward-voltage ranges
 * from the LED definition (AlGaInP red ~2 V; InGaN green/blue ~3.0–3.2 V; AlGaN
 * UV ~3.4 V). `material` is the base id; n_side/p_side append _n_type/_p_type.
 */
const LED_COLORS: {
  label: string
  nm: number
  css: string
  forwardVoltage: number
  material: string
}[] = [
  {
    label: 'Red',
    nm: 640,
    css: 'rgb(255, 40, 0)',
    forwardVoltage: 2.0,
    material: 'aluminum_gallium_indium_phosphide',
  },
  {
    label: 'Green',
    nm: 530,
    css: 'rgb(70, 220, 0)',
    forwardVoltage: 3.2,
    material: 'indium_gallium_nitride',
  },
  {
    label: 'Blue',
    nm: 470,
    css: 'rgb(0, 140, 255)',
    forwardVoltage: 3.0,
    material: 'indium_gallium_nitride',
  },
  {
    label: 'UV',
    nm: 340,
    css: 'rgb(120, 70, 210)',
    forwardVoltage: 3.4,
    material: 'aluminum_gallium_nitride',
  },
]

/**
 * Source-type presets (S19-v3-38; AC types S19-v3-45). A Source is the circuit's
 * push; picking a type sets a CONSISTENT, real source — nominal (DC) voltage,
 * internal resistance, AND the AC component V(t) = DC + A·sin(2πft). The battery
 * / adapter types are pure DC (amplitude 0); the AC types drive the transient
 * solver (a signal generator, or a microphone modeled the standard way — as a
 * small AC source behind its capsule impedance). One cited spec per type.
 */
const SOURCE_TYPES: {
  label: string
  voltage: number
  internalResistance: number
  acAmplitude: number
  frequency: number
  /** 'square' = clock shape; absent = sine (the default for AC presets). */
  waveform?: 'sine' | 'square'
  source: string
}[] = [
  {
    label: '9 V battery',
    voltage: 9,
    internalResistance: 1,
    acAmplitude: 0,
    frequency: 0,
    source: 'ANSI/IEC 60086-2 — 9 V 6LR61 (PP3); ~1 Ω fresh',
  },
  {
    label: 'AA battery (1.5 V)',
    voltage: 1.5,
    internalResistance: 0.15,
    acAmplitude: 0,
    frequency: 0,
    source: 'IEC LR6 AA alkaline; ~0.15 Ω fresh',
  },
  {
    label: 'Coin cell (3 V)',
    voltage: 3,
    internalResistance: 10,
    acAmplitude: 0,
    frequency: 0,
    source: 'CR2032 Li coin; ~10 Ω (high internal R)',
  },
  {
    label: 'USB adapter (5 V)',
    voltage: 5,
    internalResistance: 0.5,
    acAmplitude: 0,
    frequency: 0,
    source: 'USB 5 V wall adapter (DC out); ~0.5 Ω w/ cable',
  },
  {
    label: '12 V adapter',
    voltage: 12,
    internalResistance: 0.5,
    acAmplitude: 0,
    frequency: 0,
    source: '12 V DC barrel-jack adapter; ~0.5 Ω regulated',
  },
  {
    label: 'US outlet (120 V, 60 Hz)',
    voltage: 0,
    internalResistance: 0.4,
    acAmplitude: 169.7,
    frequency: 60,
    source: 'ANSI C84.1 — 120 V rms / 60 Hz US single-phase; peak = 120·√2 ≈ 170 V; ~0.4 Ω branch',
  },
  {
    label: 'US 240 V (split-phase)',
    voltage: 0,
    internalResistance: 0.4,
    acAmplitude: 339.4,
    frequency: 60,
    source:
      'ANSI C84.1 — 240 V rms leg-to-leg / 60 Hz (the US split-phase large-appliance service)',
  },
  {
    label: 'AC signal (1 kHz)',
    voltage: 0,
    internalResistance: 50,
    acAmplitude: 5,
    frequency: 1000,
    source: 'function-generator class: 5 V peak sine at 1 kHz, 50 Ω output',
  },
  {
    label: 'Clock (5 V square, 1 kHz)',
    voltage: 2.5,
    internalResistance: 50,
    acAmplitude: 2.5,
    frequency: 1000,
    waveform: 'square',
    source: 'function-generator class: 0–5 V square clock (offset 2.5 V ± 2.5 V), 50 Ω output',
  },
  {
    label: 'Mic signal',
    voltage: 0,
    internalResistance: 2200,
    acAmplitude: 0.01,
    frequency: 1000,
    source: 'electret capsule class: ~10 mV peak at 1 kHz, ~2.2 kΩ source impedance',
  },
]

/** A source's waveform parameter ('sine' when absent — the solver's default). */
function currentWaveform(parameters: Parameters | undefined): SourceWaveform {
  return sourceWaveform(parameters)
}

/** The preset matching the current DC + AC values + waveform (else null = Custom). */
function currentSourceType(parameters: Parameters | undefined) {
  const v = amountOf(parameters, 'nominal_voltage')
  const ac = amountOf(parameters, 'ac_amplitude') ?? 0
  const f = amountOf(parameters, 'frequency') ?? 0
  const w = currentWaveform(parameters)
  return (
    SOURCE_TYPES.find(
      (t) =>
        t.voltage === v &&
        t.acAmplitude === ac &&
        t.frequency === f &&
        (t.waveform ?? 'sine') === w,
    ) ?? null
  )
}

function isDefaultValue(definition: string, key: string, scalar: ScalarValue): boolean {
  const def = asScalar(defaultParameters(definition)[key]?.value)
  return def !== null && def.amount === scalar.amount && def.unit === scalar.unit
}

export type SelectedPart = {
  id: string
  definition: string
  parameters: Parameters | undefined
  /** The chosen board package (footprint id); absent ⇒ the part's default footprint. */
  footprintId?: string
}

export type PartInspectorProps = {
  selected: SelectedPart | null
  reading: PartReading | undefined
  materials: string[]
  /**
   * Valid material ids per role key (e.g. n_side → direct-bandgap semiconductors).
   * A dropdown falls back to all `materials` when its role isn't listed.
   */
  validMaterials: Record<string, string[]>
  /** Set a scalar value; pass `unit` to allow CREATING the parameter when absent. */
  onParam: (key: string, amount: number, unit?: string) => void
  onEnum: (key: string, value: string) => void
  /** Choose a board package, or restore this part's default by clearing its assignment. */
  onFootprint: (footprintId: string | undefined) => void
  onNewFootprint?: () => void
  /**
   * Edit the footprint this part is already placing, when that footprint is user-owned.
   * Absent, or a built-in / provisional land, ⇒ no edit button (those are not rewritten from here).
   */
  onEditOwnedFootprint?: () => void
  /**
   * Re-derive a user-owned footprint from this part's board placement (placement-footprint.ts):
   * the placed copper / body inverted into a package that re-places on the same spot. Absent ⇒ no
   * button (the part is not on the board, or sits on a provisional land, which stays labeled).
   */
  onFootprintFromPlacement?: () => void
  /** The last re-derive's outcome or named refusal, shown under the button. */
  placementFootprintNote?: string | undefined
  /**
   * Board-side per-pad editing (placement-pad-edit.ts): this placement's pads as the board shows them
   * (board mm). Absent ⇒ no pad editor (the part is not on the board).
   */
  boardPads?: BoardPadRow[] | undefined
  /** The pad picked for editing — on the board by click, or from the list here. */
  pickedPadId?: string | undefined
  onPickPad?: (padId: string) => void
  /** The named refusal that applies before any pad moves (built-in / provisional / role-sensitive). */
  padEditBlocked?: string | undefined
  /** Apply one pad edit (board mm) to the placement's user-owned footprint. */
  onEditPad?: (edit: PlacedPadEdit) => void
  /** The last pad edit's outcome or named refusal. */
  padEditNote?: string | undefined
  /**
   * Change a material ref. Distinct from onEnum so the App can react physically —
   * e.g. an LED's n_side re-derives its color + forward voltage from the chosen
   * semiconductor's bandgap. The curated color picker stays on onEnum.
   */
  onMaterial: (key: string, value: string) => void
  /** Recompute a resistor's R = ρL/A from its material + geometry (the "Derive R" button). */
  onDeriveResistance: () => void
  /** The board-wide ambient (°C) a part inherits when it sets no ambient_temperature of its own. */
  projectAmbientC: number
  /** A CRT's spot positions over the scope's transient run (screen fractions, −1..1) — the live
   *  trace. Present once the scope has run; absent → the inspector shows the single DC spot. */
  spotTrace?: { points: { x: number; y: number }[]; brightness: number } | undefined
  /** For a custom part built from an internal circuit: how it currently simulates — the fast 0/1
   *  logic engine (its internals are gates-only) or the transistor-level solve. */
  moduleFidelity?: 'transistor' | 'logic'
  /** Present only for internal-circuit custom parts — pick how the module simulates (the same
   *  Simulate-as control a circuit block offers). Absent ⇒ the section isn't shown. */
  onModuleFidelity?: (f: 'transistor' | 'logic') => void
}

const row: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 8,
  fontSize: 11,
  margin: '4px 0',
}
const field: CSSProperties = {
  background: THEME.surfaceInput,
  border: `1px solid ${THEME.borderStrong}`,
  color: THEME.textPrimary,
  borderRadius: 3,
  padding: '2px 4px',
  fontSize: 11,
}
const sectionLabel: CSSProperties = {
  fontSize: 9,
  textTransform: 'uppercase',
  letterSpacing: 0.5,
  color: THEME.textFaint,
  marginTop: 8,
  marginBottom: 2,
}
const sourceNote: CSSProperties = {
  fontSize: 9,
  color: THEME.textFaint,
  margin: '-2px 0 4px',
  fontStyle: 'italic',
}
const deriveButton: CSSProperties = {
  marginTop: 6,
  width: '100%',
  background: THEME.surfaceInput,
  border: `1px solid ${THEME.borderStrong}`,
  color: THEME.textSoft,
  borderRadius: 3,
  padding: '3px 4px',
  fontSize: 10,
  cursor: 'pointer',
}

/**
 * A scalar value field. Uncontrolled so the user can type freely (a controlled
 * number input fights mid-edit states like "0." or an emptied field), but an
 * effect refreshes the shown value when it changes from OUTSIDE this field — a
 * Source-type pick, an LED color preset, the Derive-R button — by writing the DOM
 * value only while the field is NOT focused, so it never overrides live typing.
 */
function ScalarField({
  value,
  unit,
  onCommit,
  min,
}: {
  value: number
  unit: string
  onCommit: (next: number) => void
  min?: number | undefined
}) {
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const el = ref.current
    if (el !== null && document.activeElement !== el) el.value = String(value)
  }, [value])
  return (
    <span style={{ whiteSpace: 'nowrap' }}>
      <input
        ref={ref}
        type="number"
        defaultValue={value}
        {...(min !== undefined ? { min } : {})}
        onChange={(event) => {
          const next = event.target.valueAsNumber
          // Reject NaN (empty field) and an out-of-range sign (a negative magnitude); the
          // model keeps its last valid value, the same honest refusal as the NaN guard.
          if (Number.isFinite(next) && (min === undefined || next >= min)) onCommit(next)
        }}
        className="nodrag"
        style={{ ...field, width: 58, marginRight: 4 }}
      />
      <span style={{ color: THEME.textMuted, fontSize: 10 }}>{unit}</span>
    </span>
  )
}

/** One placed pad as the board shows it (board mm, board axes). */
export type BoardPadRow = { id: string; x: number; y: number; w: number; h: number }

const PAD_FIELDS = ['x', 'y', 'w', 'h'] as const

/**
 * Board pads — edit one placed pad's centre / size (board mm) or turn it a quarter turn. The edit is
 * written into the placement's user-owned footprint; a built-in / provisional / role-sensitive land
 * shows its named refusal instead of the fields.
 */
function BoardPadEditor({
  pads,
  pickedPadId,
  onPick,
  blocked,
  onEdit,
  note,
}: {
  pads: BoardPadRow[]
  pickedPadId: string | undefined
  onPick: ((padId: string) => void) | undefined
  blocked: string | undefined
  onEdit: ((edit: PlacedPadEdit) => void) | undefined
  note: string | undefined
}) {
  const pad = pads.find((p) => p.id === pickedPadId) ?? pads[0]
  if (pad === undefined) return null
  return (
    <>
      <div style={sectionLabel}>Board pads</div>
      {blocked !== undefined ? (
        <div style={sourceNote}>{blocked}</div>
      ) : (
        <>
          <HelpTip helpId="inspector.pad">
            <select
              value={pad.id}
              onChange={(e) => onPick?.(e.target.value)}
              className="nodrag"
              aria-label="Pad"
              style={{ ...field, width: '100%', marginBottom: 4 }}
            >
              {pads.map((p) => (
                <option key={p.id} value={p.id}>
                  Pad {p.id}
                </option>
              ))}
            </select>
          </HelpTip>
          {/* Keyed on the pad's board geometry: a board pick or an applied edit refreshes the fields. */}
          <PadFields
            key={`${pad.id}:${pad.x},${pad.y},${pad.w},${pad.h}`}
            pad={pad}
            onEdit={onEdit}
          />
        </>
      )}
      {note !== undefined ? <div style={sourceNote}>{note}</div> : null}
    </>
  )
}

function PadFields({
  pad,
  onEdit,
}: {
  pad: BoardPadRow
  onEdit: ((edit: PlacedPadEdit) => void) | undefined
}) {
  const [draft, setDraft] = useState(() => ({
    x: String(pad.x),
    y: String(pad.y),
    w: String(pad.w),
    h: String(pad.h),
  }))
  const parsed = PAD_FIELDS.map((k) => Number(draft[k]))
  const valid = PAD_FIELDS.every((k) => draft[k].trim() !== '') && parsed.every(Number.isFinite)
  return (
    <>
      <div style={{ display: 'grid', gridTemplateColumns: 'auto 1fr auto 1fr', gap: 3 }}>
        {PAD_FIELDS.map((k) => (
          <label key={k} style={{ display: 'contents' }}>
            <span style={{ fontSize: 10, color: THEME.textMuted, alignSelf: 'center' }}>
              {k.toUpperCase()}
            </span>
            <input
              type="number"
              step={0.05}
              value={draft[k]}
              onChange={(e) => setDraft((d) => ({ ...d, [k]: e.target.value }))}
              className="nodrag"
              style={{ ...field, width: '100%', minWidth: 0 }}
              aria-label={`Pad ${pad.id} ${k} (mm)`}
            />
          </label>
        ))}
      </div>
      <div style={{ display: 'flex', gap: 3, marginTop: 4 }}>
        <HelpTip
          helpId="inspector.applyPad"
          detail={!valid ? 'The centre and the size need real numbers.' : undefined}
        >
          <button
            type="button"
            className="nodrag"
            disabled={!valid || onEdit === undefined}
            style={{ ...deriveButton, marginTop: 0, flex: 1 }}
            onClick={() => {
              const [x, y, w, h] = parsed as [number, number, number, number]
              onEdit?.({ padId: pad.id, x, y, w, h })
            }}
          >
            Apply pad
          </button>
        </HelpTip>
        <HelpTip helpId="inspector.turnPad">
          <button
            type="button"
            className="nodrag"
            disabled={onEdit === undefined}
            style={{ ...deriveButton, marginTop: 0, flex: 1 }}
            onClick={() => onEdit?.({ padId: pad.id, quarterTurn: true })}
          >
            Turn 90°
          </button>
        </HelpTip>
      </div>
      <div style={sourceNote}>
        Board mm. Pad edits update the shared library footprint immediately. Project Undo does not
        reverse library edits.
      </div>
    </>
  )
}

export function PartInspector({
  selected,
  reading,
  materials,
  validMaterials,
  onParam,
  onEnum,
  onFootprint,
  onNewFootprint,
  onEditOwnedFootprint,
  onFootprintFromPlacement,
  placementFootprintNote,
  boardPads,
  pickedPadId,
  onPickPad,
  padEditBlocked,
  onEditPad,
  padEditNote,
  onMaterial,
  onDeriveResistance,
  projectAmbientC,
  spotTrace,
  moduleFidelity,
  onModuleFidelity,
}: PartInspectorProps) {
  if (selected === null) {
    return (
      <div style={{ width: 170, fontSize: 11, color: THEME.textMuted }}>
        Select a part to inspect + edit it.
      </div>
    )
  }
  // n_side / p_side aren't shown as editable rows on an LED — its color (and so
  // its real semiconductor) is set by the Color picker below, which keeps both in
  // step. So the LED panel offers Color, not raw material dropdowns.
  const hideMaterialRefs = LED_DEFINITIONS.has(selected.definition)
  // A motor in "design it" mode shows its assembly (iron/magnets/winding) and hides the
  // lumped values those derive; in "block" mode it shows the lumped specs and hides the
  // assembly. Other parts ignore these sets (the keys are motor-only).
  const isMotor = selected.definition === 'dc_motor'
  const motorDesigning = isMotor && selected.parameters?.design_mode?.value === 'design'
  const entries = Object.entries(selected.parameters ?? {}).filter(
    ([key]) =>
      !(hideMaterialRefs && (key === 'n_side' || key === 'p_side')) &&
      // The source's waveform + lead count have dedicated controls above.
      key !== 'waveform' &&
      key !== 'terminal_count' &&
      // incident_illuminance on a light sensor is COMPUTED (ambient + cast), synced
      // from the solve — the user edits ambient_illuminance, not this.
      key !== 'incident_illuminance' &&
      // ambient_temperature has its own override row below (it inherits the board ambient).
      key !== 'ambient_temperature' &&
      !(motorDesigning && MOTOR_BLOCK_ONLY.has(key)) &&
      !(isMotor && !motorDesigning && MOTOR_DESIGN_ONLY.has(key)),
  )
  const ownAmbientC = amountOf(selected.parameters, 'ambient_temperature')
  // Offer a per-part ambient override on parts whose behavior depends on temperature: a θ_JA
  // (self-heats from ambient), a thermistor's Beta law, or a resistor tempco — or one already
  // carrying an explicit ambient. Other parts have no temperature dependence to place.
  const supportsAmbient =
    ownAmbientC !== undefined ||
    amountOf(selected.parameters, 'thermal_resistance_junction_ambient') !== undefined ||
    amountOf(selected.parameters, 'beta_coefficient') !== undefined ||
    amountOf(selected.parameters, 'temperature_coefficient') !== undefined
  // A Source (power_source) gets a type picker that sets a consistent real DC
  // source; the matched preset (by nominal voltage) drives the dropdown + citation.
  const sourceType =
    selected.definition === 'power_source' ? currentSourceType(selected.parameters) : null
  // A resistor carrying a material + geometry can derive R = ρL/A on demand.
  const canDeriveResistance =
    selected.definition === 'resistor' &&
    selected.parameters?.resistive_material !== undefined &&
    selected.parameters?.length !== undefined &&
    selected.parameters?.cross_section_area !== undefined

  const reverseCurrent = (reading?.signedCurrent ?? 0) < 0
  const headroom = (quantity: 'current' | 'power', value: number) => {
    if (quantity === 'current' && reverseCurrent) return null
    const limit = ratingFor(
      { ...selected, kind_ref: 'primitive_device', parameters: selected.parameters ?? {} },
      quantity,
    )
    if (limit === undefined) return null
    const pct = Math.round((value / limit) * 100)
    const limitText = formatEng(limit, quantity === 'current' ? 'A' : 'W')
    return { text: `${pct}% of ${limitText}`, over: value > limit }
  }

  return (
    <div style={{ width: 190, fontFamily: 'system-ui, sans-serif' }}>
      <div style={{ fontSize: 12, color: THEME.textPrimary }}>{selected.id}</div>
      <div style={{ fontSize: 10, color: THEME.textMuted }}>{selected.definition}</div>

      {/* An internal-circuit custom part simulates like the block it was saved from — same Simulate-as
          choice: the fast 0/1 logic engine (gates-only internals default here) or the full transistor
          solve. Only shown for modules (onModuleFidelity present). */}
      {onModuleFidelity !== undefined ? (
        <>
          <div style={sectionLabel}>Simulate as</div>
          <div style={{ display: 'flex', gap: 3, marginBottom: 2 }}>
            {(['transistor', 'logic'] as const).map((f) => (
              <button
                key={f}
                type="button"
                onClick={() => onModuleFidelity(f)}
                style={{
                  ...deriveButton,
                  marginTop: 0,
                  flex: 1,
                  ...(moduleFidelity === f
                    ? {
                        background: THEME.accentBlue,
                        color: THEME.textBright,
                        borderColor: THEME.accentBlue,
                      }
                    : {}),
                }}
              >
                {f === 'transistor' ? 'Transistor' : 'Logic'}
              </button>
            ))}
          </div>
          <div style={sourceNote}>
            Logic = fast 0/1 (gates-only internals default to it). Transistor = the full analog
            solve of the real circuit inside.
          </div>
        </>
      ) : null}

      {/* The physical package this part lands on — the schematic → board join (footprint-assignment.ts),
          with the PICKER to choose among the part's options (0402/0603/0805, SOT-23/TO-92). */}
      {(() => {
        // A custom part with no available land still needs a way to create its first one.
        const part = boardPartOfNode({ id: selected.id, data: selected })
        const picker =
          getUserPart(part.definition) || part.chipPins || part.needsGroundReturn ? (
            <BoardPackagePicker part={part} onAssign={onFootprint} onNew={onNewFootprint} />
          ) : null
        const fp = boardPackage(part)?.footprint
        if (fp === undefined) return picker
        const options = picker ? [] : footprintOptions(selected.definition)
        return (
          <>
            <div style={sectionLabel}>Footprint</div>
            {picker ??
              (options.length > 1 ? (
                <HelpTip helpId="inspector.package">
                  <select
                    value={fp.id}
                    onChange={(e) => onFootprint(e.target.value)}
                    className="nodrag"
                    aria-label="Board package"
                    style={{ ...field, width: '100%', marginBottom: 4 }}
                  >
                    {options.map((o) => (
                      <option key={o.id} value={o.id}>
                        {o.name}
                      </option>
                    ))}
                  </select>
                </HelpTip>
              ) : (
                <div style={{ fontSize: 11, color: THEME.textSoft, marginBottom: 4 }}>
                  {fp.name}
                </div>
              ))}
            {onEditOwnedFootprint !== undefined && isUserFootprint(fp.id) ? (
              <HelpTip helpId="inspector.editFootprint">
                <button
                  type="button"
                  className="nodrag"
                  style={{ ...deriveButton, marginTop: 0, marginBottom: 4 }}
                  onClick={onEditOwnedFootprint}
                >
                  Edit footprint
                </button>
              </HelpTip>
            ) : null}
            {onFootprintFromPlacement !== undefined && fp.provisional !== true ? (
              <HelpTip helpId="inspector.fromPlacement">
                <button
                  type="button"
                  className="nodrag"
                  style={{ ...deriveButton, marginTop: 0, marginBottom: 4 }}
                  onClick={onFootprintFromPlacement}
                >
                  Footprint from placement
                </button>
              </HelpTip>
            ) : null}
            {placementFootprintNote !== undefined ? (
              <div style={sourceNote}>{placementFootprintNote}</div>
            ) : null}
            {boardPads !== undefined ? (
              <BoardPadEditor
                pads={boardPads}
                pickedPadId={pickedPadId}
                onPick={onPickPad}
                blocked={padEditBlocked}
                onEdit={onEditPad}
                note={padEditNote}
              />
            ) : null}
            <FootprintView footprint={fp} pxPerMm={26} />
          </>
        )
      })()}

      {reading ? (
        <>
          <div style={sectionLabel}>Readings</div>
          {reading.current !== undefined
            ? readingRow(
                reverseCurrent ? 'Reverse current' : 'Current',
                formatEng(reading.current, 'A'),
                headroom('current', reading.current),
              )
            : null}
          {reading.voltage !== undefined
            ? readingRow('Voltage', formatEng(reading.voltage, 'V'), null)
            : null}
          {reading.power !== undefined
            ? readingRow('Power', formatEng(reading.power, 'W'), headroom('power', reading.power))
            : null}
          {reading.opticalOutputW !== undefined
            ? readingRow('Optical output', formatEng(reading.opticalOutputW, 'W'), null)
            : null}
          {reading.junctionCapacitanceF !== undefined
            ? readingRow('Junction capacitance', formatEng(reading.junctionCapacitanceF, 'F'), null)
            : null}
          {reading.magnetomotiveForceA !== undefined
            ? readingRow(
                'Magnetomotive force',
                `${formatEng(reading.magnetomotiveForceA, 'A')}·turns`,
                null,
              )
            : null}
          {reading.magneticFluxDensityT !== undefined
            ? readingRow('Magnetic field', formatEng(reading.magneticFluxDensityT, 'T'), null)
            : null}
          {reading.magneticForceN !== undefined
            ? readingRow('Pull force', formatEng(reading.magneticForceN, 'N'), null)
            : null}
          {reading.generatedEmfV !== undefined
            ? readingRow('EMF (no-load)', formatEng(reading.generatedEmfV, 'V'), null)
            : null}
          {reading.frequencyHz !== undefined
            ? readingRow('Frequency', formatEng(reading.frequencyHz, 'Hz'), null)
            : null}
          {reading.emfPeakV !== undefined
            ? readingRow('EMF peak', formatEng(reading.emfPeakV, 'V'), null)
            : null}
          {reading.emfRmsV !== undefined
            ? readingRow('EMF rms', formatEng(reading.emfRmsV, 'V'), null)
            : null}
          {reading.speedRpm !== undefined
            ? readingRow('Speed', `${Math.round(reading.speedRpm)} RPM`, null)
            : null}
          {reading.torqueNm !== undefined
            ? readingRow('Torque', formatEng(reading.torqueNm, 'N·m'), null)
            : null}
          {reading.backEmfV !== undefined
            ? readingRow('Back-EMF', formatEng(reading.backEmfV, 'V'), null)
            : null}
          {reading.mechanicalPowerW !== undefined
            ? readingRow('Shaft power', formatEng(reading.mechanicalPowerW, 'W'), null)
            : null}
          {reading.efficiencyPercent !== undefined
            ? readingRow('Efficiency', `${reading.efficiencyPercent.toFixed(0)}%`, null)
            : null}
          {reading.slipPercent !== undefined
            ? readingRow('Slip', `${reading.slipPercent.toFixed(1)}%`, null)
            : null}
          {reading.startupCurrentA !== undefined
            ? readingRow('Startup current', formatEng(reading.startupCurrentA, 'A'), null)
            : null}
          {reading.powerFactor !== undefined
            ? readingRow('Power factor', reading.powerFactor.toFixed(2), null)
            : null}
          {reading.luminousFluxLm !== undefined
            ? readingRow('Light output', formatEng(reading.luminousFluxLm, 'lm'), null)
            : null}
          {reading.brightnessPercent !== undefined
            ? readingRow('Brightness', `${Math.round(reading.brightnessPercent)}%`, null)
            : null}
          {reading.spotXPercent !== undefined
            ? readingRow('Spot X', `${reading.spotXPercent.toFixed(0)}%`, null)
            : null}
          {reading.spotYPercent !== undefined
            ? readingRow('Spot Y', `${reading.spotYPercent.toFixed(0)}%`, null)
            : null}
          {reading.spotXPercent !== undefined && reading.spotYPercent !== undefined ? (
            <div style={{ margin: '8px 2px' }}>
              <svg width={140} height={108} aria-label="CRT screen — the beam's landing spot">
                <title>CRT screen</title>
                <rect
                  x={1}
                  y={1}
                  width={138}
                  height={106}
                  rx={6}
                  fill={THEME.surfaceDeep}
                  stroke={THEME.borderSubtle}
                />
                <line
                  x1={70}
                  y1={8}
                  x2={70}
                  y2={100}
                  stroke={THEME.borderSubtle}
                  strokeWidth={0.5}
                />
                <line
                  x1={12}
                  y1={54}
                  x2={128}
                  y2={54}
                  stroke={THEME.borderSubtle}
                  strokeWidth={0.5}
                />
                {spotTrace && spotTrace.points.length > 1 ? (
                  <>
                    <polyline
                      points={spotTrace.points
                        .map((p) => `${70 + p.x * 58},${54 - p.y * 46}`)
                        .join(' ')}
                      fill="none"
                      stroke={THEME.accentLime}
                      strokeWidth={1}
                      strokeLinejoin="round"
                      opacity={Math.max(0.2, spotTrace.brightness * 0.7)}
                    />
                    <circle
                      cx={70 + (spotTrace.points.at(-1)?.x ?? 0) * 58}
                      cy={54 - (spotTrace.points.at(-1)?.y ?? 0) * 46}
                      r={3}
                      fill={THEME.accentLime}
                      opacity={Math.max(0.3, spotTrace.brightness)}
                    />
                  </>
                ) : (
                  <circle
                    cx={70 + (reading.spotXPercent / 100) * 58}
                    cy={54 - (reading.spotYPercent / 100) * 46}
                    r={4}
                    fill={THEME.accentLime}
                    opacity={Math.max(0.12, (reading.brightnessPercent ?? 100) / 100)}
                  />
                )}
              </svg>
            </div>
          ) : null}
          {reading.temperatureC !== undefined
            ? readingRow(
                'Temperature',
                `${reading.temperatureC.toFixed(1)} °C`,
                reading.maxTemperatureC !== undefined
                  ? {
                      text: `max ${reading.maxTemperatureC} °C`,
                      over: reading.temperatureC >= reading.maxTemperatureC,
                    }
                  : null,
              )
            : null}
        </>
      ) : null}

      <div style={sectionLabel}>Values</div>
      {supportsAmbient ? (
        <div>
          <div style={row}>
            <span style={{ color: THEME.textSoft }}>Ambient (this part)</span>
            <ScalarField
              value={ownAmbientC ?? projectAmbientC}
              unit="celsius"
              onCommit={(next) => onParam('ambient_temperature', next, 'celsius')}
            />
          </div>
          {ownAmbientC === undefined ? (
            <div style={sourceNote}>
              inherits the board ambient ({projectAmbientC} °C) — set to place THIS part somewhere
              hotter or cooler
            </div>
          ) : null}
        </div>
      ) : null}
      {selected.definition === 'power_source' ? (
        <div>
          <label style={row}>
            <span style={{ color: THEME.textSoft }}>Source type</span>
            <select
              value={sourceType ? sourceType.label : 'custom'}
              onChange={(e) => {
                const picked = SOURCE_TYPES.find((s) => s.label === e.target.value)
                if (picked === undefined) return
                // Set a consistent real source: DC voltage, internal resistance,
                // the AC component (0/0 for the pure-DC battery types, so
                // switching AC → battery turns the wiggle off), and the waveform.
                // Units stated so the params are CREATED on instances that
                // predate them (the loaded anchor battery has no AC entries).
                onParam('nominal_voltage', picked.voltage, 'volt')
                onParam('internal_resistance', picked.internalResistance, 'ohm')
                onParam('ac_amplitude', picked.acAmplitude, 'volt')
                onParam('frequency', picked.frequency, 'hertz')
                onEnum('waveform', picked.waveform ?? 'sine')
              }}
              className="nodrag"
              style={{ ...field, maxWidth: 130 }}
            >
              {sourceType === null ? <option value="custom">Custom</option> : null}
              {SOURCE_TYPES.map((t) => (
                <option key={t.label} value={t.label}>
                  {t.label}
                </option>
              ))}
            </select>
          </label>
          {sourceType ? <div style={sourceNote}>{sourceType.source}</div> : null}
          {(amountOf(selected.parameters, 'ac_amplitude') ?? 0) > 0 ? (
            <label style={row}>
              <span style={{ color: THEME.textSoft }}>Waveform</span>
              <HelpTip helpId="inspector.waveform">
                <select
                  value={currentWaveform(selected.parameters)}
                  onChange={(e) => onEnum('waveform', e.target.value)}
                  className="nodrag"
                  aria-label="Waveform"
                  style={{ ...field, maxWidth: 130 }}
                >
                  <option value="sine">sine ∿</option>
                  <option value="square">square ⊓ (clock)</option>
                  <option value="triangle">triangle ⋀</option>
                  <option value="sawtooth">sawtooth ⋰ (sweep)</option>
                  <option value="staircase">staircase (stepped sweep)</option>
                </select>
              </HelpTip>
            </label>
          ) : null}
          {(() => {
            const leads = sourceTerminalCount(selected.parameters)
            const setLeads = (next: number) =>
              onParam('terminal_count', Math.min(6, Math.max(1, next)), 'count')
            return (
              <div>
                <div style={row}>
                  <HelpTip helpId="inspector.leads">
                    <span style={{ color: THEME.textSoft }}>Leads</span>
                  </HelpTip>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <HelpTip
                      helpId="inspector.fewerLeads"
                      detail={leads <= 1 ? 'A source always has at least one lead.' : undefined}
                    >
                      <button
                        type="button"
                        className="nodrag"
                        aria-label="Fewer leads"
                        onClick={() => setLeads(leads - 1)}
                        disabled={leads <= 1}
                        style={stepButton(leads <= 1)}
                      >
                        −
                      </button>
                    </HelpTip>
                    <span style={{ color: THEME.textPrimary, fontSize: 12, minWidth: 12 }}>
                      {leads}
                    </span>
                    <HelpTip
                      helpId="inspector.moreLeads"
                      detail={
                        leads >= 6 ? 'Six leads is the most this source brings out.' : undefined
                      }
                    >
                      <button
                        type="button"
                        className="nodrag"
                        aria-label="More leads"
                        onClick={() => setLeads(leads + 1)}
                        disabled={leads >= 6}
                        style={stepButton(leads >= 6)}
                      >
                        +
                      </button>
                    </HelpTip>
                  </span>
                </div>
                {leads !== 2 ? (
                  <div style={sourceNote}>
                    {leads === 1
                      ? 'The symbol hides the negative lead. On the PCB, the negative pad needs a copper path to ground.'
                      : `This stack has ${leads - 1} sections of ${
                          amountOf(selected.parameters, 'nominal_voltage') ?? '?'
                        } V each. Tap 1 sits one section below the positive lead.`}
                  </div>
                ) : null}
              </div>
            )
          })()}
        </div>
      ) : null}
      {entries.length === 0 ? (
        <div style={{ fontSize: 11, color: THEME.textMuted }}>No editable values.</div>
      ) : (
        entries.map(([key, param]) => {
          const scalar = asScalar(param.value)
          if (scalar !== null) {
            const source = isDefaultValue(selected.definition, key, scalar)
              ? defaultProvenance(selected.definition, key)
              : undefined
            return (
              <div key={`${selected.id}:${key}`}>
                <div style={row}>
                  <span style={{ color: THEME.textSoft }}>{humanize(key)}</span>
                  <ScalarField
                    value={scalar.amount}
                    unit={scalar.unit}
                    min={paramMin(key, scalar.unit)}
                    onCommit={(next) => onParam(key, next)}
                  />
                </div>
                {source ? <div style={sourceNote}>{source}</div> : null}
              </div>
            )
          }
          if (key === 'design_mode' && typeof param.value === 'string') {
            return (
              <label key={`${selected.id}:${key}`} style={row}>
                <span style={{ color: THEME.textSoft }}>Depth</span>
                <select
                  value={param.value}
                  onChange={(e) => onEnum(key, e.target.value)}
                  className="nodrag"
                  style={field}
                >
                  <option value="block">use as a block</option>
                  <option value="design">design it</option>
                </select>
              </label>
            )
          }
          if (key === 'state' && typeof param.value === 'string') {
            return (
              <label key={`${selected.id}:${key}`} style={row}>
                <span style={{ color: THEME.textSoft }}>{humanize(key)}</span>
                <select
                  value={param.value}
                  onChange={(e) => onEnum(key, e.target.value)}
                  className="nodrag"
                  style={field}
                >
                  <option value="closed">closed</option>
                  <option value="open">open</option>
                </select>
              </label>
            )
          }
          // Object.hasOwn, not `ENUM_PARAM_OPTIONS[key]`: an untrusted param key ('constructor' etc.) from
          // a loaded part returns the inherited Object ctor (not undefined), so the guard below would pass
          // and the enum <select> render garbage. hasOwn only matches a real enum-param.
          const enumOptions = Object.hasOwn(ENUM_PARAM_OPTIONS, key)
            ? ENUM_PARAM_OPTIONS[key]
            : undefined
          if (enumOptions !== undefined && typeof param.value === 'string') {
            return (
              <label key={`${selected.id}:${key}`} style={row}>
                <span style={{ color: THEME.textSoft }}>{humanize(key)}</span>
                <select
                  value={param.value}
                  onChange={(e) => onEnum(key, e.target.value)}
                  className="nodrag"
                  style={{ ...field, maxWidth: 148 }}
                >
                  {enumOptions.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </label>
            )
          }
          if (MATERIAL_REF_KEYS.has(key) && typeof param.value === 'string') {
            const current = param.value
            // Offer only materials valid for this role (e.g. n_side → direct-bandgap
            // semiconductors); fall back to all materials when the role isn't listed.
            const allowed = validMaterials[key]
            const base = allowed && allowed.length > 0 ? allowed : materials
            const options = base.includes(current) ? base : [current, ...base]
            return (
              <label key={`${selected.id}:${key}`} style={row}>
                <span style={{ color: THEME.textSoft }}>{humanize(key)}</span>
                <select
                  value={current}
                  onChange={(e) => onMaterial(key, e.target.value)}
                  className="nodrag"
                  style={{ ...field, maxWidth: 112 }}
                >
                  {options.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              </label>
            )
          }
          if (key === 'net_name') {
            return (
              <label key={`${selected.id}:${key}`} style={row}>
                <span style={{ color: THEME.textSoft }}>Net name</span>
                <input
                  type="text"
                  value={String(param.value ?? '')}
                  onChange={(e) => onEnum('net_name', e.target.value)}
                  className="nodrag"
                  style={{ ...field, maxWidth: 112 }}
                />
              </label>
            )
          }
          // The text note's content — multi-line, edited here like every other part value.
          if (key === 'note_text') {
            return (
              <label key={`${selected.id}:${key}`} style={{ ...row, alignItems: 'flex-start' }}>
                <span style={{ color: THEME.textSoft }}>Text</span>
                <textarea
                  value={String(param.value ?? '')}
                  onChange={(e) => onEnum('note_text', e.target.value)}
                  className="nodrag"
                  rows={4}
                  style={{ ...field, maxWidth: 148, resize: 'vertical', fontFamily: 'inherit' }}
                />
              </label>
            )
          }
          return (
            <div key={`${selected.id}:${key}`} style={row}>
              <span style={{ color: THEME.textSoft }}>{humanize(key)}</span>
              <span style={{ color: THEME.textMuted }}>{String(param.value)}</span>
            </div>
          )
        })
      )}

      {/* DECLARE A LOSS the part does not carry. Seeded at 0 — an empty declaration the user fills in, never a
          plausible-looking number this panel made up. The AC panels keep naming the part until it is real. */}
      {addableAcLossParameters(selected.definition, selected.parameters).length > 0 ? (
        <>
          <div style={sectionLabel}>Declare AC loss</div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 3 }}>
            {addableAcLossParameters(selected.definition, selected.parameters).map((key) => {
              const field = AC_LOSS_PARAMETER_FIELDS[key]
              if (field === undefined) return null
              return (
                <HelpTip
                  key={`add:${key}`}
                  helpId="inspector.addLoss"
                  name={`Add ${humanize(key)}`}
                  detail={`${field.hint}. Starts at 0, for the value on the datasheet.`}
                >
                  <button
                    type="button"
                    onClick={() => onParam(key, 0, field.unit)}
                    className="nodrag"
                    style={{ ...deriveButton, marginTop: 0 }}
                  >
                    + {humanize(key)}
                  </button>
                </HelpTip>
              )
            })}
          </div>
          <div style={sourceNote}>
            Adds the row at 0 for you to type a real value into. Read by the AC analyses (Bode /
            Reflection / S-parameters) only — the DC and transient solvers do not read ESR.
          </div>
        </>
      ) : null}

      {canDeriveResistance ? (
        <HelpTip helpId="inspector.deriveR">
          <button
            type="button"
            onClick={onDeriveResistance}
            className="nodrag"
            style={deriveButton}
          >
            ⟳ Derive R = ρL/A
          </button>
        </HelpTip>
      ) : null}

      {LED_DEFINITIONS.has(selected.definition) ? (
        <div style={row}>
          <span style={{ color: THEME.textSoft }}>Color</span>
          <span style={{ display: 'flex', gap: 4 }}>
            {LED_COLORS.map((c) => (
              <HelpTip
                key={c.nm}
                helpId="inspector.ledColor"
                name={c.label}
                detail={`${c.nm} nm, ${c.forwardVoltage} V, ${c.material.replace(/_/g, ' ')}.`}
              >
                <button
                  type="button"
                  aria-label={c.label}
                  onClick={() => {
                    // Set a consistent real LED: color + semiconductor + its V_F.
                    onParam('peak_wavelength', c.nm)
                    onParam('forward_voltage', c.forwardVoltage)
                    onEnum('n_side', `${c.material}_n_type`)
                    onEnum('p_side', `${c.material}_p_type`)
                  }}
                  className="nodrag"
                  style={{
                    width: 16,
                    height: 16,
                    borderRadius: '50%',
                    background: c.css,
                    border: `1px solid ${THEME.borderStrong}`,
                    cursor: 'pointer',
                    padding: 0,
                  }}
                />
              </HelpTip>
            ))}
          </span>
        </div>
      ) : null}
    </div>
  )
}

/** One Readings row: a value, optionally annotated with rating headroom (green/red). */
function readingRow(label: string, text: string, hr: { text: string; over: boolean } | null) {
  return (
    <div style={row}>
      <span style={{ color: THEME.textSoft }}>{label}</span>
      <span style={{ whiteSpace: 'nowrap', textAlign: 'right' }}>
        <span style={{ color: THEME.textPrimary }}>{text}</span>
        {hr ? (
          <span
            style={{
              color: hr.over ? THEME.statusDanger : THEME.statusOk,
              fontSize: 9,
              marginLeft: 5,
            }}
          >
            {hr.text}
          </span>
        ) : null}
      </span>
    </div>
  )
}
