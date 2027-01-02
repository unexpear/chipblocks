import { terminalKey } from '../runtime-contracts.ts'
import { BLOCK_MAX_DEPTH } from './block-persistence.ts'
import { type BlockData, type BlockPort, type DriveKind, isOutputDrive } from './blocks.ts'
import { netLabelName } from './network-names.ts'
import type { Parameters } from './part-defaults.ts'

/**
 * Output / driver-contention checks — the real "which outputs can be tied together" rules from logic
 * chips, microcontrollers, and shared buses.
 *
 * It runs on the CANVAS (block pins typed with a drive kind in the pinout editor + the wires between
 * them), BEFORE flattening, because it's the block PINS that carry the drive type. For each net — a
 * group of pins joined by wires — it gathers the OUTPUT pins and applies the textbook matrix:
 *
 *   - two+ outputs where ANY is push-pull → CONTENTION (error): one normal output drives high while
 *     another drives low = a dead short from the supply to ground. Only one push-pull per wire.
 *   - all open-collector / open-drain     → a wire-AND. Safe ONLY with a pull-up to the positive
 *     rail: we trace a resistor directly on the supply's + net AND, for indirect / multi-hop
 *     pull-ups, trust the solved bus voltage (a high bus = it is being pulled up). Neither → caution.
 *   - all tri-state                       → a shared bus. Only bad at the MOMENTS two are enabled at
 *     once, so we read each output's enable pin from the LIVE solved circuit (the `live` arg) and
 *     count how many are on: ≥2 on = real contention (error); enables unknown = caution.
 *   - one output + any inputs / passives  → fine (the normal case).
 *
 * Inputs and untyped pins never drive, so they never contend. One finding is returned per offending
 * net. Structural except for the tri-state enable levels, which come from the solve via `live`.
 */

export type ContentionCode =
  | 'output-contention'
  | 'open-collector-no-pullup'
  | 'tristate-contention'
  | 'tristate-bus'
  | 'mixed-output-bus'

export type ContentionFinding = {
  severity: 'error' | 'warning'
  code: ContentionCode
  message: string
  /** The output pins sharing the net — used to mark the involved blocks on the canvas. */
  pins: { nodeId: string; portId: string }[]
}

export type WiringNode = {
  id: string
  data?: {
    definition?: string
    label?: string
    networkGroup?: string
    parameters?: Parameters | undefined
    block?: Partial<Pick<BlockData, 'ports' | 'nodes' | 'edges'>> | undefined
  }
}
export type EdgeLike = {
  source: string
  sourceHandle?: string | null
  target: string
  targetHandle?: string | null
}

/** The live solved state a tri-state needs: each terminal's volts (keyed `${instId}/${terminal}`, the
 *  meter.tsx convention) + the logic threshold (≈ Vcc/2) that splits "high" from "low". */
export type LiveLevels = { terminalVoltages: ReadonlyMap<string, number>; threshold: number }

const SEP = ' '
// Only the node id needs escaping. Keep handles intact, including spaces and
// slashes, and retain the existing key format for ordinary ids.
export const endpointKey = (nodeId: string, handleId: string) =>
  `${nodeId.replaceAll('%', '%25').replaceAll(SEP, '%20')}${SEP}${handleId}`
export const nodeOfEndpoint = (endpoint: string) =>
  endpoint.slice(0, endpoint.indexOf(SEP)).replaceAll('%20', SEP).replaceAll('%25', '%')
export const handleOfEndpoint = (endpoint: string) => endpoint.slice(endpoint.indexOf(SEP) + 1)

/** Only wired symbols participate. Blank labels stay local, and a label named GND
 * remains distinct from a ground symbol until a real wire joins them. */
export function implicitNetLinks(nodes: readonly WiringNode[], edges: readonly EdgeLike[]) {
  const keys = new Map<string, string>()
  for (const { id, data } of nodes) {
    if (data?.definition === 'ground') keys.set(id, '')
    if (data?.definition !== 'net_label') continue
    const label = netLabelName(data.parameters)
    if (label) keys.set(id, label)
  }
  const links: EdgeLike[] = []
  if (keys.size < 2) return links
  const first = new Map<string, { source: string; sourceHandle: string }>()
  const visit = (node: string, handle: string) => {
    const key = keys.get(node)
    if (key === undefined) return
    keys.delete(node)
    const anchor = first.get(key)
    if (anchor) links.push({ ...anchor, target: node, targetHandle: handle })
    else first.set(key, { source: node, sourceHandle: handle })
  }
  for (const edge of edges) {
    if (!edge.sourceHandle || !edge.targetHandle) continue
    visit(edge.source, edge.sourceHandle)
    visit(edge.target, edge.targetHandle)
  }
  return links
}

/** Retain both sides of a block boundary so the connection checks see the
 * parent pin's contract as well as the wires and labels behind it. */
export function appendBlockLinks(links: EdgeLike[], id: string, block: Partial<BlockData>) {
  for (const port of block.ports ?? []) {
    links.push({
      source: id,
      sourceHandle: port.id,
      target: `${id}.${port.inner.nodeId}`,
      targetHandle: port.inner.handleId,
    })
  }
  for (const wire of block.edges ?? []) {
    links.push({
      source: `${id}.${wire.source}`,
      sourceHandle: wire.sourceHandle,
      target: `${id}.${wire.target}`,
      targetHandle: wire.targetHandle,
    })
  }
}

/** Union-find over wired endpoints → a rootOf() for any wired endpoint + the connected nets.
 *  Shared with the static-timing path tracer (timing-graph.ts), which walks these same nets. */
export function buildNets(
  edges: EdgeLike[],
  nodes: readonly WiringNode[] = [],
): {
  rootOf: (endpoint: string) => string | undefined
  groups: string[][]
} {
  const parent = new Map<string, string>()
  const find = (endpoint: string): string => {
    let root = endpoint
    let next = parent.get(root)
    while (next !== undefined && next !== root) {
      root = next
      next = parent.get(root)
    }
    parent.set(root, root)
    let cursor = endpoint
    while (cursor !== root) {
      const previous = parent.get(cursor)
      parent.set(cursor, root)
      if (previous === undefined) break
      cursor = previous
    }
    return root
  }
  const union = (a: string, b: string) => {
    parent.set(find(a), find(b))
  }
  const join = (e: EdgeLike) => {
    if (!e.sourceHandle || !e.targetHandle) return
    union(endpointKey(e.source, e.sourceHandle), endpointKey(e.target, e.targetHandle))
  }
  for (const edge of edges) join(edge)
  for (const link of implicitNetLinks(nodes, edges)) join(link)
  const groups = new Map<string, string[]>()
  for (const x of parent.keys()) {
    const root = find(x)
    const g = groups.get(root)
    if (g) g.push(x)
    else groups.set(root, [x])
  }
  const rootOf = (endpoint: string) => (parent.has(endpoint) ? find(endpoint) : undefined)
  return { rootOf, groups: [...groups.values()] }
}

/** enabled: true = driving now, false = high-Z now, undefined = can't tell (no enable set / no solve). */
type NetOutput = {
  nodeId: string
  portId: string
  drive: DriveKind
  enabled?: boolean
  /** The bus-voltage key (innerInstance/innerTerminal) for the live multi-hop pull-up check. */
  innerKey?: string
}

/**
 * Apply the driver-contention matrix to the output pins on ONE net. `hasPullUp` says whether a real
 * pull-up resistor to the positive rail was found (makes an open-collector bus safe); each tri-state
 * output carries its live `enabled` state. Returns null when there's no conflict.
 */
export function classifyNet(outputs: NetOutput[], hasPullUp = false): ContentionFinding | null {
  if (outputs.length < 2) return null
  const pins = outputs.map(({ nodeId, portId }) => ({ nodeId, portId }))
  const kinds = new Set(outputs.map((o) => o.drive))
  const n = outputs.length
  if (kinds.has('push_pull')) {
    return {
      severity: 'error',
      code: 'output-contention',
      message: `${n} outputs are wired together and at least one is a normal (push-pull) output — they fight: one drives high while another drives low, a dead short from the supply to ground. Only one push-pull output may drive a wire.`,
      pins,
    }
  }
  if (kinds.size === 1 && kinds.has('open_collector')) {
    if (hasPullUp) return null // a wire-AND WITH its pull-up — a correct design, no flag
    return {
      severity: 'warning',
      code: 'open-collector-no-pullup',
      message: `${n} open-collector / open-drain outputs share this wire (a wire-AND) with no pull-up resistor to the positive rail — the high level floats (it is undefined). Add a pull-up resistor.`,
      pins,
    }
  }
  if (kinds.size === 1 && kinds.has('tristate')) {
    const enabledNow = outputs.filter((o) => o.enabled === true).length
    if (enabledNow >= 2) {
      return {
        severity: 'error',
        code: 'tristate-contention',
        message: `${enabledNow} tri-state outputs are enabled (switched on) onto this bus at the same time — they fight, exactly like two normal outputs. Only one may be enabled at a time; the rest must be in high-Z.`,
        pins,
      }
    }
    if (outputs.some((o) => o.enabled === undefined)) {
      return {
        severity: 'warning',
        code: 'tristate-bus',
        message: `${n} tri-state outputs share this bus. Allowed, but only safe if exactly one is enabled at a time — set each output's enable pin (in the pinout editor) so this can be checked against the live circuit.`,
        pins,
      }
    }
    return null // every enable known and at most one on → safe in this state
  }
  return {
    severity: 'warning',
    code: 'mixed-output-bus',
    message: `${n} outputs of different open-bus types share this wire — make sure their drive types and pull-ups are compatible.`,
    pins,
  }
}

/** Is this tri-state output enabled right now? Reads its enable pin's solved level from `live`. */
function tristateEnabled(
  ports: BlockPort[],
  blockNodeId: string,
  enable: { pin: string; activeHigh: boolean },
  live: LiveLevels,
): boolean | undefined {
  const enablePort = ports.find((p) => p.id === enable.pin)
  if (enablePort === undefined) return undefined
  // The enable pin's inner terminal becomes world instance `${blockNodeId}.${innerNode}`, terminal
  // `innerHandle` (the flattenBlocks namespacing) — the meter.tsx terminalVoltages key.
  const key = terminalKey(`${blockNodeId}.${enablePort.inner.nodeId}`, enablePort.inner.handleId)
  const level = live.terminalVoltages.get(key)
  if (level === undefined) return undefined
  return enable.activeHigh ? level > live.threshold : level < live.threshold
}

export function hierarchyWiring(nodes: WiringNode[], edges: EdgeLike[]) {
  const devices: WiringNode[] = []
  const links = [...edges]
  const aliases = new Map<string, string>()
  const owners = new Map<string, string>()
  const visit = (node: WiringNode, depth: number, owner: string) => {
    devices.push(node)
    if (depth) owners.set(node.id, owner)
    const block = node.data?.block
    if (!block?.nodes || depth >= BLOCK_MAX_DEPTH) return
    // A primitive-only leaf has no other block drivers or implicit ties to trace.
    if (
      !block.nodes.some((n) => n.block || n.definition === 'net_label' || n.definition === 'ground')
    )
      return
    appendBlockLinks(links, node.id, block)
    for (const port of block.ports ?? []) {
      const key = endpointKey(node.id, port.id)
      const inner = endpointKey(`${node.id}.${port.inner.nodeId}`, port.inner.handleId)
      aliases.set(inner, aliases.get(key) ?? key)
    }
    for (const child of block.nodes)
      visit({ id: `${node.id}.${child.id}`, data: child }, depth + 1, owner)
  }
  for (const node of nodes) visit(node, 0, node.id)
  return { devices, links, aliases, owners }
}

/** Walk the canvas nets and return every output-contention finding (empty when all is well). */
export function detectOutputContention(
  nodes: WiringNode[],
  edges: EdgeLike[],
  live?: LiveLevels,
): ContentionFinding[] {
  const { devices, links, aliases } = hierarchyWiring(nodes, edges)
  const outputInfo = new Map<
    string,
    { drive: DriveKind; enabled: boolean | undefined; innerKey: string }
  >()
  for (const node of devices) {
    const ports = node.data?.block?.ports
    if (!ports) continue
    for (const port of ports) {
      if (!isOutputDrive(port.drive)) continue
      const key = endpointKey(node.id, port.id)
      const exposed = aliases.get(key) ?? key
      // A wrapper pin and the output it exposes are one driver.
      if (outputInfo.has(exposed)) continue
      const enabled =
        port.drive === 'tristate' && port.enable && live
          ? tristateEnabled(ports, node.id, port.enable, live)
          : undefined
      const innerKey = terminalKey(`${node.id}.${port.inner.nodeId}`, port.inner.handleId)
      outputInfo.set(exposed, { drive: port.drive, enabled, innerKey })
    }
  }
  if (outputInfo.size < 2) return []

  const { rootOf, groups } = buildNets(links, devices)
  const defOf = new Map(devices.map((n) => [n.id, n.data?.definition]))

  // Positive rails: the nets carrying a power source's + terminal — the only place a pull-up pulls to.
  const positiveRailRoots = new Set<string>()
  for (const node of devices) {
    if (node.data?.definition !== 'power_source') continue
    const root = rootOf(endpointKey(node.id, 'terminal_positive'))
    if (root !== undefined) positiveRailRoots.add(root)
  }

  // Resistor endpoints grouped by resistor — a pull-up is a resistor bridging a bus net to a + rail.
  const resistorEndpoints = new Map<string, string[]>()
  for (const group of groups) {
    for (const endpoint of group) {
      if (defOf.get(nodeOfEndpoint(endpoint)) !== 'resistor') continue
      const list = resistorEndpoints.get(nodeOfEndpoint(endpoint))
      if (list) list.push(endpoint)
      else resistorEndpoints.set(nodeOfEndpoint(endpoint), [endpoint])
    }
  }

  const netHasPullUp = (netRoot: string): boolean => {
    if (positiveRailRoots.size === 0) return false
    for (const endpoints of resistorEndpoints.values()) {
      const roots = endpoints.map((e) => rootOf(e)).filter((r): r is string => r !== undefined)
      if (roots.includes(netRoot) && roots.some((r) => r !== netRoot && positiveRailRoots.has(r))) {
        return true
      }
    }
    return false
  }

  const findings: ContentionFinding[] = []
  for (const group of groups) {
    const outputs: NetOutput[] = []
    for (const endpoint of group) {
      const info = outputInfo.get(endpoint)
      if (info === undefined) continue
      const output: NetOutput = {
        nodeId: nodeOfEndpoint(endpoint),
        portId: handleOfEndpoint(endpoint),
        drive: info.drive,
        innerKey: info.innerKey,
      }
      if (info.enabled !== undefined) output.enabled = info.enabled
      outputs.push(output)
    }
    if (outputs.length < 2) continue
    const first = group[0]
    const root = first === undefined ? undefined : rootOf(first)
    let pullUp = root !== undefined && netHasPullUp(root)
    if (!pullUp && live !== undefined) {
      // Indirect / multi-hop pull-up: the structural trace only sees a resistor sitting DIRECTLY on
      // the supply's + net. Trust the SOLVER for the rest — an open-collector output can only pull
      // LOW, so a bus that actually sits at logic HIGH must be pulled up (however many hops away).
      // Only the pure open-collector branch of classifyNet acts on this.
      const innerKey = outputs.map((o) => o.innerKey).find((k) => k !== undefined)
      const busVolts = innerKey === undefined ? undefined : live.terminalVoltages.get(innerKey)
      if (busVolts !== undefined && busVolts >= live.threshold) pullUp = true
    }
    const finding = classifyNet(outputs, pullUp)
    if (finding) findings.push(finding)
  }
  return findings
}
