import { describe, expect, test } from 'vitest'
import type { BlockData } from '../src/renderer/blocks.ts'
import { type CircuitFile, deserializeCircuit } from '../src/renderer/circuit-file.ts'
import { FOOTPRINT_0603 } from '../src/renderer/footprint.ts'
import { bindProjectLibrary, restoreProjectIds } from '../src/renderer/project-library.ts'
import type { UserPart } from '../src/renderer/user-parts.ts'

const alpha: UserPart = {
  id: 'widget',
  name: 'Alpha',
  designatorPrefix: 'U',
  pins: [{ id: 'a', name: 'Alpha A', side: 'left', electrical: 'passive' }],
}
const beta: UserPart = {
  ...alpha,
  name: 'Beta',
  pins: [{ id: 'a', name: 'Beta A', side: 'left', electrical: 'passive' }],
}
const file: CircuitFile = {
  format: 'chipblocks-circuit',
  version: 1,
  userParts: [beta],
  nodes: [{ id: 'U1', definition: 'widget', x: 1, y: 2 }],
  wires: [],
}
const inside: BlockData = {
  name: 'Inside',
  origin: { x: 0, y: 0 },
  nodes: [{ id: 'inner', definition: 'widget', x: 0, y: 0 }],
  edges: [],
  ports: [],
}

describe('project library conflicts', () => {
  test('a second project keeps its own pins and restores its IDs on save and reopen', () => {
    const bound = bindProjectLibrary(file, [alpha], [])
    const runtimeId = bound.file.nodes[0]?.definition
    expect(runtimeId).not.toBe(alpha.id)
    expect(bound.file.userParts?.[0]).toEqual({ ...beta, id: runtimeId })
    const restored = restoreProjectIds(bound.file, bound.ids)
    expect(restored).toEqual(file)
    const read = deserializeCircuit(JSON.stringify(restored))
    if (!read.ok) throw new Error(read.reason)
    expect(
      bindProjectLibrary(read.file, [alpha, ...(bound.file.userParts ?? [])], []).file,
    ).toEqual(bound.file)
    expect(alpha.pins[0]?.name).toBe('Alpha A')
  })

  test('the two versions remain separate when both parts are placed', () => {
    const { file: loaded, ids } = bindProjectLibrary(file, [alpha], [])
    const both = {
      ...loaded,
      userParts: [...(loaded.userParts ?? []), alpha],
      nodes: [...loaded.nodes, { id: 'U2', definition: 'widget', x: 100, y: 0 }],
    }
    const result = restoreProjectIds(both, ids)
    expect(new Set(result.nodes.map((n) => n.definition)).size).toBe(2)
    expect(
      result.nodes.map((n) => result.userParts?.find((p) => p.id === n.definition)?.name),
    ).toEqual(['Beta', 'Alpha'])
  })

  test('a package conflict follows its part, nested modules and direct assignments', () => {
    const original = { ...FOOTPRINT_0603, id: 'package_a' }
    const other = {
      ...original,
      pads: original.pads.map((p) => ({ ...p, size: { ...p.size, w: p.size.w + 0.25 } })),
    }
    const part = { ...beta, footprintId: original.id }
    const module = { ...alpha, id: 'module', internal: inside }
    const data: CircuitFile = {
      ...file,
      userFootprints: [other],
      userParts: [module, part],
      nodes: [
        { id: 'U1', definition: 'module', x: 0, y: 0 },
        { id: 'U2', definition: 'block', block: inside, x: 120, y: 0 },
        { id: 'R1', definition: 'resistor', x: 240, y: 0, footprintId: other.id },
      ],
    }
    const scoped = bindProjectLibrary(data, [part, module], [original])
    const fpId = scoped.file.userFootprints?.[0]?.id
    expect(fpId).not.toBe(original.id)
    const localPart = scoped.file.userParts?.[1]
    expect(localPart?.footprintId).toBe(fpId)
    expect(scoped.file.nodes[2]?.footprintId).toBe(fpId)
    expect(localPart?.id).not.toBe(part.id)
    expect(scoped.file.userParts?.[0]?.internal?.nodes[0]?.definition).toBe(localPart?.id)
    expect(scoped.file.nodes[0]?.definition).not.toBe('module')
    expect(scoped.file.nodes[1]?.block?.nodes[0]?.definition).toBe(localPart?.id)
    expect(restoreProjectIds(scoped.file, scoped.ids)).toEqual(data)
    expect(restoreProjectIds(bindProjectLibrary(data, [], []).file, undefined)).toBe(data)
  })

  test('an existing or embedded part cannot be overwritten by an alias', () => {
    const used = { ...alpha, id: 'widget_project_1' }
    const reserved = { ...alpha, id: 'widget_project_2' }
    const input = { ...file, userParts: [beta, reserved] }
    const bound = bindProjectLibrary(input, [alpha, used], [])
    expect(bound.file.nodes[0]?.definition).toBe('widget_project_3')
    expect(restoreProjectIds(bound.file, bound.ids)).toEqual(input)
  })
})
