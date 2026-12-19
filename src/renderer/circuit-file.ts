import { versionedBlockData } from './block-persistence.ts'
import { blockStructureError } from './block-validation.ts'
import type { BlockData } from './blocks.ts'
import { type ChipLayout, isEmptyChipLayout, sanitizeChipLayout } from './chip-layout.ts'
import type { Footprint } from './footprint.ts'
import { networkName } from './network-names.ts'
import type { Parameters } from './part-defaults.ts'
import type { BoardProfile, BoardSide } from './pcb-board.ts'
import { type CopperTrace, sanitizeCopper, type Via } from './pcb-route.ts'
import { isDefaultStackupOptions, type StackupOptions, sanitizeStackup } from './pcb-stackup.ts'
import { readSheetSettings, type SheetSettings } from './sheet-settings.ts'
import { type SavedSimulationTest, validateSimulationTests } from './simulation-test-suite.ts'
import { validateUserFootprint } from './user-footprint-validate.ts'
import { validateUserPart } from './user-part-validate.ts'
import type { UserPart } from './user-parts.ts'

/**
 * Circuit file format (S19-v3-52) — Save/Load, the first half of the
 * two-deliverables model (the editable project). A `.chipblocks` file is JSON
 * holding exactly what the user built: the parts (definition + position +
 * rotation + their edited values) and the wires (terminal-to-terminal, with any
 * hand-routed corners). Solved data (currents, temperatures, …) is deliberately
 * NOT saved — it is recomputed from the circuit on load, never trusted from a
 * file.
 *
 * Versioned and validated: an unrecognized format or version is rejected with a
 * plain-language reason, not guessed at. The directory-based project format
 * (MyProject.chipblocks/ with origin overlays, per OBJECT-MODEL.md §11) is the
 * planned successor; this single file is rung one.
 */

export const CIRCUIT_FILE_FORMAT = 'chipblocks-circuit'
export const CIRCUIT_FILE_VERSION = 1

export type SavedNode = {
  networkGroup?: string
  id: string
  definition: string
  x: number
  y: number
  rotation?: number
  parameters?: Parameters
  /** The chosen board package (footprint id); absent ⇒ the part's default footprint. */
  footprintId?: string
  /** The user's explicit Simulate-as choice for a block / internal-circuit module (the complexity-layer
   *  tag); absent ⇒ the automatic default (gates-only → the fast logic engine). Saved so an explicit
   *  Transistor opt-out doesn't silently revert to the logic engine on reload. */
  fidelity?: 'transistor' | 'logic' | 'behaviour'
  /** A circuit block carries its real internals (S19-v3-67). */
  block?: BlockData
  /**
   * Why this part must not be believed, in the words the user was shown when it arrived.
   *
   * Set by the FPGA chip-file reader for a part it could read but could not stand behind. It is SAVED because a
   * warning that lives only in a dismissible card is a warning the file loses: the part would come back looking
   * exactly like a trustworthy one and go on producing a plausible wrong value with nothing anywhere saying so.
   * Absent for every ordinary part.
   */
  caveat?: string
}

export type SavedWire = {
  netName?: string
  id: string
  source: string
  sourceHandle: string | null
  target: string
  targetHandle: string | null
  waypoints?: { id: string; x: number; y: number }[]
  /** Drawn with the curve subtool — corners render (and measure) as fillets. */
  curved?: boolean
  /** The wire's own corner sweep size (px); absent = the default Gentle size. */
  curveRadius?: number
  /** The wire's AWG gauge; absent = the default 22 AWG. Drives R = ρL/A + heating. */
  gaugeAwg?: number
  /** The wire's conductor material id; absent = copper. Drives R = ρ·L/A via resistivity. */
  material?: string
}

/** A part's HAND placement on the board — its position (mm) + rotation, keyed by part id. Absent for a
 *  part still on its auto spot; the board re-seeds those. Saved so a laid-out board survives a reload. */
export type SavedPlacement = {
  id: string
  x: number
  y: number
  rotation: number
}

export type CircuitFile = {
  simulationTests?: SavedSimulationTest[]
  format: typeof CIRCUIT_FILE_FORMAT
  version: typeof CIRCUIT_FILE_VERSION
  /** The board-wide ambient (°C) parts inherit; absent ⇒ the 25 °C default (older files). */
  projectAmbientC?: number
  /** The drawing sheet — page size + ISO 7200 title-block fields; absent ⇒ the default A4 sheet. */
  sheet?: SheetSettings
  /** Hand-placed board positions/rotations; absent ⇒ every part starts on its auto spot (older files). */
  placements?: SavedPlacement[]
  /** The board edges the user marked V-SCORED (separated from a panel by a snap groove, not a routed
   *  slot) — those edges use the tighter 0.4 mm copper-to-edge rule. Absent / empty ⇒ every edge routed. */
  vScoredSides?: BoardSide[]
  /** A hand-drawn board edge (a closed polygon of ≥ 3 vertices, mm). Absent ⇒ the board is the auto-fit
   *  rectangle. Saved so a shaped board reopens as its real outline (the Gerber cut + edge DRC follow it). */
  boardProfile?: BoardProfile
  /** The chip floorplan's own layer — cell-placement overrides + lens + schematic fingerprint; absent ⇒
   *  the chip layout was never touched (older files), so it re-generates fresh from the design. */
  chipLayout?: ChipLayout
  /** User-authored custom parts used by this project, so the file is self-contained + portable; absent
   *  ⇒ none (older files). Validated on load by user-part-validate.ts (mirrors user-part.schema.json). */
  userParts?: UserPart[]
  /** Footprints AUTHORED in this project — packages the shipped library doesn't have. Only the ones this
   *  board actually references are saved, so the file stays self-contained + portable without shipping the
   *  whole authored library; absent ⇒ none. Validated on load by user-footprint-validate.ts. */
  userFootprints?: Footprint[]
  /** The board stack-up the user chose — copper-layer count, thickness, copper weight, surface finish;
   *  absent ⇒ the shipped 2-layer default (older files). Saved so a 4-/6-layer board reopens as itself
   *  (not silently reverted to 2-layer) AND so hand-laid copper on an inner layer keeps a layer to live
   *  on. Sanitized on load by sanitizeStackup. */
  stackup?: StackupOptions
  /** Hand-laid copper the user drew on the board — traces + plated vias; absent ⇒ none (older files),
   *  so the board loads with only the auto-router's copper. Saved so hand-routing survives a reload
   *  (the auto-route itself is recomputed from placements, per the no-derived-data rule). Sanitized on
   *  load by sanitizeCopper. */
  traces?: CopperTrace[]
  vias?: Via[]
  nodes: SavedNode[]
  wires: SavedWire[]
}

/** The minimal shapes the canvas exchanges with this module (React Flow-ish). */
export type CanvasNodeLike = {
  id: string
  position: { x: number; y: number }
  data: {
    definition: string
    networkGroup?: string
    rotation?: number
    parameters?: Parameters
    footprintId?: string
    fidelity?: 'transistor' | 'logic' | 'behaviour'
    block?: BlockData
    caveat?: string
  }
}
type CanvasEdgeLike = {
  id: string
  source: string
  sourceHandle?: string | null
  target: string
  targetHandle?: string | null
  data?: {
    waypoints?: unknown
    netName?: unknown
    curved?: unknown
    curveRadius?: unknown
    gaugeAwg?: unknown
    material?: unknown
  }
}

/**
 * Parameters the solver DERIVES from the circuit (and recomputes on load), so they are not persisted
 * — per the no-solved-data rule. incident_illuminance is computed by light casting from the sensor +
 * source positions and is overwritten on the first solve after load; saving it would freeze a stale
 * derived value into the file. (Device state like device_state / coil_state IS kept — that is the
 * latch's / relay's memory, what the user built, not a transient solved quantity.)
 */
const DERIVED_PARAMETERS = new Set(['incident_illuminance'])

function persistableParameters(parameters: Parameters | undefined): Parameters | undefined {
  if (!parameters) return undefined
  const kept = Object.entries(parameters).filter(([key]) => !DERIVED_PARAMETERS.has(key))
  return kept.length > 0 ? (Object.fromEntries(kept) as Parameters) : undefined
}

type LibraryNode = {
  data: Partial<Pick<CanvasNodeLike['data'], 'definition' | 'block' | 'footprintId'>>
}

/** Every definition id the circuit references — top-level nodes AND parts nested inside blocks (a block
 *  can group a selection that itself contains a user part), walked recursively. Used to save only the
 *  user parts this project actually uses, so the file stays scoped + portable (not the whole session). */
function collectDefinitionIds(nodes: readonly LibraryNode[]): Set<string> {
  const ids = new Set<string>()
  const walkBlock = (block: BlockData) => {
    for (const inner of block.nodes) {
      ids.add(inner.definition)
      if (inner.block) walkBlock(inner.block)
    }
  }
  for (const n of nodes) {
    if (n.data.definition) ids.add(n.data.definition)
    if (n.data.block) walkBlock(n.data.block)
  }
  return ids
}

/** Close the used-ids set over custom-part INTERNALS: a used part built from a sub-circuit may use
 *  OTHER custom parts inside (nested modules) — those must land in the file too, or the module would
 *  reload with unresolvable black boxes inside. Walks each newly-used part's internal circuit until no
 *  new ids appear (set-based, so a self/mutual reference can't loop). */
function closeOverInternals(usedIds: Set<string>, userParts: readonly UserPart[]): Set<string> {
  const byId = new Map(userParts.map((p) => [p.id, p]))
  const walkBlock = (block: BlockData, queue: string[]) => {
    for (const inner of block.nodes) {
      queue.push(inner.definition)
      if (inner.block) walkBlock(inner.block, queue)
    }
  }
  const queue = [...usedIds]
  while (queue.length > 0) {
    const id = queue.pop() as string
    const internal = byId.get(id)?.internal
    if (internal === undefined) continue
    const found: string[] = []
    walkBlock(internal, found)
    for (const inner of found) {
      if (!usedIds.has(inner)) {
        usedIds.add(inner)
        queue.push(inner)
      }
    }
  }
  return usedIds
}

/** The portable project's slice of the shared library, for both Save and unsaved-edit checks. */
export function referencedLibrary(
  nodes: readonly LibraryNode[],
  userParts: readonly UserPart[] = [],
  userFootprints: readonly Footprint[] = [],
) {
  const usedIds = userParts.length
    ? closeOverInternals(collectDefinitionIds(nodes), userParts)
    : undefined
  const parts = usedIds ? userParts.filter((part) => usedIds.has(part.id)) : []
  // A package can be chosen on the instance or supplied by a referenced custom part.
  const footprintIds = new Set<string>()
  if (userFootprints.length) {
    for (const n of nodes) if (n.data.footprintId) footprintIds.add(n.data.footprintId)
    for (const p of parts) if (p.footprintId) footprintIds.add(p.footprintId)
  }
  return { parts, footprints: userFootprints.filter((f) => footprintIds.has(f.id)) }
}

export function serializeNode(n: CanvasNodeLike): SavedNode {
  const parameters = persistableParameters(n.data.parameters)
  return {
    id: n.id,
    definition: n.data.definition,
    ...(networkName(n.data.networkGroup) ? { networkGroup: networkName(n.data.networkGroup) } : {}),
    x: n.position.x,
    y: n.position.y,
    ...(n.data.rotation ? { rotation: n.data.rotation } : {}),
    ...(parameters ? { parameters } : {}),
    ...(n.data.footprintId ? { footprintId: n.data.footprintId } : {}),
    ...(n.data.fidelity ? { fidelity: n.data.fidelity } : {}),
    ...(n.data.block ? { block: versionedBlockData(n.data.block) } : {}),
    ...(n.data.caveat ? { caveat: n.data.caveat } : {}),
  }
}

export function serializeWire(e: CanvasEdgeLike): SavedWire {
  const waypoints = Array.isArray(e.data?.waypoints)
    ? (e.data.waypoints as { id: string; x: number; y: number }[])
    : undefined
  return {
    id: e.id,
    ...(networkName(e.data?.netName) ? { netName: networkName(e.data?.netName) } : {}),
    source: e.source,
    sourceHandle: e.sourceHandle ?? null,
    target: e.target,
    targetHandle: e.targetHandle ?? null,
    ...(waypoints && waypoints.length > 0 ? { waypoints } : {}),
    ...(e.data?.curved === true ? { curved: true } : {}),
    ...(typeof e.data?.curveRadius === 'number' ? { curveRadius: e.data.curveRadius } : {}),
    ...(typeof e.data?.gaugeAwg === 'number' ? { gaugeAwg: e.data.gaugeAwg } : {}),
    ...(typeof e.data?.material === 'string' ? { material: e.data.material } : {}),
  }
}

/** The canvas state → a versioned, solver-free circuit file. */
export function serializeCircuit(
  nodes: CanvasNodeLike[],
  edges: CanvasEdgeLike[],
  projectAmbientC?: number,
  sheet?: SheetSettings,
  placements?: readonly SavedPlacement[],
  userParts?: readonly UserPart[],
  chipLayout?: ChipLayout,
  userTraces?: readonly CopperTrace[],
  userVias?: readonly Via[],
  stackup?: StackupOptions,
  vScoredSides?: readonly BoardSide[],
  boardProfile?: BoardProfile,
  userFootprints?: readonly Footprint[],
  simulationTests?: readonly SavedSimulationTest[],
): CircuitFile {
  const savedTests = validateSimulationTests(simulationTests)
  if (!savedTests.ok) throw new Error(savedTests.reason)
  const { parts, footprints } = referencedLibrary(nodes, userParts, userFootprints)
  const referencedUserParts = parts.map((part) =>
    part.internal ? { ...part, internal: versionedBlockData(part.internal) } : part,
  )
  return {
    format: CIRCUIT_FILE_FORMAT,
    version: CIRCUIT_FILE_VERSION,
    ...(savedTests.tests.length > 0 ? { simulationTests: savedTests.tests } : {}),
    ...(typeof projectAmbientC === 'number' ? { projectAmbientC } : {}),
    ...(sheet ? { sheet } : {}),
    ...(placements && placements.length > 0 ? { placements: [...placements] } : {}),
    ...(vScoredSides && vScoredSides.length > 0 ? { vScoredSides: [...vScoredSides] } : {}),
    ...(boardProfile && boardProfile.points.length >= 3
      ? { boardProfile: { points: boardProfile.points.map((p) => ({ x: p.x, y: p.y })) } }
      : {}),
    ...(referencedUserParts.length > 0 ? { userParts: referencedUserParts } : {}),
    ...(footprints.length > 0 ? { userFootprints: footprints } : {}),
    ...(chipLayout && !isEmptyChipLayout(chipLayout) ? { chipLayout } : {}),
    ...(stackup && !isDefaultStackupOptions(stackup) ? { stackup } : {}),
    ...(userTraces && userTraces.length > 0 ? { traces: [...userTraces] } : {}),
    ...(userVias && userVias.length > 0 ? { vias: [...userVias] } : {}),
    nodes: nodes.map(serializeNode),
    wires: edges.map(serializeWire),
  }
}

export type DeserializeResult = { ok: true; file: CircuitFile } | { ok: false; reason: string }

/**
 * Parse + validate circuit-file text. Honest rejections: not JSON, not this
 * format, a future version, or structurally broken nodes/wires all return a
 * plain-language reason instead of a half-loaded circuit.
 */
export function deserializeCircuit(text: string): DeserializeResult {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { ok: false, reason: 'Not a valid JSON file.' }
  }
  if (typeof raw !== 'object' || raw === null) {
    return { ok: false, reason: 'Not a circuit file (expected a JSON object).' }
  }
  const file = raw as Record<string, unknown>
  const savedTests = validateSimulationTests(file.simulationTests)
  if (!savedTests.ok) return savedTests
  if (savedTests.tests.length > 0) file.simulationTests = savedTests.tests
  else delete file.simulationTests
  if (file.format !== CIRCUIT_FILE_FORMAT) {
    return { ok: false, reason: 'Not a ChipBlocks circuit file (wrong or missing format field).' }
  }
  if (file.version !== CIRCUIT_FILE_VERSION) {
    return {
      ok: false,
      reason: `Unsupported circuit-file version ${String(file.version)} (this build reads version ${CIRCUIT_FILE_VERSION}).`,
    }
  }
  if (!Array.isArray(file.nodes) || !Array.isArray(file.wires)) {
    return { ok: false, reason: 'Circuit file is missing its nodes or wires list.' }
  }
  for (const n of file.nodes) {
    const node = n as Record<string, unknown>
    if (node && Object.hasOwn(node, 'networkGroup')) {
      const name = networkName(node.networkGroup)
      if (name) node.networkGroup = name
      else delete node.networkGroup
    }
    if (
      typeof node?.id !== 'string' ||
      typeof node?.definition !== 'string' ||
      typeof node?.x !== 'number' ||
      typeof node?.y !== 'number'
    ) {
      return { ok: false, reason: 'A part in the file is missing its id, type, or position.' }
    }
    if (node.block !== undefined) {
      const reason = blockStructureError(node.block, node.id)
      if (reason) return { ok: false, reason }
    }
  }
  for (const w of file.wires) {
    const wire = w as Record<string, unknown>
    if (wire && Object.hasOwn(wire, 'netName')) {
      const name = networkName(wire.netName)
      if (name) wire.netName = name
      else delete wire.netName
    }
    if (
      typeof wire?.id !== 'string' ||
      typeof wire?.source !== 'string' ||
      typeof wire?.target !== 'string'
    ) {
      return { ok: false, reason: 'A wire in the file is missing its id or endpoints.' }
    }
  }
  // projectAmbientC drives the solve temperature; if present it must be a finite number.
  // A malformed one is DROPPED — not a reason to reject the whole circuit — so the returned
  // type is honest (a number or absent) and the loader falls back to the 25 °C default.
  const {
    projectAmbientC,
    sheet,
    placements,
    vScoredSides,
    boardProfile,
    userParts,
    userFootprints,
    chipLayout,
    stackup,
    traces,
    vias,
    ...rest
  } = file
  const base = rest as CircuitFile
  const ambientOk = typeof projectAmbientC === 'number' && Number.isFinite(projectAmbientC)
  let loadedSheet: SheetSettings | undefined
  if (typeof sheet === 'object' && sheet !== null) {
    const settings = readSheetSettings(sheet)
    if (!settings)
      return {
        ok: false,
        reason: 'The drawing sheet has an invalid paper size, orientation or title block.',
      }
    loadedSheet = settings
  }
  // Hand placements: keep only well-formed entries (id + finite x/y + numeric rotation); a bad one is
  // dropped, not a reason to reject the circuit — that part just falls back to its auto spot.
  const cleanPlacements = Array.isArray(placements)
    ? (placements as unknown[]).filter((p): p is SavedPlacement => {
        const q = p as Record<string, unknown>
        return (
          typeof q?.id === 'string' &&
          typeof q?.x === 'number' &&
          Number.isFinite(q.x) &&
          typeof q?.y === 'number' &&
          Number.isFinite(q.y) &&
          typeof q?.rotation === 'number'
        )
      })
    : []
  // V-scored sides: keep only the four valid edge names (a bad entry is dropped, not a reason to reject);
  // de-duplicated so a repeated side can't stack up.
  const validSides: BoardSide[] = ['top', 'bottom', 'left', 'right']
  const cleanVScoredSides = Array.isArray(vScoredSides)
    ? validSides.filter((s) => (vScoredSides as unknown[]).includes(s))
    : []
  // Board profile: keep only a real closed polygon — {points: [...]} with ≥ 3 vertices, each a finite
  // {x, y}. Anything malformed is dropped (the board falls back to the auto-fit rectangle), never fatal.
  const rawProfilePoints = (boardProfile as { points?: unknown })?.points
  const cleanProfilePoints = Array.isArray(rawProfilePoints)
    ? rawProfilePoints
        .filter((p): p is BoardProfile['points'][number] => {
          const q = p as Record<string, unknown>
          return (
            typeof q?.x === 'number' &&
            Number.isFinite(q.x) &&
            typeof q?.y === 'number' &&
            Number.isFinite(q.y)
          )
        })
        .map((p) => ({ x: p.x, y: p.y }))
    : []
  const cleanBoardProfile: BoardProfile | undefined =
    cleanProfilePoints.length >= 3 ? { points: cleanProfilePoints } : undefined
  // User parts: validate each against the user-part shape (mirrors user-part.schema.json). A malformed
  // entry is dropped — not a reason to reject the whole circuit — so a mostly-good file still loads its
  // good parts (and the parts that reference a dropped one just render as the honest unknown-part box).
  const cleanUserParts = Array.isArray(userParts)
    ? userParts.map((p) => validateUserPart(p)).filter((p): p is UserPart => p !== null)
    : []
  // An authored footprint that doesn't validate is DROPPED rather than placed — a malformed package would
  // mis-solder a real part. The board then honestly reports that part as having no footprint.
  const cleanUserFootprints = Array.isArray(userFootprints)
    ? userFootprints.map((f) => validateUserFootprint(f)).filter((f): f is Footprint => f !== null)
    : []
  // Chip layout: a malformed layer (or malformed overrides inside it) is dropped, not a reason to reject
  // the circuit — the chip level just re-generates its floorplan fresh, exactly like an older file.
  const cleanChipLayout = sanitizeChipLayout(chipLayout)
  // Hand-laid copper: keep only well-formed traces + vias; a malformed one is dropped, not a reason to
  // reject the circuit — that copper just doesn't come back (the auto-router still routes the rest).
  const cleanCopper = sanitizeCopper(traces, vias)
  // Board stack-up: a bad field falls to the shipped default rather than rejecting the circuit; a
  // non-object is dropped entirely (the board loads on the 2-layer default, exactly like an older file).
  const cleanStackup = sanitizeStackup(stackup)
  return {
    ok: true,
    file: {
      ...base,
      ...(ambientOk ? { projectAmbientC: projectAmbientC as number } : {}),
      ...(loadedSheet ? { sheet: loadedSheet } : {}),
      ...(cleanPlacements.length > 0 ? { placements: cleanPlacements } : {}),
      ...(cleanVScoredSides.length > 0 ? { vScoredSides: cleanVScoredSides } : {}),
      ...(cleanBoardProfile ? { boardProfile: cleanBoardProfile } : {}),
      ...(cleanUserParts.length > 0 ? { userParts: cleanUserParts } : {}),
      ...(cleanUserFootprints.length > 0 ? { userFootprints: cleanUserFootprints } : {}),
      ...(cleanChipLayout ? { chipLayout: cleanChipLayout } : {}),
      ...(cleanStackup ? { stackup: cleanStackup } : {}),
      ...(cleanCopper.traces.length > 0 ? { traces: cleanCopper.traces } : {}),
      ...(cleanCopper.vias.length > 0 ? { vias: cleanCopper.vias } : {}),
    },
  }
}

/**
 * The largest numeric suffix among part ids (e.g. `resistor_7` → 7) — the drop
 * counter resumes above it after a load, so new parts never collide with loaded
 * ids.
 */
export function maxIdSuffix(nodes: { id: string }[]): number {
  let max = 0
  for (const n of nodes) {
    // The trailing _<n> suffix, if any. Test `!== undefined`, not truthiness, so an _0
    // suffix counts — `"0"` is falsy, which the old truthiness check silently skipped.
    const digits = /_(\d+)$/.exec(n.id)?.[1]
    if (digits !== undefined) max = Math.max(max, Number.parseInt(digits, 10))
  }
  return max
}
