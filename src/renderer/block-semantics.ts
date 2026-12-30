import {
  declaredPortDirection,
  portContractProblems,
  resolvedBlockPort,
} from './block-contracts.ts'
import { blockStructureError } from './block-validation.ts'
import type { BlockData, BlockPort } from './blocks.ts'
import { buildNets, endpointKey } from './output-contention.ts'
import { defaultParameters } from './part-defaults.ts'
import { hasTerminalDefinition, terminalsOf } from './symbols.tsx'

export function blockConnectionProblems(
  nodes: readonly { id: string; block?: BlockData | undefined }[],
  edges: Parameters<typeof buildNets>[0],
): string[] {
  const ports = new Map<string, { path: string; port: BlockPort }>()
  const blocks: { id: string; block: BlockData }[] = []
  let typedPins = 0
  const problems: string[] = []
  const nodeById = new Map(nodes.map((node) => [node.id, node]))
  const identities = new Set<string>()
  const visit = (node: { id: string; block?: BlockData | undefined }, prefix: string) => {
    const identity = `${prefix}${node.id}`
    if (identities.has(identity)) problems.push(`Ambiguous flattened identifier: ${identity}.`)
    identities.add(identity)
    if (!node.block) return
    blocks.push({ id: identity, block: node.block })
    for (const port of node.block.ports) {
      if (port.domain || (port.unit && port.unit !== 'unknown')) typedPins++
      ports.set(endpointKey(identity, port.id), { path: `${identity}/${port.id}`, port })
    }
    for (const child of node.block.nodes) visit(child, `${identity}.`)
  }
  for (const node of nodes) visit(node, '')
  for (const edge of edges) {
    for (const [nodeId, handle] of [
      [edge.source, edge.sourceHandle],
      [edge.target, edge.targetHandle],
    ] as const) {
      if (nodeById.get(nodeId)?.block && !ports.has(endpointKey(nodeId, handle ?? '')))
        problems.push(
          `${nodeId}/${handle ?? '(missing)'}: wire references a nonexistent block port.`,
        )
    }
  }
  if (typedPins < 2) return problems
  // Follow aliases and real wires together, including untyped boundaries in older files.
  // Never join two pins merely because they belong to the same device.
  const links = [...edges]
  for (const { id, block } of blocks) {
    for (const port of block.ports) {
      links.push({
        source: id,
        sourceHandle: port.id,
        target: `${id}.${port.inner.nodeId}`,
        targetHandle: port.inner.handleId,
      })
    }
    for (const wire of block.edges) {
      links.push({
        source: `${id}.${wire.source}`,
        sourceHandle: wire.sourceHandle,
        target: `${id}.${wire.target}`,
        targetHandle: wire.targetHandle,
      })
    }
  }
  for (const group of buildNets(links).groups) {
    for (const field of ['domain', 'unit'] as const) {
      let first: { path: string; value: string } | undefined
      for (const key of group) {
        const pin = ports.get(key)
        const value = pin?.port[field]
        if (!pin || !value || value === 'unknown') continue
        first ??= { path: pin.path, value }
        if (value === first.value) continue
        problems.push(
          `${first.path} ↔ ${pin.path}: ${field} ${first.value} cannot connect directly to ${value}.`,
        )
        break
      }
    }
  }
  return problems
}

export function blockSemanticProblems(block: BlockData, path: string): string[] {
  const structural = blockStructureError(block, path)
  if (structural) return [structural]
  const problems: string[] = []
  const visit = (current: BlockData, parent: string) => {
    const terminals = new Map<string, Set<string>>()
    for (const node of current.nodes) {
      const defaults = defaultParameters(node.definition)
      for (const [key, entry] of Object.entries(node.parameters ?? {})) {
        const expected = defaults[key]?.value
        const actual = entry.value
        if (expected && typeof expected === 'object' && actual && typeof actual === 'object') {
          const expectedUnit = (expected as { unit?: string }).unit
          const actualUnit = (actual as { unit?: string }).unit
          if (expectedUnit && actualUnit !== expectedUnit)
            problems.push(
              `${parent}/${node.id}: parameter ${key} requires ${expectedUnit}, not ${actualUnit}. Implicit conversion is not supported.`,
            )
        } else if (expected !== undefined && typeof actual !== typeof expected) {
          problems.push(
            `${parent}/${node.id}: parameter ${key} has a different value type from its device definition.`,
          )
        }
      }
      if (node.block) {
        terminals.set(node.id, new Set(node.block.ports.map((port) => port.id)))
        visit(node.block, `${parent}/${node.id}`)
      } else if (hasTerminalDefinition(node.definition)) {
        terminals.set(
          node.id,
          new Set(terminalsOf(node.definition, node.parameters).map((port) => port.id)),
        )
      } else {
        problems.push(
          `${parent}/${node.id}: terminal definition ${node.definition} is unavailable; fallback drawing pins do not validate a model.`,
        )
      }
    }
    const check = (nodeId: string, handle: string | null, location: string) => {
      if (!terminals.get(nodeId)?.has(handle ?? ''))
        problems.push(`${parent}/${location}: unknown terminal ${nodeId}/${handle ?? '(missing)'}.`)
    }
    for (const edge of current.edges) {
      check(edge.source, edge.sourceHandle, edge.id)
      check(edge.target, edge.targetHandle, edge.id)
    }
    for (const port of current.ports) {
      check(port.inner.nodeId, port.inner.handleId, port.id)
      for (const problem of portContractProblems(port))
        problems.push(`${parent}/${port.id}: ${problem}`)
      if (port.domain && !['electrical', 'digital', 'control'].includes(port.domain))
        problems.push(
          `${parent}/${port.id}: ${port.domain} ports are not supported by the electrical block connection model.`,
        )
      const direction = declaredPortDirection(port)
      if (direction !== 'input' && direction !== 'output') continue
      const child = current.nodes.find((node) => node.id === port.inner.nodeId)?.block
      const inner = child?.ports.find((candidate) => candidate.id === port.inner.handleId)
      if (!child || !inner) continue
      const nested = declaredPortDirection(resolvedBlockPort(child, inner))
      if ((nested === 'input' || nested === 'output') && direction !== nested)
        problems.push(
          `${parent}/${port.id}: declared ${direction} conflicts with nested ${nested} ${port.inner.nodeId}/${inner.id}.`,
        )
    }
  }
  visit(block, path)
  return problems.concat(blockConnectionProblems([{ id: path, block }], []))
}
