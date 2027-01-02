import {
  asBlockId,
  asDiagnosticId,
  asNetId,
  asSubgraphId,
  asTerminalId,
  endpointId,
  type RuntimeDiagnostic,
  type RuntimeEndpoint,
  type RuntimeNet,
  type RuntimePort,
  type RuntimeWhySystem,
  runtimePortOf,
} from '../runtime-contracts.ts'
import { type RuntimeWhyNode, whyExplanation, whySystemFor } from '../runtime-why.ts'
import type { DriveKind } from './blocks.ts'
import { netLabelName } from './network-names.ts'
import {
  buildNets,
  type ContentionFinding,
  detectOutputContention,
  endpointKey,
  handleOfEndpoint,
  hierarchyWiring,
  type LiveLevels,
  type WiringNode as NetInspectorNode,
  nodeOfEndpoint,
} from './output-contention.ts'
import { resolveUserPart } from './user-parts.ts'

export type { NetInspectorNode }

export type NetInspectorEdge = {
  id?: string
  source: string
  sourceHandle?: string | null
  target: string
  targetHandle?: string | null
  data?: {
    amps?: unknown
    netName?: unknown
    drop?: unknown
    lengthM?: unknown
    ohms?: unknown
  }
}

export type NetEndpointRole = 'driver' | 'load' | 'passive' | 'unknown'

export type NetEndpoint = {
  nodeId: string
  nodeLabel: string
  definition: string
  portId: string
  portLabel: string
  role: NetEndpointRole
  drive?: DriveKind
  runtime: RuntimeEndpoint
}

export type NetStatus = 'contended' | 'attention' | 'driven' | 'undriven' | 'passive'

export type NetInspection = {
  root: string
  endpoints: NetEndpoint[]
  wires: {
    id: string
    amps: number | null
    drop: number | null
    lengthM: number | null
    ohms: number | null
  }[]
  drivers: NetEndpoint[]
  loads: NetEndpoint[]
  passives: NetEndpoint[]
  findings: ContentionFinding[]
  status: NetStatus
  currentA: number | null
  voltageDropV: number | null
  lengthM: number | null
  resistanceOhm: number | null
  nextStep: string
  net: RuntimeNet
  diagnostics: RuntimeDiagnostic[]
  why: RuntimeWhySystem
}

const endpointOf = (nodeId: string, handle: string | null | undefined): string | null =>
  handle ? endpointKey(nodeId, handle) : null

const finite = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null

const passiveDefinitions = new Set([
  'resistor',
  'capacitor',
  'inductor',
  'diode',
  'led',
  'transformer',
  'switch',
  'fuse',
  'junction',
  'net_label',
  'ground',
])

export function withDeclaredPorts(node: NetInspectorNode): NetInspectorNode {
  if (node.data?.block || !node.data?.definition) return node
  const block = resolveUserPart(node.data.definition)?.internal
  return block ? { ...node, data: { ...node.data, block } } : node
}

export function endpointPort(node: NetInspectorNode | undefined, id: string): RuntimePort {
  const definition = node?.data?.definition ?? ''
  const blockPort = node?.data?.block?.ports?.find((port) => port.id === id)
  const pin = resolveUserPart(definition)?.pins.find((candidate) => candidate.id === id)
  const label = definition === 'net_label' ? netLabelName(node?.data?.parameters) : pin?.name
  const port = runtimePortOf(blockPort ?? { id, label: label ?? id.replaceAll('_', ' ') })
  if (port.role !== 'unknown') return port
  if (port.direction === 'input') return { ...port, role: 'load' }
  if (port.direction === 'output') return { ...port, role: 'source' }
  if (port.direction === 'bidirectional') return port
  switch (pin?.electrical) {
    case 'input':
    case 'power_in':
      return { ...port, role: 'load', direction: 'input' }
    case 'output':
    case 'power_out':
      return { ...port, role: 'source', direction: 'output' }
    case 'passive':
      return { ...port, role: 'passive' }
    case 'bidirectional':
      return { ...port, direction: 'bidirectional' }
    default:
      if (blockPort || pin) return port
      if (definition === 'power_source') return { ...port, role: 'source' }
      if (passiveDefinitions.has(definition)) return { ...port, role: 'passive' }
      return port
  }
}

// Keep the canvas identity for selection. Only expand the nets that reach a
// visible wire, and count a block pin and its inner terminal once.
export function inspectionNets(nodes: NetInspectorNode[], edges: NetInspectorEdge[]) {
  const resolved = nodes.map(withDeclaredPorts)
  const { devices, links, aliases, owners } = hierarchyWiring(resolved, edges)
  const nodeById = new Map(devices.map((node) => [node.id, node]))
  const { groups, rootOf } = buildNets(links, devices)
  const visible = new Set<string>()
  for (const edge of edges) {
    if (!edge.sourceHandle || !edge.targetHandle) continue
    visible.add(endpointKey(edge.source, edge.sourceHandle))
    visible.add(endpointKey(edge.target, edge.targetHandle))
  }
  const nets = groups.flatMap((group) => {
    const id = group.filter((key) => visible.has(key)).sort()[0]
    if (!id) return []
    const endpoints = group.filter((key) => !aliases.has(key)).sort()
    return [{ id, endpoints }]
  })
  return { resolved, nodeById, nets, rootOf, owners }
}

const nextStepFor = (
  status: NetStatus,
  drivers: readonly NetEndpoint[],
  loads: readonly NetEndpoint[],
  diagnostic?: RuntimeDiagnostic,
): string => {
  if (diagnostic !== undefined) return diagnostic.message
  if (status === 'attention')
    return 'Check the unknown pin roles before deciding which part drives this connection.'
  if (status === 'passive') {
    return 'Inspect the readings and connected components. A passive connection can carry current through other parts of the circuit.'
  }
  if (drivers.length > 0 && loads.length === 0) {
    return 'Inspect whether this driven net is missing its intended load.'
  }
  return 'Inspect the listed loads and the wire current or voltage drop for the affected endpoint.'
}

const endpointTarget = (
  endpoint: NetEndpoint,
): {
  blockId: NetEndpoint['runtime']['blockId']
  terminalId: NetEndpoint['runtime']['terminalId']
} => ({
  blockId: endpoint.runtime.blockId,
  terminalId: endpoint.runtime.terminalId,
})

export function conflictingPorts<T extends { runtime: Pick<RuntimePort, 'domain' | 'unit'> }>(
  endpoints: readonly T[],
) {
  for (const field of ['domain', 'unit'] as const) {
    const left = endpoints.find((item) => item.runtime[field] !== 'unknown')
    if (!left) continue
    const right = endpoints.find(
      (item) => item.runtime[field] !== 'unknown' && item.runtime[field] !== left.runtime[field],
    )
    if (right) return { field, left, right }
  }
}

function incompatibleConnectionDiagnostic(
  root: string,
  endpoints: readonly NetEndpoint[],
): RuntimeDiagnostic | undefined {
  const conflict = conflictingPorts(endpoints)
  if (!conflict) return
  const { field, left, right } = conflict
  const reason = `${field} ${left.runtime[field]} cannot connect directly to ${right.runtime[field]}`
  const target = {
    netId: asNetId(root),
    blockId: left.runtime.blockId,
    terminalId: left.runtime.terminalId,
  }
  return {
    id: asDiagnosticId(`incompatible-connection-${root}`),
    code: 'incompatible-connection',
    severity: 'error',
    state: 'failed',
    message: `Incompatible connection: ${left.nodeLabel} · ${left.portLabel} and ${right.nodeLabel} · ${right.portLabel} — ${reason}.`,
    target,
    repair: {
      action: 'select',
      message: 'Select the affected terminals and correct their domain or unit before rerunning.',
      target,
    },
  }
}

function missingDriverDiagnostic(root: string, endpoint: NetEndpoint): RuntimeDiagnostic {
  const target = { netId: asNetId(root), ...endpointTarget(endpoint) }
  return {
    id: asDiagnosticId(`missing-required-input-${root}`),
    code: 'missing-required-input',
    severity: 'warning',
    state: 'blocked',
    message: `Required input ${endpoint.nodeLabel} · ${endpoint.portLabel} has no driver on this net. Inspect for a missing source or enabled driver.`,
    target,
    repair: {
      action: 'connect',
      message: 'Connect a valid source or enable the intended driver, then rerun the analysis.',
      target,
    },
  }
}

export function inspectNet(
  nodes: NetInspectorNode[],
  edges: NetInspectorEdge[],
  selectedEndpoint: string,
  live?: LiveLevels,
): NetInspection | null {
  const { resolved, nodeById, nets, rootOf } = inspectionNets(nodes, edges)
  const selectedRoot = rootOf(selectedEndpoint)
  if (selectedRoot === undefined) return null
  const group = nets.find((candidate) => rootOf(candidate.id) === selectedRoot)
  if (group === undefined) return null
  const root = group.id
  const endpoints = group.endpoints
    .map((endpoint) => {
      const nodeId = nodeOfEndpoint(endpoint)
      const portId = handleOfEndpoint(endpoint)
      const node = nodeById.get(nodeId)
      const runtimePort = endpointPort(node, portId)
      const role: NetEndpointRole = runtimePort.role === 'source' ? 'driver' : runtimePort.role
      const portLabel = runtimePort.name
      const runtime: RuntimeEndpoint = {
        id: endpointId(asBlockId(nodeId), asTerminalId(portId)),
        blockId: asBlockId(nodeId),
        terminalId: asTerminalId(portId),
        netId: asNetId(root),
        label: portLabel,
        domain: runtimePort.domain,
        role: runtimePort.role,
        direction: runtimePort.direction,
        unit: runtimePort.unit,
        ...(runtimePort.drive === undefined ? {} : { drive: runtimePort.drive }),
      }
      return {
        nodeId,
        nodeLabel: node?.data?.label ?? nodeId,
        definition: node?.data?.definition ?? 'unknown',
        portId,
        portLabel,
        role,
        runtime,
        ...(runtimePort.drive === undefined ? {} : { drive: runtimePort.drive }),
      }
    })
    .sort((a, b) => a.runtime.id.localeCompare(b.runtime.id))
  const netEdges = edges
    .filter((edge) => {
      const source = endpointOf(edge.source, edge.sourceHandle)
      const target = endpointOf(edge.target, edge.targetHandle)
      return (
        source !== null &&
        target !== null &&
        rootOf(source) === selectedRoot &&
        rootOf(target) === selectedRoot
      )
    })
    .map((edge, index) => ({
      id: edge.id ?? `wire-${index + 1}`,
      amps: finite(edge.data?.amps),
      drop: finite(edge.data?.drop),
      lengthM: finite(edge.data?.lengthM),
      ohms: finite(edge.data?.ohms),
    }))
  const findings = detectOutputContention(resolved, edges, live).filter((finding) =>
    finding.pins.some((pin) => rootOf(endpointKey(pin.nodeId, pin.portId)) === selectedRoot),
  )
  const drivers = endpoints.filter((endpoint) => endpoint.role === 'driver')
  const loads = endpoints.filter((endpoint) => endpoint.role === 'load')
  const passives = endpoints.filter((endpoint) => endpoint.role === 'passive')
  const unknown = endpoints.filter((endpoint) => endpoint.role === 'unknown')
  const currentA = netEdges.reduce<number | null>((max, wire) => {
    if (wire.amps === null) return max
    return max === null ? Math.abs(wire.amps) : Math.max(max, Math.abs(wire.amps))
  }, null)
  const voltageDropV = netEdges.reduce<number | null>((max, wire) => {
    if (wire.drop === null) return max
    return max === null ? Math.abs(wire.drop) : Math.max(max, Math.abs(wire.drop))
  }, null)
  const lengthM = netEdges.reduce<number | null>((sum, wire) => {
    if (wire.lengthM === null) return sum
    return (sum ?? 0) + wire.lengthM
  }, null)
  const resistanceOhm = netEdges.reduce<number | null>((sum, wire) => {
    if (wire.ohms === null) return sum
    return (sum ?? 0) + wire.ohms
  }, null)
  const hasError = findings.some((finding) => finding.severity === 'error')
  const hasWarning = findings.some((finding) => finding.severity === 'warning')
  // Wire junctions and labels carry the net's signal without declaring their own domain.
  const terminals = endpoints.filter(
    (endpoint) => endpoint.definition !== 'junction' && endpoint.definition !== 'net_label',
  )
  const domain = terminals[0]?.runtime.domain ?? 'electrical'
  const mixed = terminals.some((endpoint) => endpoint.runtime.domain !== domain)
  if (!mixed) {
    for (const endpoint of endpoints) endpoint.runtime.domain = domain
  }
  const incompatibility = incompatibleConnectionDiagnostic(root, terminals)
  const status: NetStatus = hasError
    ? 'contended'
    : hasWarning || incompatibility !== undefined
      ? 'attention'
      : drivers.length > 0
        ? 'driven'
        : loads.length > 0
          ? 'undriven'
          : unknown.length > 0
            ? 'attention'
            : 'passive'
  const diagnostics: RuntimeDiagnostic[] = findings.map((finding, index) => {
    const pin = finding.pins[0]
    const target = {
      netId: asNetId(root),
      ...(pin === undefined
        ? {}
        : { blockId: asBlockId(pin.nodeId), terminalId: asTerminalId(pin.portId) }),
    }
    return {
      id: asDiagnosticId(`${finding.code}-${root}-${index + 1}`),
      code: finding.code,
      severity: finding.severity,
      state: finding.severity === 'error' ? 'failed' : 'waiting',
      message: finding.message,
      target,
      repair: {
        action: 'select',
        message: 'Select the affected output pins and inspect the net.',
        target,
      },
    }
  })
  if (incompatibility !== undefined) diagnostics.unshift(incompatibility)
  if (status === 'undriven' && loads[0]) diagnostics.push(missingDriverDiagnostic(root, loads[0]))
  const causeDiagnostic = diagnostics.find((item) => item.state === 'failed') ?? diagnostics[0]
  const nextStep = nextStepFor(status, drivers, loads, causeDiagnostic)
  const net: RuntimeNet = {
    id: asNetId(root),
    subgraphId: asSubgraphId(`net:${root}`),
    domain: mixed ? 'mixed' : domain,
    endpoints: endpoints.map((endpoint) => endpoint.runtime),
    driverCount: drivers.length,
    loadCount: loads.length,
    passiveCount: passives.length,
    status,
    state:
      causeDiagnostic?.state ??
      (status === 'attention'
        ? 'waiting'
        : status === 'passive' && currentA === null && voltageDropV === null
          ? 'ready'
          : 'complete'),
    nextStep,
    readings: {
      current: { value: currentA, unit: 'ampere' },
      voltageDrop: { value: voltageDropV, unit: 'volt' },
      length: { value: lengthM, unit: 'unknown' },
      resistance: { value: resistanceOhm, unit: 'ohm' },
    },
    diagnostics,
  }
  const source = drivers[0]
  const device = loads[0] ?? unknown[0] ?? passives[0]
  const terminal = source ?? device
  const path: RuntimeWhyNode[] = [
    ...(source === undefined
      ? []
      : [
          {
            kind: 'source' as const,
            label: source.nodeLabel,
            state: 'complete' as const,
            target: endpointTarget(source),
          },
        ]),
    ...(terminal === undefined
      ? []
      : [
          {
            kind: 'terminal' as const,
            label: terminal.portLabel,
            state: 'complete' as const,
            target: endpointTarget(terminal),
          },
        ]),
    {
      kind: 'net' as const,
      label: `net ${root}`,
      state: net.state,
      target: { netId: net.id, subgraphId: net.subgraphId },
      detail: `${drivers.length} driver(s), ${loads.length} load(s), ${passives.length} passive endpoint(s), ${unknown.length} unknown`,
    },
    ...(device === undefined
      ? []
      : [
          {
            kind: 'device-state' as const,
            label: device.nodeLabel,
            state: net.state,
            target: endpointTarget(device),
          },
        ]),
    {
      kind: 'output' as const,
      label: status,
      state: net.state,
      target: { netId: net.id },
      detail: nextStep,
    },
  ]
  const cause =
    causeDiagnostic === undefined
      ? undefined
      : {
          kind:
            causeDiagnostic.code === 'incompatible-connection'
              ? ('incompatible-connection' as const)
              : causeDiagnostic.code.includes('missing')
                ? ('missing-driver' as const)
                : ('contention' as const),
          message: causeDiagnostic.message,
          ...(causeDiagnostic.target === undefined ? {} : { target: causeDiagnostic.target }),
          ...(causeDiagnostic.repair === undefined ? {} : { repair: causeDiagnostic.repair }),
          ...(drivers.length === 0
            ? {}
            : {
                sources: drivers.map((driver) => ({
                  blockId: driver.runtime.blockId,
                  terminalId: driver.runtime.terminalId,
                })),
              }),
        }
  const why = whySystemFor([
    whyExplanation({
      id: `net-${root}`,
      state: net.state,
      summary: nextStep,
      path,
      ...(cause === undefined ? {} : { cause }),
      diagnostics,
      transitions: [
        { from: 'ready', to: 'active', detail: `Inspecting net ${root}.` },
        { from: 'active', to: net.state, detail: nextStep },
      ],
      observations: [
        {
          source: 'net-inspector',
          label: 'wire current',
          detail: 'Maximum absolute current recorded on this net.',
          target: { netId: net.id },
          quantity: net.readings.current,
        },
        {
          source: 'net-inspector',
          label: 'wire voltage drop',
          detail: 'Maximum absolute drop recorded on this net.',
          target: { netId: net.id },
          quantity: net.readings.voltageDrop,
        },
      ],
    }),
  ])
  net.why = why
  return {
    root,
    endpoints,
    wires: netEdges,
    drivers,
    loads,
    passives,
    findings,
    status,
    currentA,
    voltageDropV,
    lengthM,
    resistanceOhm,
    nextStep,
    net,
    diagnostics,
    why,
  }
}
