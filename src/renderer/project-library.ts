import type { BlockData } from './blocks.ts'
import type { CircuitFile } from './circuit-file.ts'
import { getUserFootprintsSnapshot } from './user-footprints.ts'
import { getUserPartsSnapshot } from './user-parts.ts'

type Ids = Map<string, string>
export type LibraryIds = { parts: Ids; footprints: Ids }

function remap(file: CircuitFile, { parts, footprints }: LibraryIds): CircuitFile {
  if (!parts.size && !footprints.size) return file
  const partId = (id: string) => parts.get(id) ?? id
  const footprintId = (id: string) => footprints.get(id) ?? id
  const block = (data: BlockData): BlockData => ({
    ...data,
    nodes: data.nodes.map((node) => ({
      ...node,
      definition: partId(node.definition),
      ...(node.footprintId ? { footprintId: footprintId(node.footprintId) } : {}),
      ...(node.block ? { block: block(node.block) } : {}),
    })),
  })
  return {
    ...file,
    nodes: file.nodes.map((node) => ({
      ...node,
      definition: partId(node.definition),
      ...(node.footprintId ? { footprintId: footprintId(node.footprintId) } : {}),
      ...(node.block ? { block: block(node.block) } : {}),
    })),
    ...(file.userParts && {
      userParts: file.userParts.map((part) => ({
        ...part,
        id: partId(part.id),
        ...(part.footprintId ? { footprintId: footprintId(part.footprintId) } : {}),
        ...(part.internal ? { internal: block(part.internal) } : {}),
      })),
    }),
    ...(file.userFootprints && {
      userFootprints: file.userFootprints.map((fp) => ({ ...fp, id: footprintId(fp.id) })),
    }),
  }
}

function conflicts<T extends { id: string }>(loaded: T, existing: Map<string, T>) {
  const current = existing.get(loaded.id)
  return current !== undefined && JSON.stringify(current) !== JSON.stringify(loaded)
}

// The drawing, solver and board share a registry across tabs. Give conflicting
// definitions distinct runtime IDs, including any modules that refer to them.
export function bindProjectLibrary(
  file: CircuitFile,
  parts = getUserPartsSnapshot(),
  footprints = getUserFootprintsSnapshot(),
): { file: CircuitFile; ids: LibraryIds } {
  const embedded = file.userParts ?? []
  const packages = file.userFootprints ?? []
  const ids: LibraryIds = { parts: new Map(), footprints: new Map() }
  if (!embedded.length && !packages.length) return { file, ids }
  const existingParts = new Map(parts.map((p) => [p.id, p]))
  const existingPackages = new Map(footprints.map((fp) => [fp.id, fp]))
  const localPackages = packages.filter((fp) => conflicts(fp, existingPackages))
  const localPackageIds = new Set(localPackages.map((fp) => fp.id))
  const localParts = new Set<string>()
  const parents = new Map<string, Set<string>>()
  const collect = (block: BlockData, parent: string) => {
    for (const node of block.nodes) {
      const owners = parents.get(node.definition) ?? new Set<string>()
      owners.add(parent)
      parents.set(node.definition, owners)
      if (node.footprintId && localPackageIds.has(node.footprintId)) localParts.add(parent)
      if (node.block) collect(node.block, parent)
    }
  }
  for (const part of embedded) {
    if (
      conflicts(part, existingParts) ||
      (part.footprintId && localPackageIds.has(part.footprintId))
    ) {
      localParts.add(part.id)
    }
    if (part.internal) collect(part.internal, part.id)
  }
  // Set iteration visits newly added parents once, even for recursive modules.
  for (const id of localParts) {
    for (const parent of parents.get(id) ?? []) localParts.add(parent)
  }
  if (!localPackages.length && !localParts.size) return { file, ids }
  const originalParts = new Set(embedded.map((p) => p.id))
  const originalPackages = new Set(packages.map((fp) => fp.id))
  // Reopening the same file reuses the registrations made the first time.
  for (let n = 1; ; n++) {
    for (const id of localParts) ids.parts.set(id, `${id}_project_${n}`)
    for (const fp of localPackages) ids.footprints.set(fp.id, `${fp.id}_project_${n}`)
    if (
      [...ids.parts.values()].some((id) => originalParts.has(id)) ||
      [...ids.footprints.values()].some((id) => originalPackages.has(id))
    )
      continue
    const scoped = remap(file, ids)
    if (scoped.userParts?.some((part) => conflicts(part, existingParts))) continue
    if (scoped.userFootprints?.some((fp) => conflicts(fp, existingPackages))) continue
    return { file: scoped, ids }
  }
}

// If the user deliberately places BOTH variants, keep distinct IDs in the file.
export function restoreProjectIds(file: CircuitFile, ids: LibraryIds | undefined): CircuitFile {
  if (!ids || (!ids.parts.size && !ids.footprints.size)) return file
  const reverse = (map: Ids, used: { id: string }[] = []) => {
    const taken = new Set(used.map((d) => d.id))
    const result: Ids = new Map()
    for (const [original, runtime] of map) if (!taken.has(original)) result.set(runtime, original)
    return result
  }
  return remap(file, {
    parts: reverse(ids.parts, file.userParts),
    footprints: reverse(ids.footprints, file.userFootprints),
  })
}
