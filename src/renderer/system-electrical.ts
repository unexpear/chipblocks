/** Lower each board independently. Grounds and named rails only join on the board
 * that declared them. The only connections between boards are cable branches. */
import type { Instance, World } from '../cross-fk-validator.ts'
import type { Solution } from '../dc-solver.ts'
import { readScalarParam } from '../instance-params.ts'
import { worldWithCastLight } from '../light.ts'
import { canvasToWorld } from './canvas-to-world.ts'
import { circuitFileToFlow } from './circuit-flow.ts'
import { sourceTerminalCount } from './part-defaults.ts'
import { type CanvasWorld, canvasWorld } from './pipeline/canvas-world.ts'
import { checkedBlockCanvas, lightCastInputs } from './pipeline/solve-canvas.ts'
import {
  type Endpoint,
  endpointKey,
  type SystemAnalysis,
  type SystemBoard,
  type SystemDesign,
  type SystemPin,
} from './system-model.ts'

type WiredPin = { endpoint: Endpoint; pin: SystemPin; net: string }
type BoardModel = {
  board: SystemBoard
  prefix: string
  world: CanvasWorld
  inputs: Set<string>
  referenceAlias?: string
}
export type SystemWorld = {
  world: World
  boards: BoardModel[]
  pins: Map<string, WiredPin>
  ground?: string
  domains: Map<string, string>
}

export function terminalNet(inst: Instance, terminal: string) {
  return inst.connects?.find((c) => c.terminal === terminal)?.net
}

/** A self-edge records a port's physical net through exactly the same flattening,
 * tap expansion and custom pin mapping as a real wire, even on a bare terminal.
 * Remove these temporary edges before any stamping, DRC or solving. */
function lowerBoard(
  board: SystemBoard,
  prefix: string,
  wired: Set<string>,
  system: SystemWorld,
  analysis: SystemAnalysis,
) {
  const flow = circuitFileToFlow(board.circuit)
  const boardId = board.id
  const { diagnostics } = analysis
  if (!flow.ok) {
    diagnostics.push({ severity: 'error', boardId, code: 'board-size', message: flow.reason })
    return
  }
  // Check the original device before tapped stacks become separate cells or
  // a one-lead source gains an internal return bond. Both expansions would
  // make an old two-pad header appear to still fit after a board refresh.
  const mapped = new Set(board.connectors.flatMap((c) => c.pins.map((p) => p.partId)))
  for (const node of board.circuit.nodes) {
    if (
      node.definition === 'power_source' &&
      mapped.has(node.id) &&
      sourceTerminalCount(node.parameters) !== 2
    )
      diagnostics.push({
        severity: 'error',
        code: 'unsupported-header',
        boardId,
        message: `${board.name} · ${node.id} needs a two-terminal source to use a power header. Check the source lead count.`,
      })
  }
  // Validate the saved drawing before adding temporary probe edges to it.
  const { problems, wireProblems } = checkedBlockCanvas(flow.nodes, flow.edges)
  if (problems.length) {
    for (const problem of problems)
      diagnostics.push({
        severity: 'error',
        boardId,
        code: wireProblems.includes(problem) ? 'unmodeled-wire' : 'invalid-board-model',
        message: `${board.name} · ${problem}`,
      })
    return
  }
  const used = new Set([...flow.edges.map((e) => e.id), ...flow.nodes.map((n) => n.id)])
  const probes = new Map<string, { endpoint: Endpoint; pin: SystemPin }>()
  const inputs = new Set<string>()
  let next = 0
  for (const connector of board.connectors)
    for (const pin of connector.pins) {
      const endpoint = { boardId, connectorId: connector.id, pinId: pin.id }
      if (pin.role === 'load' && pin.terminal === 'terminal_positive') inputs.add(pin.partId)
      if (!wired.has(endpointKey(endpoint))) continue
      let id = `system_pin_${next++}`
      while (used.has(id) || used.has(`wire_${id}`)) id = `system_pin_${next++}`
      probes.set(id, { endpoint, pin })
      flow.edges.push({
        id,
        source: pin.partId,
        target: pin.partId,
        sourceHandle: pin.terminal,
        targetHandle: pin.terminal,
      })
    }
  const { world: raw, drawn } = canvasWorld(flow.nodes, flow.edges)
  const { positions, sources } = lightCastInputs(flow.nodes)
  const world: CanvasWorld = worldWithCastLight(raw, positions, sources)
  // User-defined behaviours can leave package pins unmapped. The canvas
  // omits those connections. A system sign-off cannot silently omit a wire.
  for (const [id, wire] of drawn) {
    if (!Number.isFinite(wire.ohms) || (wire.lengthM > 0 && wire.ohms <= 0))
      diagnostics.push({
        severity: 'error',
        code: 'invalid-wire-resistance',
        boardId,
        message: `${board.name} · wire ${id} has invalid resistance. Check the wire path and gauge.`,
      })
    if (!probes.has(id) && !world.instances.has(`wire_${id}`))
      diagnostics.push({
        severity: 'error',
        code: 'unmodeled-wire',
        boardId,
        message: `${board.name} · wire ${id} has an unmapped terminal.`,
      })
  }
  if (world.schematic)
    world.schematic.edges = world.schematic.edges.filter((e) => !e.id || !probes.has(e.id))
  for (const [id, { endpoint, pin }] of probes) {
    const probe = world.instances.get(`wire_${id}`)
    const net = probe && terminalNet(probe, 'terminal_a')
    if (!probe || !net) {
      diagnostics.push({
        severity: 'error',
        code: 'unmodeled-pin',
        boardId,
        endpoint,
        message: `${board.name} · ${pin.label} has no electrical terminal in the board model.`,
      })
      continue
    }
    world.instances.delete(probe.id)
    system.pins.set(endpointKey(endpoint), { endpoint, pin, net: prefix + net })
  }
  for (const net of world.nets.values())
    net.members = net.members.filter(
      (m) => !m.instance.startsWith('wire_') || !probes.has(m.instance.slice(5)),
    )
  // A two-lead battery used to simulate an input connector in isolation becomes
  // two passive terminals. Leave every other source in the physical circuit.
  for (const id of inputs)
    if (world.instances.get(id)?.definition !== 'power_source') inputs.delete(id)
  system.boards.push({ board, prefix, world, inputs })
}

function mergeBoard(
  system: SystemWorld,
  { board, prefix, world, inputs, referenceAlias }: BoardModel,
) {
  const combined = system.world
  const scope = (net: string) =>
    net === referenceAlias && system.ground ? system.ground : prefix + net
  const ambient = board.circuit.projectAmbientC
  for (const inst of world.instances.values()) {
    if (inputs.has(inst.id)) continue
    const id = prefix + inst.id
    const scoped: Instance = {
      ...inst,
      id,
      connects: (inst.connects ?? []).map((c) => ({ ...c, of: id, net: scope(c.net) })),
    }
    if (ambient !== undefined && readScalarParam(inst, 'ambient_temperature') === undefined)
      scoped.parameters = {
        ...inst.parameters,
        ambient_temperature: { value: { kind: 'scalar', amount: ambient, unit: 'celsius' } },
      }
    combined.instances.set(id, scoped)
  }
  for (const [key, tie] of world.tiePoints ?? [])
    combined.tiePoints?.set(prefix + key, { ...tie, net: scope(tie.net) })
  for (const net of world.nets.values()) {
    const id = scope(net.id)
    const scoped = {
      ...net,
      id,
      members: net.members
        .filter((m) => !inputs.has(m.instance))
        .map((m) => ({ ...m, instance: prefix + m.instance })),
    }
    if (net.type === 'ground' && id !== system.ground) delete scoped.type
    const existing = combined.nets.get(id)
    if (existing) existing.members.push(...scoped.members)
    else combined.nets.set(id, scoped)
  }
}

/** Each cable-connected group has one voltage reference. Disjoint groups
 * share only the matrix's zero coordinate. No pair linked by a wire (even
 * a single signal) gains a return path this way. */
function assignReferences(system: SystemWorld, design: SystemDesign, analysis: SystemAnalysis) {
  const adjacent = new Map(system.boards.map((b) => [b.board.id, new Set<string>()]))
  for (const { from, to } of design.cables) {
    if (!adjacent.has(from.boardId) || !adjacent.has(to.boardId)) continue
    adjacent.get(from.boardId)?.add(to.boardId)
    adjacent.get(to.boardId)?.add(from.boardId)
  }
  const assigned = new Set<string>()
  for (const { board } of system.boards) {
    if (assigned.has(board.id)) continue
    const group = new Set([board.id])
    for (const id of group) {
      assigned.add(id)
      for (const linked of adjacent.get(id) ?? []) group.add(linked)
    }
    const candidates = system.boards.flatMap((model) => {
      if (!group.has(model.board.id)) return []
      const ground = [...model.world.nets.values()].find((n) => n.type === 'ground')
      return ground ? [{ model, ground }] : []
    })
    const reference =
      candidates.find(({ model }) =>
        model.board.connectors.some((c) => c.pins.some((p) => p.role === 'supply')),
      ) ?? candidates[0]
    if (!reference) {
      analysis.diagnostics.push({
        severity: 'error',
        code: 'missing-reference',
        boardId: board.id,
        message: `${board.name} needs a ground reference in its group of connected boards.`,
      })
      continue
    }
    const { model, ground } = reference
    for (const id of group) system.domains.set(id, model.board.id)
    const scoped = model.prefix + ground.id
    if (!system.ground) system.ground = scoped
    else {
      model.referenceAlias = ground.id
      for (const pin of system.pins.values()) if (pin.net === scoped) pin.net = system.ground
    }
  }
  analysis.domains = system.domains
}

export function systemWorld(design: SystemDesign, analysis: SystemAnalysis): SystemWorld {
  const world = canvasToWorld([], [])
  world.tiePoints = new Map()
  const system: SystemWorld = { world, boards: [], pins: new Map(), domains: new Map() }
  const wired = new Set(design.cables.flatMap((c) => [endpointKey(c.from), endpointKey(c.to)]))
  for (const [i, board] of design.boards.entries())
    lowerBoard(board, `b${i + 1}/`, wired, system, analysis)
  assignReferences(system, design, analysis)
  for (const model of system.boards) mergeBoard(system, model)
  for (const cable of design.cables) {
    const a = system.pins.get(endpointKey(cable.from))
    const b = system.pins.get(endpointKey(cable.to))
    const reading = analysis.cables.get(cable.id)
    if (!a || !b || !reading) continue
    const id = `cable/${cable.id}`
    const connects = [
      { of: id, net: a.net, terminal: 'terminal_a' },
      { of: id, net: b.net, terminal: 'terminal_b' },
    ]
    for (const c of connects)
      world.nets.get(c.net)?.members.push({ instance: id, terminal: c.terminal })
    world.instances.set(id, {
      id,
      kind_ref: 'primitive_device',
      definition: 'wire',
      connects,
      parameters: {
        resistance: { value: { kind: 'scalar', amount: reading.resistanceOhm, unit: 'ohm' } },
      },
    })
  }
  return system
}

/** Restore the board's own device, wire and net IDs for the same pad and
 * copper checks as the PCB workspace. No standalone solve or assumed loads. */
export function boardSolution(
  { prefix, world, referenceAlias }: BoardModel,
  solution: Solution,
): Solution {
  function local<T>(keys: Iterable<string>, values: Map<string, T>) {
    const out = new Map<string, T>()
    for (const key of keys) {
      const value = values.get(prefix + key)
      if (value !== undefined) out.set(key, value)
    }
    return out
  }
  const nodes = local(world.nets.keys(), solution.nodes)
  if (referenceAlias && solution.ground) nodes.set(referenceAlias, 0)
  return {
    ...solution,
    nodes,
    branches: local(world.instances.keys(), solution.branches),
    terminalCurrents: local(world.instances.keys(), solution.terminalCurrents ?? new Map()),
    ground:
      referenceAlias ??
      (solution.ground?.startsWith(prefix) ? solution.ground.slice(prefix.length) : undefined),
  }
}
