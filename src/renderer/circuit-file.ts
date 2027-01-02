import { isNonblankId } from '../runtime-contracts.ts'
import { requiresNewBlockReader, versionedBlockData } from './block-persistence.ts'
import { blockStructureError } from './block-validation.ts'
import {
  type BlockData,
  type CanvasEdgeLike as BlockEdge,
  type BlockInnerEdge,
  type BlockInnerNode,
  type CanvasNodeLike as BlockNode,
  captureWire,
} from './blocks.ts'
import { readBoardFields } from './board-persistence.ts'
import { type ChipLayout, isEmptyChipLayout, sanitizeChipLayout } from './chip-layout.ts'
import { partProperties } from './circuit-properties.ts'
import type { Footprint } from './footprint.ts'
import { networkName } from './network-names.ts'
import type { Parameters } from './part-defaults.ts'
import type { BoardProfile, BoardSide, Recess } from './pcb-board.ts'
import type { CopperTrace, Via } from './pcb-route.ts'
import { isDefaultStackupOptions, type StackupOptions } from './pcb-stackup.ts'
import { readSheetSettings, type SheetSettings } from './sheet-settings.ts'
import { type SavedSimulationTest, validateSimulationTests } from './simulation-test-suite.ts'
import type { SystemDesign } from './system-model.ts'
import { needsSystemLab, readSystem } from './system-persistence.ts'
import { readPersistedUserParts } from './user-part-validate.ts'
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
// Only upgrade files that would lose block checks if an older app rewrote their embedded parts.
export const CIRCUIT_WITH_BLOCK_CHECKS_VERSION = 2
// Older readers can discard cavities, package edits and hand copper. Upgrade only explicit boards.
export const CIRCUIT_WITH_BOARD_VERSION = 3
export const CIRCUIT_WITH_SYSTEM_VERSION = 4
export const CIRCUIT_WITH_SYSTEM_LAB_VERSION = 5

export type CanvasNodeLike = Pick<BlockNode, 'id' | 'data' | 'position'>
type CanvasEdgeLike = Omit<BlockEdge, 'style' | 'deletable' | 'type'>

export type SavedNode = BlockInnerNode
export type SavedWire = BlockInnerEdge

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
  version:
    | typeof CIRCUIT_FILE_VERSION
    | typeof CIRCUIT_WITH_BLOCK_CHECKS_VERSION
    | typeof CIRCUIT_WITH_BOARD_VERSION
    | typeof CIRCUIT_WITH_SYSTEM_VERSION
    | typeof CIRCUIT_WITH_SYSTEM_LAB_VERSION
  system?: SystemDesign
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
  /** Controlled-depth cavities and steps, including the face to mill. */
  recesses?: Recess[]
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

function assignedFootprintIds(nodes: readonly LibraryNode['data'][], parts: readonly UserPart[]) {
  const ids = new Set<string>()
  const collect = (node: LibraryNode['data']) => {
    if (node.footprintId !== undefined) ids.add(node.footprintId)
    if (node.block) for (const child of node.block.nodes) collect(child)
  }
  for (const node of nodes) collect(node)
  for (const part of parts) {
    if (part.footprintId !== undefined) ids.add(part.footprintId)
    if (part.internal) for (const child of part.internal.nodes) collect(child)
  }
  return ids
}

function boardAssignmentProblem(ids: ReadonlySet<string>): string | undefined {
  for (const id of ids)
    if (typeof id !== 'string' || !id.trim()) return 'Invalid board footprint assignment.'
  return undefined
}

/** Every part in a board project must survive validation. Losing a custom part can
 * also lose its pad assignment or change the meaning of a hand-routed trace. */
function readProjectParts(
  raw: unknown,
  strict: boolean,
): ReturnType<typeof readPersistedUserParts> {
  const result = readPersistedUserParts(raw)
  if (!result.ok || !strict || raw === undefined) return result
  const { parts } = result
  if (
    !Array.isArray(raw) ||
    raw.length !== parts.length ||
    new Set(parts.map((part) => part.id)).size !== parts.length
  )
    return { ok: false, reason: 'Invalid or duplicate custom parts in the board project.' }
  return result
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
  if (!userFootprints.length) return { parts, footprints: [] }
  const footprintIds = assignedFootprintIds(
    nodes.map((n) => n.data),
    parts,
  )
  return { parts, footprints: userFootprints.filter((f) => footprintIds.has(f.id)) }
}

export function serializeNode(n: CanvasNodeLike): SavedNode {
  const parameters = persistableParameters(n.data.parameters)
  return {
    id: n.id,
    definition: n.data.definition,
    ...partProperties(n.data),
    x: n.position.x,
    y: n.position.y,
    ...(n.data.rotation ? { rotation: n.data.rotation } : {}),
    ...(parameters ? { parameters } : {}),
    ...(n.data.block ? { block: versionedBlockData(n.data.block) } : {}),
  }
}

export const serializeWire: (edge: CanvasEdgeLike) => SavedWire = captureWire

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
  recesses?: readonly Recess[],
): CircuitFile {
  const savedTests = validateSimulationTests(simulationTests)
  if (!savedTests.ok) throw new Error(savedTests.reason)
  const { parts, footprints } = referencedLibrary(nodes, userParts, userFootprints)
  const referencedUserParts = parts.map((part) =>
    part.internal ? { ...part, internal: versionedBlockData(part.internal) } : part,
  )
  const savedNodes = nodes.map(serializeNode)
  const checked =
    savedNodes.some((node) => requiresNewBlockReader(node.block)) ||
    referencedUserParts.some((part) => requiresNewBlockReader(part.internal))
  const board = {
    ...(placements?.length ? { placements: [...placements] } : {}),
    ...(vScoredSides?.length ? { vScoredSides: [...vScoredSides] } : {}),
    ...(boardProfile ? { boardProfile } : {}),
    ...(recesses?.length ? { recesses } : {}),
    ...(footprints.length ? { userFootprints: footprints } : {}),
    ...(stackup && !isDefaultStackupOptions(stackup)
      ? { stackup: { ...stackup, copperLayers: stackup.copperLayers ?? 2 } }
      : {}),
    ...(userTraces?.length ? { traces: [...userTraces] } : {}),
    ...(userVias?.length ? { vias: [...userVias] } : {}),
  }
  const assigned = assignedFootprintIds(
    nodes.map((n) => n.data),
    referencedUserParts,
  )
  const problem = boardAssignmentProblem(assigned)
  if (problem) throw new Error(problem)
  const hasBoard = Object.keys(board).length > 0 || assigned.size > 0
  if (hasBoard && referencedUserParts.length) {
    const portable = readProjectParts(referencedUserParts, true)
    if (!portable.ok) throw new Error(portable.reason)
  }
  const savedBoard = hasBoard
    ? readBoardFields(board, new Set(savedNodes.map((n) => n.id)), true)
    : undefined
  if (savedBoard && !savedBoard.ok) throw new Error(savedBoard.reason)
  return {
    format: CIRCUIT_FILE_FORMAT,
    version: hasBoard
      ? CIRCUIT_WITH_BOARD_VERSION
      : checked
        ? CIRCUIT_WITH_BLOCK_CHECKS_VERSION
        : CIRCUIT_FILE_VERSION,
    ...(savedTests.tests.length > 0 ? { simulationTests: savedTests.tests } : {}),
    ...(typeof projectAmbientC === 'number' ? { projectAmbientC } : {}),
    ...(sheet ? { sheet } : {}),
    ...savedBoard?.board,
    ...(referencedUserParts.length > 0 ? { userParts: referencedUserParts } : {}),
    ...(chipLayout && !isEmptyChipLayout(chipLayout) ? { chipLayout } : {}),
    nodes: savedNodes,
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
  return readCircuit(raw)
}

export function systemFile(system: SystemDesign): CircuitFile {
  const parsed = readSystem(structuredClone(system), readCircuit)
  if (!parsed.ok) throw new Error(parsed.reason)
  return {
    format: CIRCUIT_FILE_FORMAT,
    version: needsSystemLab(parsed.system)
      ? CIRCUIT_WITH_SYSTEM_LAB_VERSION
      : CIRCUIT_WITH_SYSTEM_VERSION,
    nodes: [],
    wires: [],
    system: parsed.system,
  }
}

function readCircuit(raw: unknown): DeserializeResult {
  if (typeof raw !== 'object' || raw === null) {
    return { ok: false, reason: 'Not a circuit file (expected a JSON object).' }
  }
  const file = raw as Record<string, unknown>
  if (
    file.format === CIRCUIT_FILE_FORMAT &&
    (file.version === CIRCUIT_WITH_SYSTEM_VERSION ||
      file.version === CIRCUIT_WITH_SYSTEM_LAB_VERSION)
  ) {
    if (
      !file.system ||
      !Array.isArray(file.nodes) ||
      file.nodes.length ||
      !Array.isArray(file.wires) ||
      file.wires.length ||
      Object.keys(file).some((k) => !['format', 'version', 'nodes', 'wires', 'system'].includes(k))
    )
      return {
        ok: false,
        reason:
          'Circuit-file versions 4 and 5 need a system and cannot mix in standalone circuit data.',
      }
    const parsed = readSystem(file.system, readCircuit)
    if (!parsed.ok) return parsed
    if (needsSystemLab(parsed.system) !== (file.version === CIRCUIT_WITH_SYSTEM_LAB_VERSION))
      return {
        ok: false,
        reason:
          'System file version mismatch. Scenarios, physical assembly and extended cable settings require version 5.',
      }
    return {
      ok: true,
      file: {
        format: CIRCUIT_FILE_FORMAT,
        version: file.version,
        nodes: [],
        wires: [],
        system: parsed.system,
      },
    }
  }
  if ('system' in file)
    return { ok: false, reason: 'A system requires circuit-file version 4 or 5.' }
  const savedTests = validateSimulationTests(file.simulationTests)
  if (!savedTests.ok) return savedTests
  if (savedTests.tests.length > 0) file.simulationTests = savedTests.tests
  else delete file.simulationTests
  if (file.format !== CIRCUIT_FILE_FORMAT) {
    return { ok: false, reason: 'Not a ChipBlocks circuit file (wrong or missing format field).' }
  }
  if (
    file.version !== CIRCUIT_FILE_VERSION &&
    file.version !== CIRCUIT_WITH_BLOCK_CHECKS_VERSION &&
    file.version !== CIRCUIT_WITH_BOARD_VERSION
  ) {
    return {
      ok: false,
      reason: `Unsupported circuit-file version ${String(file.version)} (this build reads versions 1 through 5).`,
    }
  }
  if (!Array.isArray(file.nodes) || !Array.isArray(file.wires)) {
    return { ok: false, reason: 'Circuit file is missing its nodes or wires list.' }
  }
  const partIds = new Set<string>()
  for (const n of file.nodes) {
    const node = n as Record<string, unknown>
    if (node && Object.hasOwn(node, 'networkGroup')) {
      const name = networkName(node.networkGroup)
      if (name) node.networkGroup = name
      else delete node.networkGroup
    }
    if (
      !isNonblankId(node?.id) ||
      !isNonblankId(node?.definition) ||
      typeof node?.x !== 'number' ||
      typeof node?.y !== 'number'
    ) {
      return { ok: false, reason: 'A part in the file is missing its id, type, or position.' }
    }
    if (partIds.has(node.id)) {
      return {
        ok: false,
        reason: `Duplicate part ID “${node.id}” makes the connections ambiguous. The file was left unchanged.`,
      }
    }
    partIds.add(node.id)
    if (node.block !== undefined) {
      const reason = blockStructureError(node.block, node.id)
      if (reason) return { ok: false, reason }
    }
  }
  const wireIds = new Set<string>()
  for (const w of file.wires) {
    const wire = w as Record<string, unknown>
    if (wire && Object.hasOwn(wire, 'netName')) {
      const name = networkName(wire.netName)
      if (name) wire.netName = name
      else delete wire.netName
    }
    if (
      !isNonblankId(wire?.id) ||
      !isNonblankId(wire?.source) ||
      !isNonblankId(wire?.target) ||
      (wire.sourceHandle != null && !isNonblankId(wire.sourceHandle)) ||
      (wire.targetHandle != null && !isNonblankId(wire.targetHandle))
    ) {
      return { ok: false, reason: 'A wire in the file is missing its id or endpoints.' }
    }
    if (wireIds.has(wire.id)) {
      return {
        ok: false,
        reason: `Duplicate wire ID “${wire.id}” makes the wiring ambiguous. The file was left unchanged.`,
      }
    }
    wireIds.add(wire.id)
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
    recesses,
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
  const strictBoard = file.version === CIRCUIT_WITH_BOARD_VERSION
  const board = readBoardFields(
    { placements, vScoredSides, boardProfile, recesses, userFootprints, stackup, traces, vias },
    partIds,
    strictBoard,
  )
  if (!board.ok) return board
  const loadedParts = readProjectParts(userParts, strictBoard)
  if (!loadedParts.ok) return loadedParts
  const cleanUserParts = loadedParts.parts
  if (strictBoard) {
    const assigned = assignedFootprintIds(base.nodes, cleanUserParts)
    const problem = boardAssignmentProblem(assigned)
    if (problem) return { ok: false, reason: problem }
    if (!Object.keys(board.board).length && !assigned.size)
      return { ok: false, reason: 'The project is missing its saved board data.' }
  }
  // Chip layout: a malformed layer (or malformed overrides inside it) is dropped, not a reason to reject
  // the circuit — the chip level just re-generates its floorplan fresh, exactly like an older file.
  const cleanChipLayout = sanitizeChipLayout(chipLayout)
  return {
    ok: true,
    file: {
      ...base,
      ...(ambientOk ? { projectAmbientC: projectAmbientC as number } : {}),
      ...(loadedSheet ? { sheet: loadedSheet } : {}),
      ...board.board,
      ...(cleanUserParts.length > 0 ? { userParts: cleanUserParts } : {}),
      ...(cleanChipLayout ? { chipLayout: cleanChipLayout } : {}),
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
    // Placed parts use _N and pasted parts use _pN.
    const digits = /_p?(\d+)$/.exec(n.id)?.[1]
    const count = Number(digits)
    if (Number.isSafeInteger(count)) max = Math.max(max, count)
  }
  return max
}
