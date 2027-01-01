import { buildZip, type ZipEntry } from '../zip-store.ts'
import { PROVISIONAL_LAND_NOTE, parseProvisionalFootprintId } from './footprint.ts'
import { terminalHandlesFor } from './footprint-assignment.ts'
import {
  type Board,
  type BoardPart,
  boardPackage,
  boardPadBox,
  footprintByPlacement,
  outlineRing,
  type PadBox,
  placePoint,
  profileBBox,
  type Ratsnest,
  type Recess,
  type UnplacedPart,
  unresolvedFootprintProblem,
} from './pcb-board.ts'
import { inspectBoardCopper } from './pcb-connectivity.ts'
import type { DrcViolation } from './pcb-drc.ts'
import {
  BOARD_OUTLINE_PROVENANCE,
  BOARD_SIZE_PROVENANCE,
  CASTELLATED_EDGE_TO_EDGE_MM,
  CASTELLATED_MIN_DRILL_MM,
  CASTELLATED_PROVENANCE,
  CASTELLATED_RING_MM,
  COMPONENT_EDGE_KEEPOUT_MM,
  COMPONENT_EDGE_KEEPOUT_PROVENANCE,
  CREEPAGE_PROVENANCE,
  DRC_RULES,
  DRILL_ASPECT_RATIO,
  IR_DROP_BUDGET_FRACTION,
  IR_DROP_PROVENANCE,
  MAX_BOARD_MM,
  MAX_DRILL_MM,
  MAX_DRILL_PROVENANCE,
  MIN_BOARD_MM,
  MIN_DRILL_HARD_MM,
  MIN_DRILL_PROVENANCE,
  MIN_SILK_CHAR_HEIGHT_MM,
  minCopperFeatureMm,
  PTH_PAD_ANNULAR_MM,
  PTH_PAD_ANNULAR_PROVENANCE,
  runDrc,
  V_CUT_EDGE_CLEARANCE_MM,
  V_CUT_PROVENANCE,
  VOLTAGE_CLEARANCE_PROVENANCE,
} from './pcb-drc.ts'
import { type GbrjobFileAttr, gerberJobFile } from './pcb-gbrjob.ts'
import {
  boardHasNonPlatedHoles,
  excellonDrill,
  GERBER_CONVENTIONS,
  gerberAttributeField,
  gerberBottomCopper,
  gerberEdgeCuts,
  gerberFabrication,
  gerberInnerCopper,
  gerberMask,
  gerberPaste,
  gerberSilkscreen,
  gerberTopCopper,
  isoWithOffset,
} from './pcb-gerber.ts'
import {
  type BoardRouting,
  DEFAULT_ROUTE_CLASS,
  routableCopperLayers,
  VIA_RULES,
} from './pcb-route.ts'
import {
  COPPER_WEIGHT_MM,
  COPPER_WEIGHT_PROVENANCE,
  defaultStackup,
  FR4_SUBSTRATE,
  IPC2221,
  type Stackup,
  SURFACE_FINISHES,
  traceAmpacity,
  traceImpedance,
  traceResistanceOhm,
  VIA_PLATING_PROVENANCE,
} from './pcb-stackup.ts'
import { SILK_TEXT } from './stroke-font.ts'

/**
 * The manufacturing ZIP — deliverable #2 (CLAUDE.md core principle 1): the archive a user hands a
 * board fab. Assembled entirely by the deterministic engine — the Gerber/drill writers, the DRC
 * results, and the solver's own connectivity — never by AI at runtime; wrong Gerbers cost real
 * money. The ZIP only leaves the app when the board is COMPLETE (everything routed, DRC clean,
 * every wired pin on the board); the validation report inside restates exactly what was checked,
 * against which cited limits, so "why should I trust these files" always has an answer.
 *
 * Contents (flat, the shape fab upload forms expect): Gerbers for every copper layer the
 * stack-up declares (top, each inner layer when copperLayers is 4 or 6, bottom) plus mask,
 * paste, silkscreen and edge cuts + the drill file (KiCad-style names, Protel extensions),
 * bom.csv + placement.csv (the assembly pair, JLCPCB column conventions),
 * board-stackup.txt (the fab-ORDER spec — material / thickness / copper weight / finish, cited),
 * the SPICE netlist, the validation report, and a README naming every file.
 */

export type BomRow = {
  /** The schematic part id — the board's reference designator. */
  reference: string
  definition: string
  /** The part's value as text ('470 Ω', '100 µF') — formatted by the caller, which owns units. */
  value: string
  footprintId: string
}

const csvField = (s: string): string => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s)

// NUL as the BOM grouping separator — the one character that can never appear in a definition,
// value or footprint id, so grouped keys cannot collide. Built with fromCharCode, not a
// backslash-u escape: a raw control byte in source turns the file binary to content search.
const GROUP_SEPARATOR = String.fromCharCode(0)

/** A provisional land keeps its id and says, in the same cell, that it is not a manufacturer package. */
function bomFootprintField(footprintId: string): string {
  return parseProvisionalFootprintId(footprintId) === undefined
    ? footprintId
    : `${footprintId} — ${PROVISIONAL_LAND_NOTE}`
}

/** BOM rows grouped the way an assembler reads them: one line per (part, value, footprint) group.
 *  The Part column carries the definition — a 10 kΩ NTC thermistor and a 10 kΩ resistor share a
 *  Comment and a footprint, and only the part type tells the assembler they are different stock. */
export function buildBomCsv(rows: readonly BomRow[]): string {
  const groups = new Map<
    string,
    { value: string; footprintId: string; definition: string; refs: string[] }
  >()
  for (const row of rows) {
    const key = [row.definition, row.value, row.footprintId].join(GROUP_SEPARATOR)
    const group = groups.get(key)
    if (group) group.refs.push(row.reference)
    else {
      groups.set(key, {
        value: row.value,
        footprintId: row.footprintId,
        definition: row.definition,
        refs: [row.reference],
      })
    }
  }
  const lines = ['Comment,Designator,Footprint,Quantity,Part']
  for (const g of groups.values()) {
    lines.push(
      `${csvField(g.value)},${csvField(g.refs.join(','))},${csvField(bomFootprintField(g.footprintId))},${g.refs.length},${csvField(g.definition)}`,
    )
  }
  return `${lines.join('\n')}\n`
}

const num = (mm: number): string => String(Math.round(mm * 1000) / 1000)

/**
 * The pick-and-place file (JLCPCB CPL columns): each part's BODY CENTRE in the Gerber frame
 * (millimetres, Y up — the same negation the Gerber writer applies, so assembly and copper share
 * one frame), and its rotation in degrees counter-clockwise. The body centre comes from the
 * footprint's fabrication outline — the actual part body — not the footprint origin, which for
 * through-hole parts is pin 1.
 */
export function buildPlacementCsv(board: Board, problems?: string[]): string {
  const lines = ['Designator,Mid X,Mid Y,Layer,Rotation']
  for (const placement of board.placements) {
    const fp = footprintByPlacement(placement)
    if (fp === undefined) {
      // No body centre without geometry. Naming the skip is what stops a pick-and-place file
      // from quietly forgetting a part the board still places.
      problems?.push(unresolvedFootprintProblem(placement))
      continue
    }
    let minX = Number.POSITIVE_INFINITY
    let minY = Number.POSITIVE_INFINITY
    let maxX = Number.NEGATIVE_INFINITY
    let maxY = Number.NEGATIVE_INFINITY
    for (const s of fp.fabrication) {
      for (const p of [s.from, s.to]) {
        minX = Math.min(minX, p.x)
        minY = Math.min(minY, p.y)
        maxX = Math.max(maxX, p.x)
        maxY = Math.max(maxY, p.y)
      }
    }
    const localCentre =
      fp.fabrication.length > 0
        ? { x: (minX + maxX) / 2, y: (minY + maxY) / 2 }
        : { x: fp.courtyard.x + fp.courtyard.w / 2, y: fp.courtyard.y + fp.courtyard.h / 2 }
    const centre = placePoint(placement, localCentre)
    // The board's quarter-turn rotations live in the y-DOWN canvas frame (placePoint's 90° maps
    // (x,y) → (−y, x) there — screen-clockwise). Negating Y for the Gerber frame mirrors the
    // sense: the copper a fab sees is rotated (360 − r)° counter-clockwise. Emitting r raw would
    // tell the pick-and-place machine to turn a SOIC 180° from where its pads actually are
    // (review-caught by tracing pin 1's flash against the CSV on a 90°-rotated part).
    const rotationCcw = (360 - placement.rotation) % 360
    // The Designator is the SHORT board name (R1) — the same one the silkscreen prints, so the
    // assembler's file and the ink on the board can never disagree.
    lines.push(
      `${csvField(placement.designator ?? placement.partId)},${num(centre.x)},${num(-centre.y)},Top,${rotationCcw}`,
    )
  }
  return `${lines.join('\n')}\n`
}

export type FabInputs = {
  board: Board
  /** Original schematic parts, including the declared pin order for chip and block packages. */
  parts?: readonly BoardPart[]
  ratsnest: Ratsnest
  routing: BoardRouting
  drc: readonly DrcViolation[]
  /** Wired pins with no footprint on the board — a nonzero count means the board is incomplete. */
  offBoardPins: number
  /** The parts behind that count, named. Absent on older callers — the count still fails the board. */
  unplacedParts?: readonly UnplacedPart[]
  bomRows: readonly BomRow[]
  /** The circuit as a SPICE netlist (the engine's own serializer, with its own SPICE element
   *  numbering) — an electrical reference alongside the fab files. */
  netlistText: string
  /** Parts the SPICE serializer could not express ('id (definition)' lines) — they exist on the
   *  board (bom.csv / placement.csv) but not in netlist.cir; the report states the omission. */
  netlistUnsupported?: readonly string[]
  /** The board's physical stack-up (substrate, copper weight, finish) — the fab-ORDER spec. Absent
   *  ⇒ the shipped default (2-layer, 1.6 mm FR4, 1 oz copper, HASL). */
  stackup?: Stackup
  /** Controlled-depth recesses (cavity / stepped boards) — a depth-milling spec we don't yet emit. */
  recesses?: readonly Recess[]
  /** Whether trace over-current could be checked: false for a board with no solved currents (a
   *  purely-digital / logic board), so the report discloses the check was NOT run rather than imply a
   *  pass. Absent ⇒ treated as evaluated (an analog board, the common case). */
  overCurrentEvaluated?: boolean
  voltageEvaluated?: boolean
  electricalCheckPending?: string
  connectionProblems?: readonly string[]
  when: Date
}

export type FabReadinessInputs = Omit<FabInputs, 'when' | 'netlistText' | 'netlistUnsupported'>

/** A copper weight as an ounce label (the trade unit) with its µm thickness in parentheses. */
const copperWeightLabel = (w: Stackup['copperWeight']): string => {
  const oz = w === 'half_oz' ? '0.5' : w === 'two_oz' ? '2' : '1'
  return `${oz} oz (${num(COPPER_WEIGHT_MM[w] * 1000)} µm)`
}

/** The fab-ORDER spec — the board-stackup.txt file + the report's BOARD SPEC lines. States the
 *  material, finished thickness, copper weight, layer count and surface finish a fab needs on the
 *  order; without it the fab silently defaults everything. Every line is cited. */
export function buildStackupSpec(stackup: Stackup): string {
  const finish = SURFACE_FINISHES[stackup.surfaceFinish]
  // The trace physics the copper weight sets — computed for the default trace width, so the router's
  // "~1 A" note is backed by a real number, not just prose. DC resistance per 100 mm + the IPC-2221
  // current a trace of that width carries at a 10 °C rise.
  const traceW = DEFAULT_ROUTE_CLASS.traceWidthMm
  const rPer100 = traceResistanceOhm(traceW, 100, stackup.copperWeight, 20)
  const amps = traceAmpacity(traceW, stackup.copperWeight, 10, 'external')
  const z = traceImpedance(stackup, traceW, 'top')
  const zLine =
    z === undefined
      ? []
      : [
          `  Trace impedance: ${num(traceW)} mm over the ${z.referenceLayer} plane ≈ ${Math.round(z.ohms)} Ω single-ended (microstrip, IPC-2141A${z.withinValidity ? '' : ' — outside the formula range, treat as an estimate'})`,
        ]
  return [
    'ChipBlocks board stack-up — the fab-order spec (every value cited)',
    '',
    `  Layers:          ${stackup.copperLayers} copper`,
    `  Finished thickness: ${num(stackup.thicknessMm)} mm`,
    `  Substrate:       FR4 — Dk ${num(FR4_SUBSTRATE.dielectricConstant)}, Df ${num(FR4_SUBSTRATE.lossTangent)}, Tg ~${num(FR4_SUBSTRATE.glassTransitionC)} °C, ${num(FR4_SUBSTRATE.thermalConductivityWmK)} W/m·K`,
    `  Copper weight:   ${copperWeightLabel(stackup.copperWeight)} outer`,
    `  Surface finish:  ${finish.name}${finish.leadFree ? ' (lead-free)' : ''}`,
    `  Default trace:   ${num(traceW)} mm wide → ${num(rPer100 * 1000)} mΩ per 100 mm; carries ~${(Math.round(amps * 100) / 100).toFixed(2)} A at a 10 °C rise (IPC-2221 external)`,
    ...zLine,
    '',
    'Cross-section (top → bottom):',
    ...stackup.layers.map((l) => {
      const d =
        l.dielectricConstant !== undefined
          ? ` — Dk ${num(l.dielectricConstant)}, Df ${num(l.lossTangent ?? 0)}`
          : ''
      return `  ${num(l.thicknessMm)} mm  ${l.name} (${l.material ?? l.type}${d})`
    }),
    '',
    'Provenance:',
    `  stack-up:     ${stackup.provenance.title} — ${stackup.provenance.citation}`,
    `  substrate:    ${FR4_SUBSTRATE.provenance.title} — ${FR4_SUBSTRATE.provenance.citation}`,
    `  copper weight: ${COPPER_WEIGHT_PROVENANCE.title} — ${COPPER_WEIGHT_PROVENANCE.citation}`,
    `  finish:       ${finish.provenance.title} — ${finish.provenance.citation}`,
    '',
  ].join('\n')
}

/** How one skipped part reads in the report and the panel: id, definition, and why. */
export function formatUnplacedPart(p: UnplacedPart): string {
  if (p.reason === 'no-footprint') return `${p.partId} (${p.definition}, no footprint)`
  const named =
    p.terminals !== undefined && p.terminals.length > 0 ? `: ${p.terminals.join(', ')}` : ''
  return `${p.partId} (${p.definition}, terminal unmapped${named})`
}

function wiredPinsProblem(count: number, named: readonly UnplacedPart[] | undefined): string {
  const noun = `${count} wired pin${count === 1 ? ' has' : 's have'} no footprint`
  const ids = (named ?? []).map(formatUnplacedPart)
  const who = ids.length > 0 ? `: ${ids.join(', ')}` : ''
  return `${noun}${who} — the board would be missing real connections.`
}

/** Placements that landed on a generated land, named so a fab never mistakes one for a package. */
function provisionalPackageLines(board: Board): string[] {
  const rows: string[] = []
  for (const placement of board.placements) {
    const fp = footprintByPlacement(placement)
    if (fp?.provisional !== true) continue
    const name = placement.designator ?? placement.partId
    rows.push(`  · ${name} (${placement.partId}, ${fp.id}) — ${PROVISIONAL_LAND_NOTE}`)
  }
  if (rows.length === 0) return []
  return ['PROVISIONAL PACKAGES', ...rows, '']
}

export type FabValidation = {
  status: 'pass' | 'fail'
  /** Why the board is not manufacturable — empty exactly when status is 'pass'. */
  problems: string[]
  reportText: string
}

function padMatchesPlacement(actual: PadBox, expected: PadBox): boolean {
  return (
    actual.x === expected.x &&
    actual.y === expected.y &&
    actual.w === expected.w &&
    actual.h === expected.h &&
    actual.shape === expected.shape &&
    actual.throughHole === expected.throughHole &&
    actual.holeMm === expected.holeMm &&
    actual.plated === expected.plated &&
    actual.castellated === expected.castellated
  )
}

function assemblyProblems({ board, parts, ratsnest, bomRows }: FabReadinessInputs): string[] {
  const problems: string[] = []
  // A substitution in X2 attributes (for example, a comma becomes '_') must never merge two
  // distinct pins, components or nets in the files a fabricator reads.
  const attributes = new Map<string, string>()
  function checkAttribute(kind: string, id: string) {
    const key = `${kind}:${gerberAttributeField(id)}`
    const previous = attributes.get(key)
    if (previous !== undefined && previous !== id)
      problems.push(`Gerber ${kind} identifiers ${previous} and ${id} would be identical.`)
    attributes.set(key, id)
  }
  const schematic = new Map(parts?.map((part) => [part.id, part]))
  if (parts && schematic.size !== parts.length) problems.push('Duplicate schematic part IDs.')
  const pads = new Map<string, PadBox>()
  const padCount = new Map<string, number>()
  for (const box of ratsnest.padBoxes) {
    checkAttribute('net', box.net)
    if (pads.has(box.pad)) problems.push(`Duplicate pad ${box.pad} in the routing data.`)
    pads.set(box.pad, box)
    padCount.set(box.net, (padCount.get(box.net) ?? 0) + 1)
  }
  const references = new Map<string, BomRow>()
  for (const row of bomRows) {
    if (references.has(row.reference)) problems.push(`Duplicate BOM reference ${row.reference}.`)
    references.set(row.reference, row)
  }
  const placed = new Set<string>()
  const partIds = new Set<string>()
  for (const placement of board.placements) {
    const ref = placement.designator ?? placement.partId
    checkAttribute('part', ref)
    if (placed.has(ref)) problems.push(`Duplicate placement reference ${ref}.`)
    if (partIds.has(placement.partId))
      problems.push(`Part ${placement.partId} is placed more than once.`)
    placed.add(ref)
    partIds.add(placement.partId)
    const row = references.get(ref)
    if (!row) problems.push(`On the board but missing from the BOM: ${ref}.`)
    else if (row.footprintId !== placement.footprintId)
      problems.push(`The BOM and board disagree on the footprint for ${ref}.`)
    const footprint = footprintByPlacement(placement)
    if (!footprint) {
      problems.push(unresolvedFootprintProblem(placement))
      continue
    }
    if (footprint.provisional)
      problems.push(
        `${ref} uses a provisional footprint. Choose or author a matching package before export.`,
      )
    // Derive the expected map independently. Comparing only the placed map to its own ratsnest
    // misses a swapped pair and silently accepts a missing pad for a currently unwired terminal.
    const source = schematic.get(placement.partId)
    if (source?.needsGroundReturn) {
      const negative = placement.padMap?.get('terminal_negative')
      const pad = negative && pads.get(`${source.id}/${negative}`)
      if (!pad || (padCount.get(pad.net) ?? 0) < 2)
        problems.push(
          `${ref} needs a physical ground return. Ground the load on this board or use two leads and wire the negative terminal.`,
        )
    }
    if (parts && !source) problems.push(`${ref} is missing from the schematic.`)
    if (source && row && row.definition !== source.definition)
      problems.push(`The BOM and schematic disagree on the part for ${ref}.`)
    const part = source ?? (row && { id: placement.partId, definition: row.definition })
    const handles = source?.chipPins ?? (part && terminalHandlesFor(part.definition))
    if (source && !handles) problems.push(`The schematic has no package pinout for ${ref}.`)
    if (part && handles) {
      const expected = boardPackage(part, source ? source.footprintId : placement.footprintId)
      if (
        !expected ||
        expected.footprint.id !== placement.footprintId ||
        (source?.footprintId !== undefined && source.footprintId !== placement.footprintId)
      )
        problems.push(`Check the footprint assigned to ${ref} in the schematic.`)
      else if (
        expected.padMap.size !== handles.length ||
        placement.padMap?.size !== handles.length ||
        [...expected.padMap].some(([pin, pad]) => placement.padMap?.get(pin) !== pad)
      )
        problems.push(
          `${ref} needs a complete pin map matching its package, including unwired pins.`,
        )
    }
    if (
      !Number.isFinite(placement.x) ||
      !Number.isFinite(placement.y) ||
      ![0, 90, 180, 270].includes(placement.rotation)
    ) {
      problems.push(`Invalid placement for ${ref}.`)
      continue
    }
    const assigned = new Set<string>()
    for (const [terminal, pad] of placement.padMap ?? []) {
      if (assigned.has(pad) || !footprint.pads.some((p) => p.id === pad && p.plated !== false))
        problems.push(`${ref} pin ${terminal} needs a unique electrical pad. Check pad ${pad}.`)
      assigned.add(pad)
    }
    for (const pad of footprint.pads) {
      const key = `${placement.partId}/${pad.id}`
      checkAttribute(`pad on ${placement.partId}`, pad.id)
      if (
        pad.type === 'through_hole'
          ? !Number.isFinite(pad.holeDiameter) || (pad.holeDiameter ?? 0) <= 0
          : pad.holeDiameter !== undefined
      )
        problems.push(`Check the drill size and pad type for ${key}.`)
      const box = pads.get(key)
      if (!box || !padMatchesPlacement(box, boardPadBox(placement, pad, box.net)))
        problems.push(
          `The routed pad ${key} is missing or no longer matches its footprint. Update the routing.`,
        )
      else if (box.net.startsWith('unconnected:') && box.net !== `unconnected:${key}`)
        problems.push(`The unconnected pad ${key} has an incorrect net identity.`)
      else if (!box.pin && !box.net.startsWith('unconnected:'))
        problems.push(`The routed pad ${key} is missing its schematic pin.`)
      else if (
        box.pin &&
        (box.pin.partId !== placement.partId ||
          box.net.startsWith('unconnected:') ||
          (placement.padMap && placement.padMap.get(box.pin.terminal) !== pad.id))
      )
        problems.push(`The connection to ${key} no longer matches pin ${box.pin.terminal}.`)
      pads.delete(key)
    }
  }
  for (const key of pads.keys()) problems.push(`Routed pad ${key} is missing from the board.`)
  for (const part of schematic.values())
    if (!partIds.has(part.id) && (part.footprintId || boardPackage(part)))
      problems.push(`Schematic part ${part.id} is missing from the board.`)
  for (const id of references.keys())
    if (!placed.has(id)) problems.push(`In the BOM but not placed on the board: ${id}.`)
  return problems
}

function assessManufacturing(inputs: FabReadinessInputs) {
  const { board, ratsnest, routing, offBoardPins } = inputs
  const stackup = inputs.stackup ?? defaultStackup()
  const problems: string[] = []
  if (board.placements.length === 0) problems.push('No parts are placed on the board.')
  const { x, y, w, h } = board.outline
  if (![x, y, w, h].every(Number.isFinite)) problems.push('Invalid board outline dimensions.')
  if (board.profile) {
    const bounds = profileBBox(board.profile)
    if (bounds.x !== x || bounds.y !== y || bounds.w !== w || bounds.h !== h)
      problems.push('The board outline no longer matches the custom edge profile.')
  }
  if (inputs.electricalCheckPending) problems.push(inputs.electricalCheckPending)
  problems.push(...(inputs.connectionProblems ?? []))
  // (4-/6-layer boards now export: the inner-copper Gerbers are generated below, so a fab has real
  // artwork for every copper layer the stack-up declares.)
  // Cavity / stepped guard: a controlled-depth recess needs a depth-routing (mechanical) program the
  // ZIP doesn't yet carry, and shipping a flat 2-D fab set for a 3-D-milled board would be wrong —
  // so we refuse rather than let the fab build a flat board that ignores the pockets.
  const recessCount = inputs.recesses?.length ?? 0
  if (recessCount > 0) {
    problems.push(
      `The board has ${recessCount} controlled-depth recess${recessCount === 1 ? '' : 'es'} (cavity / stepped board), but ChipBlocks does not yet generate the depth-routing (mechanical) program a fab needs to mill them (±0.2 mm Z-axis) — so the archive would describe a flat board. Remove the recess${recessCount === 1 ? '' : 'es'} to export. (Cavity / stepped boards are for design and the 3-D view for now.)`,
    )
  }
  const namedSkips = inputs.unplacedParts ?? []
  if (offBoardPins > 0 || namedSkips.length > 0) {
    const count = offBoardPins > 0 ? offBoardPins : namedSkips.length
    problems.push(wiredPinsProblem(count, namedSkips))
  }
  problems.push(...assemblyProblems(inputs))
  if (
    ![2, 4, 6].includes(stackup.copperLayers) ||
    stackup.layers.filter((layer) => layer.type === 'copper').length !== stackup.copperLayers
  )
    problems.push('The stack-up must describe exactly 2, 4 or 6 copper layers.')
  const layers = routableCopperLayers(stackup.copperLayers)
  for (const trace of routing.traces) {
    if (!layers.includes(trace.layer))
      problems.push(
        `The ${trace.layer} trace on net ${trace.net} has no copper layer in the selected stack-up.`,
      )
  }
  const copper = inspectBoardCopper(ratsnest, routing)
  problems.push(...copper.problems)
  if (routing.unrouted.length > 0) {
    problems.push(
      `${routing.unrouted.length} connection${routing.unrouted.length === 1 ? '' : 's'} could not be routed — the board still owes copper.`,
    )
  }
  // A stale, empty list cannot certify a changed layout. Retain all electrical findings
  // supplied by the live solve and recheck geometry before allowing a clean export.
  const drc =
    inputs.drc.length || problems.length
      ? inputs.drc
      : runDrc(board, ratsnest, routing, DEFAULT_ROUTE_CLASS, {
          copperWeight: stackup.copperWeight,
          boardThicknessMm: stackup.thicknessMm,
        })
  if (drc.length > 0) {
    problems.push(
      `${drc.length} design-rule violation${drc.length === 1 ? '' : 's'} — ${drc[0]?.message}`,
    )
  }
  return { problems, drc, copper }
}

/** The export button and the archive writer use the same gate. */
export function manufacturingProblems(inputs: FabReadinessInputs): string[] {
  return assessManufacturing(inputs).problems
}

export function buildValidationReport(inputs: FabInputs): FabValidation {
  const { board, ratsnest, routing, when } = inputs
  const stackup = inputs.stackup ?? defaultStackup()
  const { problems, drc, copper } = assessManufacturing(inputs)
  const routed = ratsnest.airwires.filter(copper.connected).length
  const status = problems.length === 0 ? 'pass' : 'fail'
  const finish = SURFACE_FINISHES[stackup.surfaceFinish]

  const lines = [
    'ChipBlocks board validation report',
    `Generated ${isoWithOffset(when)} — deterministic engine output (no AI writes these files).`,
    '',
    `STATUS: ${status.toUpperCase()}`,
    ...problems.map((p) => `  ✗ ${p}`),
    '',
    'BOARD SPEC (the fab order — see board-stackup.txt for the full cross-section + citations)',
    `  ${stackup.copperLayers}-layer, ${num(stackup.thicknessMm)} mm FR4 (Dk ${num(FR4_SUBSTRATE.dielectricConstant)}), ${copperWeightLabel(stackup.copperWeight)} copper, ${finish.name} finish`,
    '',
    'BOARD',
    `  outline: ${num(board.outline.w)} × ${num(board.outline.h)} mm`,
    // A fab-order instruction: which edges to separate by V-scoring (vs routing). Omitted when all-routed.
    ...(board.vScoredSides && board.vScoredSides.length > 0
      ? [`  V-scored (snap-groove) edges: ${board.vScoredSides.join(', ')} — the rest are routed`]
      : []),
    `  parts placed: ${board.placements.length}`,
    // routed CONNECTIONS, not trace count — one via'd connection is three copper traces
    `  connections: ${ratsnest.airwires.length} owed, ${routed} routed, ${ratsnest.airwires.length - routed} unrouted${routing.vias.length > 0 ? ` (${routing.vias.length} via${routing.vias.length === 1 ? '' : 's'})` : ''}`,
    '',
    ...provisionalPackageLines(board),
    'RULES CHECKED (each limit cited — ask the file where a number came from and it answers)',
    `  trace width ${num(DEFAULT_ROUTE_CLASS.traceWidthMm)} mm / clearance ${num(DEFAULT_ROUTE_CLASS.clearanceMm)} mm — ${DEFAULT_ROUTE_CLASS.provenance.title}`,
    `  copper-to-edge ≥ ${num(DRC_RULES['edge-clearance'].limitMm)} mm routed / ≥ ${num(V_CUT_EDGE_CLEARANCE_MM)} mm on a V-scored edge — ${DRC_RULES['edge-clearance'].provenance.title}; ${V_CUT_PROVENANCE.title}`,
    `  board size ${num(MIN_BOARD_MM)}–${num(MAX_BOARD_MM)} mm per side — ${BOARD_SIZE_PROVENANCE.title}`,
    `  board outline (a custom shape must be one simple, non-self-intersecting, non-collapsed loop) — ${BOARD_OUTLINE_PROVENANCE.title}`,
    inputs.voltageEvaluated === false
      ? '  voltage clearance + creepage — NOT CHECKED for every net. Some voltage readings are unavailable.'
      : `  voltage clearance + creepage (net spacing = max(air clearance, surface creepage), scaled to their ΔV) — ${VOLTAGE_CLEARANCE_PROVENANCE.title}; ${CREEPAGE_PROVENANCE.title}`,
    `  component-to-edge keepout ≥ ${num(COMPONENT_EDGE_KEEPOUT_MM)} mm — ${COMPONENT_EDGE_KEEPOUT_PROVENANCE.title}`,
    `  silkscreen stroke ≥ ${num(DRC_RULES['silk-stroke'].limitMm)} mm, character height ≥ ${num(MIN_SILK_CHAR_HEIGHT_MM)} mm — ${DRC_RULES['silk-stroke'].provenance.title}`,
    `  courtyard overlap — ${DRC_RULES['courtyard-overlap'].provenance.title}`,
    `  minimum track width ${num(minCopperFeatureMm(stackup.copperWeight))} mm — ${DRC_RULES['track-width'].provenance.title}`,
    `  minimum plated drill = max(${num(MIN_DRILL_HARD_MM)} mm, thickness ÷ ${DRILL_ASPECT_RATIO}) — ${MIN_DRILL_PROVENANCE.title}`,
    `  via annular ring ≥ ${num(VIA_RULES.min_annular.limitMm)} mm — ${VIA_RULES.min_annular.provenance.title}`,
    `  plated-pad annular ring ≥ ${num(PTH_PAD_ANNULAR_MM)} mm — ${PTH_PAD_ANNULAR_PROVENANCE.title}`,
    `  maximum drill ${num(MAX_DRILL_MM)} mm (larger holes are routed slots) — ${MAX_DRILL_PROVENANCE.title}`,
    `  hole-to-hole ≥ ${num(VIA_RULES.hole_to_hole.limitMm)} mm — ${VIA_RULES.hole_to_hole.provenance.title}`,
    `  castellated half-hole ≥ ${num(CASTELLATED_MIN_DRILL_MM)} mm drill, ≥ ${num(CASTELLATED_RING_MM)} mm ring, ≥ ${num(CASTELLATED_EDGE_TO_EDGE_MM)} mm edge-to-edge — ${CASTELLATED_PROVENANCE.title}`,
    `  via-in-pad — ${DRC_RULES['via-in-pad'].provenance.title}`,
    inputs.overCurrentEvaluated === false
      ? '  trace over-current — NOT CHECKED for every net. Some or all traces have no solved currents. Verify trace widths and via ratings before ordering.'
      : `  trace over-current (each trace vs its ampacity at the solved net current) — ${IPC2221.provenance.title}`,
    ...(inputs.overCurrentEvaluated === false
      ? []
      : [
          `  via over-current (each via's plated barrel vs its net current) — ${VIA_PLATING_PROVENANCE.title}`,
          inputs.voltageEvaluated === false
            ? '  rail IR-drop — NOT CHECKED for every net. Some voltage readings are unavailable.'
            : `  rail IR-drop ≤ ${num(IR_DROP_BUDGET_FRACTION * 100)}% of the rail voltage — ${IR_DROP_PROVENANCE.title}`,
        ]),
    '  net continuity checks pad contact, copper layers and plated connections separately for each net.',
    '',
    'DESIGN-RULE CHECK',
    ...(drc.length === 0
      ? ['  clean — no violations']
      : drc.map((v) => `  ✗ ${v.code}: ${v.message} at (${num(v.at.x)}, ${num(v.at.y)}) mm`)),
    '',
    'HONEST SCOPE',
    `  · ${stackup.copperLayers} copper layer${stackup.copperLayers === 1 ? '' : 's'}, all exported. Connections take the top layer first and drop`,
    `    through plated ${num(DEFAULT_ROUTE_CLASS.viaDiameterMm)} / ${num(DEFAULT_ROUTE_CLASS.viaDrillMm)} mm vias when the top is blocked. Vias are`,
    '    tented (mask-covered), the KiCad default.',
    ...(stackup.copperLayers > 2
      ? [
          `  · Inner copper is in this archive (In1–In${stackup.copperLayers - 2} Gerbers), not omitted from a two-layer set.`,
        ]
      : ['  · No inner-copper files: this stack-up is two layers (top and bottom only).']),
    `  · Solder-mask openings are ChipBlocks-derived: equal to the pad copper (clearance ${num(GERBER_CONVENTIONS.mask_clearance.valueMm)} mm — ${GERBER_CONVENTIONS.mask_clearance.provenance.title}). Not a manufacturer mask expansion.`,
    '  · Paste apertures are ChipBlocks-derived: equal to the SMD pads (zero paste clearance; the stencil house',
    '    applies its own reduction). Through-hole pads get no paste. Not a vendor stencil aperture.',
    '  · F.Fab carries each footprint’s body outline when it has one — distinct from silkscreen. A footprint',
    '    with only silk does not invent fabrication lines. F.Fab is an assembly drawing, not a fab print layer.',
    `  · Silkscreen carries the part outlines and stroked reference designators (${num(SILK_TEXT.heightMm)} mm`,
    `    lettering at ${num(SILK_TEXT.thicknessMm)} mm stroke — ${SILK_TEXT.provenance.title}).`,
    '  · Board frame: millimetres, Y up (the Gerber convention); placement rotations are degrees',
    '    counter-clockwise in that frame.',
    '  · netlist.cir uses its own SPICE element numbering — an electrical reference, not keyed to',
    '    the bom.csv/placement.csv designators.',
    ...((inputs.netlistUnsupported?.length ?? 0) > 0
      ? [
          `  · netlist.cir has no SPICE model yet for: ${(inputs.netlistUnsupported ?? []).join('; ')} —`,
          '    on the board (bom.csv / placement.csv) but only a comment line in the netlist.',
        ]
      : []),
    '',
  ]
  return { status, problems, reportText: lines.join('\n') }
}

const BASE = 'board'

/** The archive's file set — names follow kicad-cli's output (layer suffix + Protel extension). */
export const FAB_FILE_NAMES = {
  topCopper: `${BASE}-F_Cu.gtl`,
  bottomCopper: `${BASE}-B_Cu.gbl`,
  topMask: `${BASE}-F_Mask.gts`,
  bottomMask: `${BASE}-B_Mask.gbs`,
  topPaste: `${BASE}-F_Paste.gtp`,
  bottomPaste: `${BASE}-B_Paste.gbp`,
  topSilk: `${BASE}-F_Silkscreen.gto`,
  bottomSilk: `${BASE}-B_Silkscreen.gbo`,
  topFab: `${BASE}-F_Fab.gbr`,
  edgeCuts: `${BASE}-Edge_Cuts.gm1`,
  drill: `${BASE}.drl`,
  drillNpth: `${BASE}-NPTH.drl`,
  gbrjob: `${BASE}-job.gbrjob`,
  bom: 'bom.csv',
  placement: 'placement.csv',
  stackup: 'board-stackup.txt',
  netlist: 'netlist.cir',
  report: 'validation-report.txt',
  readme: 'README.txt',
} as const

/** The Gerber file name for inner copper layer `innerIndex` (In1 = 1, In2 = 2…), following KiCad's
 *  convention: In1.Cu → -In1_Cu.g2, In2.Cu → -In2_Cu.g3 (the extension is the physical layer number). */
export function innerCopperFileName(innerIndex: number): string {
  return `${BASE}-In${innerIndex}_Cu.g${innerIndex + 1}`
}

function buildReadme(inputs: FabInputs): string {
  const layers = inputs.stackup?.copperLayers ?? 2
  const innerCount = Math.max(0, layers - 2)
  const innerCopperLines = Array.from(
    { length: innerCount },
    (_, i) =>
      `  ${innerCopperFileName(i + 1)}      inner copper In${i + 1} — TH rings, its traces, via barrels`,
  )
  return [
    'ChipBlocks manufacturing files',
    `Generated ${isoWithOffset(inputs.when)} by the ChipBlocks deterministic engine.`,
    `Stack-up: ${layers} copper layer${layers === 1 ? '' : 's'}.`,
    innerCount > 0
      ? `Inner copper files are in this archive (In1–In${innerCount}).`
      : 'No inner copper files — top and bottom copper only.',
    '',
    'Fabrication (Gerber X2, units mm; drill in Excellon decimal mm — file shapes ground-truthed',
    'against KiCad 10.0.4 output):',
    `  ${FAB_FILE_NAMES.topCopper}      top copper — pads, top traces, via barrels`,
    ...innerCopperLines,
    `  ${FAB_FILE_NAMES.bottomCopper}      bottom copper — TH rings, bottom traces, via barrels`,
    `  ${FAB_FILE_NAMES.topMask}    top solder mask openings (derived = pad copper)`,
    `  ${FAB_FILE_NAMES.bottomMask}    bottom solder mask openings (derived = TH pad copper)`,
    `  ${FAB_FILE_NAMES.topPaste}   top solder-paste stencil (derived = SMD pad; not a vendor shrink)`,
    `  ${FAB_FILE_NAMES.bottomPaste}   bottom paste (empty — no bottom-mounted parts)`,
    `  ${FAB_FILE_NAMES.topSilk} top silkscreen (part outlines + designators)`,
    `  ${FAB_FILE_NAMES.bottomSilk}   bottom silkscreen (empty — no bottom-mounted parts)`,
    `  ${FAB_FILE_NAMES.edgeCuts}  board outline (the fab cuts this centreline)`,
    `  ${FAB_FILE_NAMES.drill}           plated drill hits (component holes + via holes)`,
    `  ${FAB_FILE_NAMES.drillNpth}      NON-plated drill hits (mounting/tooling holes) — present only if the board has any`,
    `  ${FAB_FILE_NAMES.gbrjob}      job manifest — names every Gerber's layer + the fab attributes`,
    '',
    'Assembly:',
    `  ${FAB_FILE_NAMES.bom}               bill of materials (grouped by value + footprint)`,
    `  ${FAB_FILE_NAMES.placement}         pick-and-place: body centres, mm, Y up, rotation CCW`,
    `  ${FAB_FILE_NAMES.topFab}           F.Fab body outlines (assembly drawing; not a fab print layer)`,
    '',
    'Order spec:',
    `  ${FAB_FILE_NAMES.stackup}     material / thickness / copper weight / finish (the fab order)`,
    '',
    'Reference:',
    `  ${FAB_FILE_NAMES.netlist}           the circuit as a SPICE netlist (its own element numbering)`,
    `  ${FAB_FILE_NAMES.report} what was validated, against which cited limits`,
    '',
  ].join('\n')
}

export type FabZip = {
  bytes: Uint8Array
  entries: string[]
  validation: FabValidation
}

export type ManufacturingFile = { name: string; text: string }

/** Every text file the manufacturing ZIP stores, in archive order. The ZIP builder and the
 *  Gerber check both call this, so Check Gerbers plots the same Gerber and drill strings the
 *  archive would contain — not a second export that can drift. */
export function manufacturingFileTexts(inputs: FabInputs): {
  files: ManufacturingFile[]
  validation: FabValidation
} {
  const validation = buildValidationReport(inputs)
  return { files: renderFileTexts(inputs, validation), validation }
}

function renderFileTexts(inputs: FabInputs, validation: FabValidation): ManufacturingFile[] {
  const { board, ratsnest, routing, when } = inputs
  const stackup = inputs.stackup ?? defaultStackup()
  const copper = routableCopperLayers(stackup.copperLayers)
  const copperFiles: ManufacturingFile[] = copper.map((cl, idx) => {
    const layerNumber = idx + 1
    if (cl === 'top') {
      return {
        name: FAB_FILE_NAMES.topCopper,
        text: gerberTopCopper(board, ratsnest, routing, when),
      }
    }
    if (cl === 'bottom') {
      return {
        name: FAB_FILE_NAMES.bottomCopper,
        text: gerberBottomCopper(board, ratsnest, routing, when, layerNumber),
      }
    }
    return {
      name: innerCopperFileName(idx),
      text: gerberInnerCopper(board, ratsnest, routing, cl, layerNumber, when),
    }
  })
  // The Gerber Job File's FilesAttributes — the exact Gerber set below, each with the SAME canonical
  // FileFunction its own Gerber embeds in %TF.FileFunction (Soldermask / Paste / Profile,NP), so a CAM
  // tool that cross-checks the manifest against each file agrees. The Excellon drill is NOT listed
  // (KiCad keeps it separate — it's not a Gerber). Copper first (top → inner → bottom), then the rest.
  const jobFiles: GbrjobFileAttr[] = [
    ...copper.map((cl, idx): GbrjobFileAttr => {
      const layerNumber = idx + 1
      if (cl === 'top') {
        return { path: FAB_FILE_NAMES.topCopper, function: 'Copper,L1,Top', polarity: 'Positive' }
      }
      if (cl === 'bottom') {
        return {
          path: FAB_FILE_NAMES.bottomCopper,
          function: `Copper,L${layerNumber},Bot`,
          polarity: 'Positive',
        }
      }
      return {
        path: innerCopperFileName(idx),
        function: `Copper,L${layerNumber},Inr`,
        polarity: 'Positive',
      }
    }),
    { path: FAB_FILE_NAMES.topMask, function: 'Soldermask,Top', polarity: 'Negative' },
    { path: FAB_FILE_NAMES.bottomMask, function: 'Soldermask,Bot', polarity: 'Negative' },
    { path: FAB_FILE_NAMES.topPaste, function: 'Paste,Top', polarity: 'Positive' },
    { path: FAB_FILE_NAMES.bottomPaste, function: 'Paste,Bot', polarity: 'Positive' },
    { path: FAB_FILE_NAMES.topSilk, function: 'Legend,Top', polarity: 'Positive' },
    { path: FAB_FILE_NAMES.bottomSilk, function: 'Legend,Bot', polarity: 'Positive' },
    { path: FAB_FILE_NAMES.topFab, function: 'AssemblyDrawing,Top', polarity: 'Positive' },
    { path: FAB_FILE_NAMES.edgeCuts, function: 'Profile,NP', polarity: 'Positive' },
  ]
  const gbrjobText = gerberJobFile({
    board,
    stackup,
    cls: DEFAULT_ROUTE_CLASS,
    when,
    files: jobFiles,
  })
  const files: ManufacturingFile[] = [
    ...copperFiles,
    { name: FAB_FILE_NAMES.topMask, text: gerberMask(board, 'Top', when) },
    { name: FAB_FILE_NAMES.bottomMask, text: gerberMask(board, 'Bot', when) },
    { name: FAB_FILE_NAMES.topPaste, text: gerberPaste(board, 'Top', when) },
    { name: FAB_FILE_NAMES.bottomPaste, text: gerberPaste(board, 'Bot', when) },
    { name: FAB_FILE_NAMES.topSilk, text: gerberSilkscreen(board, 'Top', when) },
    { name: FAB_FILE_NAMES.bottomSilk, text: gerberSilkscreen(board, 'Bot', when) },
    { name: FAB_FILE_NAMES.topFab, text: gerberFabrication(board, 'Top', when) },
    { name: FAB_FILE_NAMES.edgeCuts, text: gerberEdgeCuts(outlineRing(board), when) },
    { name: FAB_FILE_NAMES.drill, text: excellonDrill(board, routing, when, stackup.copperLayers) },
    // The non-plated drill file — only when the board has NPTH (mounting/tooling) holes.
    ...(boardHasNonPlatedHoles(board)
      ? [
          {
            name: FAB_FILE_NAMES.drillNpth,
            text: excellonDrill(board, routing, when, stackup.copperLayers, true),
          },
        ]
      : []),
    { name: FAB_FILE_NAMES.gbrjob, text: gbrjobText },
    { name: FAB_FILE_NAMES.bom, text: buildBomCsv(inputs.bomRows) },
    { name: FAB_FILE_NAMES.placement, text: buildPlacementCsv(board) },
    { name: FAB_FILE_NAMES.stackup, text: buildStackupSpec(inputs.stackup ?? defaultStackup()) },
    { name: FAB_FILE_NAMES.netlist, text: inputs.netlistText },
    { name: FAB_FILE_NAMES.report, text: validation.reportText },
    { name: FAB_FILE_NAMES.readme, text: buildReadme(inputs) },
  ]
  return files
}

/** Keep the failure report available without producing a sendable archive. */
export function buildManufacturingZip(inputs: FabInputs): FabZip {
  const validation = buildValidationReport(inputs)
  if (validation.status === 'fail') return { bytes: new Uint8Array(), entries: [], validation }
  const files = renderFileTexts(inputs, validation)
  const encoder = new TextEncoder()
  const entries: ZipEntry[] = files.map((file) => ({
    name: file.name,
    data: encoder.encode(file.text),
  }))
  return {
    bytes: buildZip(entries, inputs.when),
    entries: entries.map((e) => e.name),
    validation,
  }
}
