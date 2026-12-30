import { BLOCK_MAX_DEPTH } from './block-persistence.ts'
import { copyBlockPortContract } from './block-validation.ts'
import type { BlockData, BlockPort } from './blocks.ts'

export type BlockPortPatch = {
  [Key in
    | 'name'
    | 'kind'
    | 'side'
    | 'drive'
    | 'enable'
    | 'domain'
    | 'direction'
    | 'role'
    | 'unit']?: BlockPort[Key] | undefined
}

export function patchBlockPort(port: BlockPort, patch: BlockPortPatch): BlockPort {
  const next = { ...port }
  for (const key of Object.keys(patch) as (keyof BlockPortPatch)[]) {
    const value = patch[key]
    if (value === undefined) delete next[key]
    else Object.assign(next, { [key]: value })
  }
  if (next.enable?.pin === '') delete next.enable
  return next
}

/** A boundary pin aliases its inner pin. Older projects can have untyped aliases at any depth. */
export function resolvedBlockPort(
  block: BlockData,
  port: BlockPort,
  resolveCustom?: (definition: string) => BlockData | undefined,
  depth = 0,
): BlockPort {
  if (depth >= BLOCK_MAX_DEPTH) return port
  const node = block.nodes.find((candidate) => candidate.id === port.inner.nodeId)
  if (!node) return port
  const child = node.block ?? resolveCustom?.(node.definition)
  if (!child) return port
  const inner = child.ports.find((candidate) => candidate.id === port.inner.handleId)
  if (!inner) return port
  const inherited = copyBlockPortContract(resolvedBlockPort(child, inner, resolveCustom, depth + 1))
  if (inherited.enable) {
    // An enable id is local to its block. An enable that stays inside has no external handle.
    const enable = block.ports.find(
      (p) => p.inner.nodeId === node.id && p.inner.handleId === inherited.enable?.pin,
    )
    if (enable) inherited.enable.pin = enable.id
    else delete inherited.enable
  }
  const resolved = { ...inherited, ...port }
  if (port.unit === 'unknown' && inherited.unit) resolved.unit = inherited.unit
  if (port.direction === 'unknown' && inherited.direction) resolved.direction = inherited.direction
  if (port.role === 'unknown' && inherited.role) resolved.role = inherited.role
  return resolved
}

export function declaredPortDirection(port: Pick<BlockPort, 'direction' | 'drive'>) {
  if (port.direction && port.direction !== 'unknown') return port.direction
  if (!port.drive) return 'unknown'
  return port.drive === 'input' ? 'input' : 'output'
}

export function portContractProblems(port: BlockPort): string[] {
  const problems: string[] = []
  if (
    (port.direction === 'input' && port.drive !== undefined && port.drive !== 'input') ||
    (port.direction === 'output' && port.drive === 'input')
  ) {
    problems.push(
      'Direction conflicts with the declared drive type. Correct one before using this contract.',
    )
  }
  if (port.enable && port.drive !== 'tristate') {
    problems.push('An enable pin is declared but this port is not a tri-state output.')
  }
  return problems
}

export function removeBlockPort(ports: readonly BlockPort[], portId: string): BlockPort[] {
  return ports
    .filter((port) => port.id !== portId)
    .map((port) =>
      port.enable?.pin === portId ? patchBlockPort(port, { enable: undefined }) : port,
    )
}
