import { terminalKey } from '../runtime-contracts.ts'
import type { TimingPath } from '../static-timing.ts'
import {
  conflictingPorts,
  endpointPort,
  inspectionNets,
  type NetInspectorEdge,
  type NetInspectorNode,
  withDeclaredPorts,
} from './net-inspector.ts'
import { netLabelName, networkNames } from './network-names.ts'
import {
  type ContentionFinding,
  detectOutputContention,
  endpointKey,
  handleOfEndpoint,
  hierarchyWiring,
  implicitNetLinks,
  nodeOfEndpoint,
} from './output-contention.ts'
import type { PartReading } from './part-readings.ts'

export type NetworkRow = {
  id: string
  name: string
  aliases: string[]
  endpoints: string[]
  ownerByNode?: ReadonlyMap<string, string>
  wireIds: string[]
  drivers: string[]
  loads: string[]
  passiveCount: number
  unknownCount: number
  voltageMin: number | null
  voltageMax: number | null
  measuredEndpoints: number
  maxCurrent: number | null
  measuredWires: number
  recordedLengthM: number | null
  measuredLengths: number
  findings: ContentionFinding[]
  topology: 'attention' | 'source-connected' | 'no-declared-source' | 'unknown'
}

export function networkGroupSummaries(
  islands: string[][],
  rows: NetworkRow[],
  paths: TimingPath[],
) {
  const groupOf = new Map<string, string>()
  const summaries = new Map<
    string,
    {
      netCount: number
      endpointCount: number
      measuredEndpoints: number
      wireCount: number
      measuredWires: number
      voltageMin: number | null
      voltageMax: number | null
      currentMax: number | null
      timingPaths: number
      measuredTimingPaths: number
      delayMax: number | null
    }
  >()
  for (const island of islands) {
    const key = island[0]
    if (key === undefined) continue
    for (const id of island) groupOf.set(id, key)
    summaries.set(key, {
      netCount: 0,
      endpointCount: 0,
      measuredEndpoints: 0,
      wireCount: 0,
      measuredWires: 0,
      voltageMin: null,
      voltageMax: null,
      currentMax: null,
      timingPaths: 0,
      measuredTimingPaths: 0,
      delayMax: null,
    })
  }
  for (const row of rows) {
    const group = groupOf.get(nodeOfEndpoint(row.id))
    const summary = group === undefined ? undefined : summaries.get(group)
    if (!summary) continue
    summary.netCount++
    summary.endpointCount += row.endpoints.length
    summary.measuredEndpoints += row.measuredEndpoints
    summary.wireCount += row.wireIds.length
    summary.measuredWires += row.measuredWires
    if (row.voltageMin !== null)
      summary.voltageMin = Math.min(summary.voltageMin ?? row.voltageMin, row.voltageMin)
    if (row.voltageMax !== null)
      summary.voltageMax = Math.max(summary.voltageMax ?? row.voltageMax, row.voltageMax)
    if (row.maxCurrent !== null)
      summary.currentMax = Math.max(summary.currentMax ?? row.maxCurrent, row.maxCurrent)
  }
  for (const path of paths) {
    const group = groupOf.get(path.from)
    if (
      group === undefined ||
      groupOf.get(path.to) !== group ||
      path.gates.some((id) => groupOf.get(id) !== group)
    )
      continue
    const summary = summaries.get(group)
    if (!summary) continue
    summary.timingPaths++
    if (Number.isFinite(path.logicDelayMax) && path.logicDelayMax >= 0) {
      summary.measuredTimingPaths++
      summary.delayMax = Math.max(summary.delayMax ?? path.logicDelayMax, path.logicDelayMax)
    }
  }
  for (const summary of summaries.values()) {
    if (summary.measuredTimingPaths !== summary.timingPaths) summary.delayMax = null
  }
  return summaries
}

export function networkIslands(nodes: NetInspectorNode[], edges: NetInspectorEdge[]): string[][] {
  const adjacent = new Map(nodes.map((node) => [node.id, new Set<string>()]))
  const { devices, links, owners } = hierarchyWiring(nodes.map(withDeclaredPorts), edges)
  for (const edge of [...edges, ...implicitNetLinks(devices, links)]) {
    if (!edge.sourceHandle || !edge.targetHandle) continue
    const source = owners.get(edge.source) ?? edge.source
    const target = owners.get(edge.target) ?? edge.target
    if (!adjacent.has(source) || !adjacent.has(target)) continue
    adjacent.get(source)?.add(target)
    adjacent.get(target)?.add(source)
  }
  const visited = new Set<string>()
  const islands: string[][] = []
  for (const start of [...adjacent.keys()].sort()) {
    if (visited.has(start)) continue
    const queue = [start]
    visited.add(start)
    for (let index = 0; index < queue.length; index++) {
      for (const next of adjacent.get(queue[index] ?? '') ?? []) {
        if (visited.has(next)) continue
        visited.add(next)
        queue.push(next)
      }
    }
    islands.push(queue.sort())
  }
  return islands
}

export function networkOverview(
  nodes: NetInspectorNode[],
  edges: NetInspectorEdge[],
  voltages: ReadonlyMap<string, number>,
  // The live checker knows each enable level and the actual supply threshold.
  // Only standalone callers without a solve need the structural fallback.
  contentionFindings?: readonly ContentionFinding[],
): NetworkRow[] {
  const { resolved, nodeById, nets, rootOf, owners } = inspectionNets(nodes, edges)
  const rows = new Map<string, NetworkRow>()
  for (const { id, endpoints } of nets) {
    const root = rootOf(id)
    if (root === undefined) continue
    const drivers: string[] = []
    const loads: string[] = []
    let passiveCount = 0
    let unknownCount = 0
    const values: number[] = []
    const terminals = []
    for (const endpoint of endpoints) {
      const node = nodeById.get(nodeOfEndpoint(endpoint))
      const handle = handleOfEndpoint(endpoint)
      const runtime = endpointPort(node, handle)
      const { role } = runtime
      if (node?.data?.definition !== 'junction' && node?.data?.definition !== 'net_label')
        terminals.push({ runtime })
      if (role === 'load') loads.push(endpoint)
      else if (role === 'source') drivers.push(endpoint)
      else if (role === 'passive') passiveCount++
      else unknownCount++
      const value = voltages.get(terminalKey(nodeOfEndpoint(endpoint), handle))
      if (value !== undefined && Number.isFinite(value)) values.push(value)
    }
    const names = endpoints.map((endpoint) => {
      const node = nodeById.get(nodeOfEndpoint(endpoint))
      if (node?.data?.definition === 'net_label') {
        const name = netLabelName(node.data.parameters)
        if (name) return name
      }
      return `${node?.data?.label || nodeOfEndpoint(endpoint)}.${handleOfEndpoint(endpoint)}`
    })
    rows.set(root, {
      id,
      ...(owners.size ? { ownerByNode: owners } : {}),
      name: names.join(' ↔ '),
      aliases: [],
      endpoints,
      wireIds: [],
      drivers,
      loads,
      passiveCount,
      unknownCount,
      voltageMin: values.length ? values.reduce((low, value) => Math.min(low, value)) : null,
      voltageMax: values.length ? values.reduce((high, value) => Math.max(high, value)) : null,
      measuredEndpoints: values.length,
      maxCurrent: null,
      measuredWires: 0,
      recordedLengthM: null,
      measuredLengths: 0,
      findings: [],
      topology: conflictingPorts(terminals)
        ? 'attention'
        : unknownCount > 0
          ? 'unknown'
          : drivers.length > 0
            ? 'source-connected'
            : 'no-declared-source',
    })
  }
  for (const edge of edges) {
    if (!edge.sourceHandle || !edge.targetHandle) continue
    const root = rootOf(endpointKey(edge.source, edge.sourceHandle))
    const row = root === undefined ? undefined : rows.get(root)
    if (!row) continue
    row.aliases = networkNames([...row.aliases, edge.data?.netName])
    if (edge.id !== undefined) row.wireIds.push(edge.id)
    const length = edge.data?.lengthM
    if (typeof length === 'number' && Number.isFinite(length) && length >= 0) {
      row.recordedLengthM = (row.recordedLengthM ?? 0) + length
      row.measuredLengths++
    }
    const amps = edge.data?.amps
    if (typeof amps === 'number' && Number.isFinite(amps)) {
      row.measuredWires++
      row.maxCurrent = Math.max(row.maxCurrent ?? 0, Math.abs(amps))
    }
  }
  for (const finding of contentionFindings ?? detectOutputContention(resolved, edges)) {
    const pin = finding.pins[0]
    if (!pin) continue
    const root = rootOf(endpointKey(pin.nodeId, pin.portId))
    const row = root === undefined ? undefined : rows.get(root)
    if (!row) continue
    row.findings.push(finding)
    row.topology = 'attention'
  }
  return [...rows.values()]
    .map((row) => ({ ...row, wireIds: row.wireIds.sort() }))
    .sort((left, right) => left.id.localeCompare(right.id))
}

export function networkDeviceSummary(
  ids: readonly string[],
  readings: ReadonlyMap<string, PartReading>,
) {
  let powerMagnitude = 0
  let powerCount = 0
  let temperatureMax: number | null = null
  let temperatureCount = 0
  let minimumHeadroom: number | null = null
  let headroomCount = 0
  const uniqueIds = new Set(ids)
  for (const id of uniqueIds) {
    const reading = readings.get(id)
    if (reading?.power !== undefined && Number.isFinite(reading.power)) {
      powerMagnitude += Math.abs(reading.power)
      powerCount++
    }
    if (reading?.temperatureC === undefined || !Number.isFinite(reading.temperatureC)) continue
    temperatureMax = Math.max(temperatureMax ?? reading.temperatureC, reading.temperatureC)
    temperatureCount++
    if (reading.maxTemperatureC === undefined || !Number.isFinite(reading.maxTemperatureC)) continue
    const headroom = reading.maxTemperatureC - reading.temperatureC
    minimumHeadroom = Math.min(minimumHeadroom ?? headroom, headroom)
    headroomCount++
  }
  return {
    deviceCount: uniqueIds.size,
    powerMagnitude: powerCount > 0 && Number.isFinite(powerMagnitude) ? powerMagnitude : null,
    powerCount,
    temperatureMax,
    temperatureCount,
    minimumHeadroom,
    headroomCount,
  }
}

export function networkWirePath(
  edges: NetInspectorEdge[],
  start: string,
  destination: string,
  nodes: NetInspectorNode[] = [],
): string[] | null {
  const adjacent = new Map<string, { endpoint: string; wire: string | null }[]>()
  const add = (edge: NetInspectorEdge, wire: string | null) => {
    if (!edge.sourceHandle || !edge.targetHandle) return
    const source = endpointKey(edge.source, edge.sourceHandle)
    const target = endpointKey(edge.target, edge.targetHandle)
    const sourceHops = adjacent.get(source) ?? []
    sourceHops.push({ endpoint: target, wire })
    adjacent.set(source, sourceHops)
    const targetHops = adjacent.get(target) ?? []
    targetHops.push({ endpoint: source, wire })
    adjacent.set(target, targetHops)
  }
  for (const edge of [...edges].sort((left, right) =>
    (left.id ?? '').localeCompare(right.id ?? ''),
  )) {
    if (edge.id) add(edge, edge.id)
  }
  const { devices, links } = hierarchyWiring(nodes.map(withDeclaredPorts), edges)
  for (const link of links.slice(edges.length)) add(link, null)
  for (const link of implicitNetLinks(devices, links)) add(link, null)
  if (!adjacent.has(start) || !adjacent.has(destination)) return null
  const queue = [start]
  const previous = new Map<string, { endpoint: string; wire: string | null } | null>([
    [start, null],
  ])
  for (let index = 0; index < queue.length; index++) {
    const endpoint = queue[index]
    if (endpoint === undefined) continue
    if (endpoint === destination) {
      const path: string[] = []
      let cursor = destination
      while (cursor !== start) {
        const hop = previous.get(cursor)
        if (!hop) return null
        if (hop.wire !== null) path.push(hop.wire)
        cursor = hop.endpoint
      }
      return path.reverse()
    }
    for (const hop of adjacent.get(endpoint) ?? []) {
      if (previous.has(hop.endpoint)) continue
      previous.set(hop.endpoint, { endpoint, wire: hop.wire })
      queue.push(hop.endpoint)
    }
  }
  return null
}
