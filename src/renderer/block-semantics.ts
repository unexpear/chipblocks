import {
  declaredPortDirection,
  portContractProblems,
  resolvedBlockPort,
} from './block-contracts.ts'
import { blockStructureError } from './block-validation.ts'
import type { BlockData, BlockPort } from './blocks.ts'
import { appendBlockLinks, buildNets, type EdgeLike, endpointKey } from './output-contention.ts'
import { defaultParameters, type Parameters as PartParameters } from './part-defaults.ts'
import { hasTerminalDefinition, terminalsOf } from './symbols.tsx'

type ConnectionNode = {
  id: string
  definition?: string
  parameters?: PartParameters | undefined
  block?: BlockData | undefined
}

function terminalIds(node: ConnectionNode) {
  if (node.block) return new Set(node.block.ports.map((port) => port.id))
  if (node.definition === 'junction') return new Set(['tie'])
  if (!node.definition || !hasTerminalDefinition(node.definition)) return undefined
  return new Set(terminalsOf(node.definition, node.parameters).map((port) => port.id))
}

// Validate the original endpoints before flattening can discard a damaged wire.
export function wireEndpointProblems(
  nodes: readonly ConnectionNode[],
  edges: readonly (EdgeLike & { id: string })[],
): string[] {
  if (!edges.length) return []
  const terminals = new Map(
    nodes.map((node) => [
      node.id,
      { definition: node.definition, ids: node.block ? null : terminalIds(node) },
    ]),
  )
  const seen = new Set<string>()
  const problems: string[] = []
  for (const edge of edges) {
    if (seen.has(edge.id)) problems.push(`Duplicate wire identifier: ${edge.id}.`)
    seen.add(edge.id)
    for (const [node, pin] of [
      [edge.source, edge.sourceHandle],
      [edge.target, edge.targetHandle],
    ] as const) {
      const part = terminals.get(node)
      if (!part) problems.push(`Wire ${edge.id}: missing part ${node}.`)
      else if (part.ids === null)
        continue // Block ports are checked together with their aliases below.
      else if (!part.ids)
        problems.push(
          `Wire ${edge.id}: unsupported part ${node} (${part.definition}). Check its terminal definitions.`,
        )
      else if (!pin || !part.ids.has(pin))
        problems.push(`Wire ${edge.id}: unknown terminal ${node}/${pin || '(missing)'}.`)
    }
  }
  return problems
}

export function blockConnectionProblems(
  nodes: readonly ConnectionNode[],
  edges: EdgeLike[],
): string[] {
  const ports = new Map<string, { path: string; port: BlockPort }>()
  const blocks: { id: string; block: BlockData }[] = []
  let typedPins = 0
  const problems: string[] = []
  const identities = new Set<string>()
  const ties: { id: string; data: ConnectionNode }[] = []
  const visit = (node: ConnectionNode, prefix: string) => {
    const identity = `${prefix}${node.id}`
    if (identities.has(identity)) problems.push(`Ambiguous flattened identifier: ${identity}.`)
    identities.add(identity)
    if (node.definition === 'net_label' || node.definition === 'ground')
      ties.push({ id: identity, data: node })
    if (!node.block) return
    blocks.push({ id: identity, block: node.block })
    for (const port of node.block.ports) {
      if (port.domain || (port.unit && port.unit !== 'unknown')) typedPins++
      ports.set(endpointKey(identity, port.id), { path: `${identity}/${port.id}`, port })
    }
    for (const child of node.block.nodes) visit(child, `${identity}.`)
  }
  for (const node of nodes) visit(node, '')
  if (blocks.length) {
    const roots = new Set(nodes.filter((node) => node.block).map((node) => node.id))
    for (const edge of edges) {
      for (const [nodeId, handle] of [
        [edge.source, edge.sourceHandle],
        [edge.target, edge.targetHandle],
      ] as const) {
        if (roots.has(nodeId) && !ports.has(endpointKey(nodeId, handle ?? '')))
          problems.push(
            `${nodeId}/${handle ?? '(missing)'}: wire references a nonexistent block port.`,
          )
      }
    }
  }
  if (typedPins < 2) return problems
  // Follow aliases and real wires together, including untyped boundaries in older files.
  // Never join two pins merely because they belong to the same device.
  const links = [...edges]
  for (const { id, block } of blocks) appendBlockLinks(links, id, block)
  for (const group of buildNets(links, ties).groups) {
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
  return blockContentsProblems(block, path).concat(
    blockConnectionProblems([{ id: path, block }], []),
  )
}

/** For an already structure-checked block. Cross-block net contracts are evaluated
 * together once on the complete drawing, including pins inside these blocks. */
export function blockContentsProblems(block: BlockData, path: string): string[] {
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
      const ids = terminalIds(node)
      if (ids) {
        terminals.set(node.id, ids)
        if (node.block) visit(node.block, `${parent}/${node.id}`)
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
  return problems
}
