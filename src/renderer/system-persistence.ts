import { savedParameterError, validBlockWaypoints } from './block-validation.ts'
import { tooBigFileToDrawReason } from './canvas-capacity.ts'
import type { CircuitFile, DeserializeResult } from './circuit-file.ts'
import { readAssembly } from './system-assembly-data.ts'
import { hasCableOptions, validCableOptions } from './system-cables.ts'
import type {
  Endpoint,
  SystemBoard,
  SystemCable,
  SystemConnector,
  SystemDesign,
  SystemPin,
} from './system-model.ts'
import { validScenarios } from './system-scenario-data.ts'
import { WIRE_GAUGES } from './wire-length.ts'

const record = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
const id = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && v.length <= 1024
const label = (v: unknown): v is string => id(v) && v.length <= 128
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

function list<T extends { id: string }>(
  value: unknown,
  limit: number,
  valid: (item: unknown) => item is T,
): value is T[] {
  return (
    Array.isArray(value) &&
    value.length <= limit &&
    value.every(valid) &&
    new Set(value.map((v) => v.id)).size === value.length
  )
}
function endpoint(v: unknown): v is Endpoint {
  return record(v) && id(v.boardId) && id(v.connectorId) && id(v.pinId)
}
function pin(v: unknown): v is SystemPin {
  return (
    record(v) &&
    id(v.id) &&
    label(v.label) &&
    id(v.partId) &&
    id(v.terminal) &&
    id(v.pad) &&
    id(v.footprintId) &&
    typeof v.required === 'boolean' &&
    typeof v.role === 'string' &&
    ['supply', 'load', 'return', 'input', 'output', 'passive'].includes(v.role) &&
    (v.domain === undefined || label(v.domain)) &&
    (v.voltageV === undefined || (finite(v.voltageV) && v.voltageV >= 0)) &&
    (v.maxCurrentA === undefined || (finite(v.maxCurrentA) && v.maxCurrentA > 0))
  )
}
function connector(v: unknown): v is SystemConnector {
  return (
    record(v) &&
    id(v.id) &&
    label(v.name) &&
    typeof v.kind === 'string' &&
    ['header', 'socket', 'plug', 'terminal'].includes(v.kind) &&
    (v.family === undefined || label(v.family)) &&
    (v.pitchMm === undefined || (finite(v.pitchMm) && v.pitchMm > 0)) &&
    list(v.pins, 128, pin)
  )
}
function board(
  v: unknown,
): v is Omit<SystemBoard, 'circuit'> & { circuit: Record<string, unknown> } {
  return (
    record(v) &&
    id(v.id) &&
    label(v.name) &&
    finite(v.x) &&
    finite(v.y) &&
    Math.abs(v.x) <= 1e6 &&
    Math.abs(v.y) <= 1e6 &&
    finite(v.revision) &&
    Number.isSafeInteger(v.revision) &&
    v.revision > 0 &&
    list(v.connectors, 64, connector) &&
    record(v.circuit)
  )
}
function cable(v: unknown): v is SystemCable {
  return (
    record(v) &&
    id(v.id) &&
    label(v.name) &&
    typeof v.kind === 'string' &&
    ['wire', 'ribbon', 'harness'].includes(v.kind) &&
    endpoint(v.from) &&
    endpoint(v.to) &&
    finite(v.lengthM) &&
    v.lengthM >= 0.001 &&
    v.lengthM <= 10000 &&
    validCableOptions(v) &&
    WIRE_GAUGES.some((g) => g.awg === v.gaugeAwg)
  )
}

/** Unresolved wires are editable design faults. Malformed records and ambiguous IDs cannot round-trip. */
export function readSystem(
  raw: unknown,
  readCircuit: (data: unknown) => DeserializeResult,
): { ok: true; system: SystemDesign } | { ok: false; reason: string } {
  if (!record(raw) || !list(raw.boards, 32, board))
    return {
      ok: false,
      reason: 'Invalid system board, connector or pin. Check names, limits and unique IDs.',
    }
  if (!list(raw.cables, 512, cable))
    return {
      ok: false,
      reason:
        'Invalid system cable. Check IDs, length, wire gauge, endpoints and electrical values.',
    }
  const boards: SystemBoard[] = []
  const combined: Pick<CircuitFile, 'nodes' | 'wires'> = { nodes: [], wires: [] }
  let pins = 0
  for (const item of raw.boards) {
    if ('system' in item.circuit || item.circuit.version === 4 || item.circuit.version === 5)
      return { ok: false, reason: 'A system cannot contain another system.' }
    const parsed = readCircuit(item.circuit)
    if (!parsed.ok) return { ok: false, reason: `${item.name} — ${parsed.reason}` }
    const file = parsed.file
    for (const node of file.nodes) {
      if (
        !id(node.id) ||
        !id(node.definition) ||
        !finite(node.x) ||
        !finite(node.y) ||
        (node.rotation !== undefined && !finite(node.rotation)) ||
        (node.footprintId !== undefined && !id(node.footprintId))
      )
        return { ok: false, reason: `${item.name} has an invalid part or placement.` }
      const problem = savedParameterError(node.id, node.parameters)
      if (problem) return { ok: false, reason: `${item.name} — ${problem}` }
    }
    for (const wire of file.wires) {
      if (
        !id(wire.id) ||
        !id(wire.source) ||
        !id(wire.target) ||
        [wire.sourceHandle, wire.targetHandle].some((h) => h != null && !id(h)) ||
        (wire.waypoints !== undefined && !validBlockWaypoints(wire.waypoints))
      )
        return { ok: false, reason: `${item.name} has a malformed schematic wire.` }
    }
    const size = tooBigFileToDrawReason(file)
    if (size) return { ok: false, reason: `${item.name} — ${size}` }
    for (const c of item.connectors) pins += c.pins.length
    if (pins > 2048) return { ok: false, reason: 'The system exceeds 2,048 connector pins.' }
    combined.nodes.push(...file.nodes)
    combined.wires.push(...file.wires)
    boards.push({ ...item, circuit: file })
  }
  const size = tooBigFileToDrawReason({
    nodes: combined.nodes,
    wires: [...combined.wires, ...raw.cables],
  })
  if (size) return { ok: false, reason: `Combined system — ${size}` }
  const system: SystemDesign = { boards, cables: raw.cables }
  if (raw.scenarios !== undefined) {
    if (!validScenarios(raw.scenarios))
      return {
        ok: false,
        reason:
          'Invalid system scenarios. Check the event times, ranges and sweep values. Use up to 8 scenarios and 8,000 steps including sweeps.',
      }
    system.scenarios = raw.scenarios
  }
  if (raw.assembly !== undefined) {
    try {
      system.assembly = readAssembly(raw.assembly, system)
    } catch (error) {
      return { ok: false, reason: String(error) }
    }
  }
  return { ok: true, system }
}

export function needsSystemLab(design: SystemDesign) {
  return design.assembly !== undefined || design.scenarios !== undefined || hasCableOptions(design)
}
