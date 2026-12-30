import { requiresNewBlockReader, versionedBlockData } from './block-persistence.ts'
import type { Footprint } from './footprint.ts'
import { validateUserFootprint } from './user-footprint-validate.ts'
import { readPersistedUserParts } from './user-part-validate.ts'
import type { UserPart } from './user-parts.ts'

/**
 * The personal parts library (user-made parts, slice 3b — the user-local rung). The parts you author
 * live in a small JSON file at ~/.chipblocks/user-parts.json so they follow you into EVERY project, not
 * just the one you made them in. This is the four-origin model's `user_local` origin.
 *
 * PRECEDENCE, honestly: the parts registry is currently a single session-global map (shared by every
 * open tab), so it can't hold a per-project resolution. The library loads at app start as the base, and
 * a project's own embedded parts fill in only the ids the library doesn't already have (a non-clobbering
 * merge — so opening one project can't rewrite a part another open tab is using). That means for a part
 * you authored (identical in your library and your project) everything just works; but the model's full
 * "project overrides user_local" precedence — where a project embedding a DIVERGENT same-id part would
 * win for its own view — is NOT yet implemented (it needs a per-project registry, the documented next
 * step). Until then the base library copy stays.
 *
 * The main process does the raw file I/O (it owns ~/.chipblocks); this module owns the FORMAT — the
 * same versioned + validated shape the project file uses, so a malformed / future / hand-broken library
 * is rejected with a plain reason instead of half-loaded. Import-pure (only validateUserPart, which is
 * pure, and a type-only UserPart), so the Electron main process can read it too if it ever needs to.
 *
 * VERSIONING contract: a whole-file version bump is preserved untouched (persistAuthoredPart refuses to
 * downgrade a future-version library). But WITHIN a matching version, a part this build can't validate
 * is dropped on load and therefore pruned on the next save — so any breaking change to a part's shape
 * MUST bump USER_LIBRARY_VERSION, or older builds would quietly discard the new-shaped parts.
 */

export const USER_LIBRARY_FORMAT = 'chipblocks-user-library'
export const USER_LIBRARY_VERSION = 4
const LIBRARY_WITH_BLOCK_CHECKS_VERSION = 5
/**
 * Versions this build can READ. v1 held parts only; v2 adds the footprints you author, so that a
 * package you drew follows you between projects the way a part already does; v3 lets a part carry the
 * symbol you drew for it (and its datasheet). v4 saves portable logic tests. v5 protects electrical checks and deeply nested circuits.
 *
 * v3 is a real bump, not tidiness: a v2 build reads a v3 part by dropping the fields it doesn't know,
 * and every library save rewrites the whole file from that read — so without the bump, authoring any
 * part in an older build would silently erase every symbol you had drawn.
 */
const READABLE_VERSIONS = new Set([
  1,
  2,
  3,
  USER_LIBRARY_VERSION,
  LIBRARY_WITH_BLOCK_CHECKS_VERSION,
])

export type UserLibraryFile = {
  format: typeof USER_LIBRARY_FORMAT
  version: typeof USER_LIBRARY_VERSION | typeof LIBRARY_WITH_BLOCK_CHECKS_VERSION
  userParts: UserPart[]
  userFootprints?: Footprint[]
}

/** The library → the versioned file text written to ~/.chipblocks/user-parts.json. */
export function serializeUserLibrary(
  parts: readonly UserPart[],
  footprints: readonly Footprint[] = [],
): string {
  const userParts = parts.map((part) =>
    part.internal ? { ...part, internal: versionedBlockData(part.internal) } : { ...part },
  )
  const file: UserLibraryFile = {
    format: USER_LIBRARY_FORMAT,
    version: userParts.some((part) => requiresNewBlockReader(part.internal))
      ? LIBRARY_WITH_BLOCK_CHECKS_VERSION
      : USER_LIBRARY_VERSION,
    userParts,
  }
  if (footprints.length > 0) file.userFootprints = [...footprints]
  return JSON.stringify(file, null, 2)
}

export type LibraryResult =
  | { ok: true; parts: UserPart[]; footprints: Footprint[] }
  | { ok: false; reason: string }

/** Refuse unreadable versions or embedded circuits. Other malformed parts are skipped individually. */
export function deserializeUserLibrary(
  text: string,
  intent: 'read' | 'rewrite' = 'read',
): LibraryResult {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { ok: false, reason: 'The parts library is not valid JSON.' }
  }
  if (typeof raw !== 'object' || raw === null) {
    return { ok: false, reason: 'The parts library is not a JSON object.' }
  }
  const file = raw as Record<string, unknown>
  if (file.format !== USER_LIBRARY_FORMAT) {
    return { ok: false, reason: 'Not a ChipBlocks parts library (wrong or missing format).' }
  }
  if (typeof file.version !== 'number' || !READABLE_VERSIONS.has(file.version)) {
    return {
      ok: false,
      reason: `Unsupported parts-library version ${String(file.version)} (this build reads ${[...READABLE_VERSIONS].join(', ')}).`,
    }
  }
  const loadedParts = readPersistedUserParts(file.userParts)
  if (!loadedParts.ok) return loadedParts
  const { parts } = loadedParts
  const footprintList = Array.isArray(file.userFootprints) ? file.userFootprints : []
  const footprints = footprintList
    .map((f) => validateUserFootprint(f))
    .filter((f): f is Footprint => f !== null)
  // A partial read is useful for the palette, but replacing the file from it loses entries.
  if (intent === 'rewrite') {
    for (const [saved, loaded] of [
      [file.userParts, parts],
      [file.userFootprints, footprints],
    ] as const) {
      if (saved !== undefined && (!Array.isArray(saved) || saved.length !== loaded.length))
        return { ok: false, reason: 'Some saved parts or footprints could not be read.' }
    }
  }
  return { ok: true, parts, footprints }
}

/** Add (or replace) a footprint in a library list, deduped by id — mirrors `withPart`. */
export function withFootprint(footprints: readonly Footprint[], footprint: Footprint): Footprint[] {
  return [...footprints.filter((f) => f.id !== footprint.id), footprint]
}

/**
 * Add (or update) a part in a library-parts list, deduped by id — the newly authored part wins over an
 * existing one with the same id. The library grows ONLY by authoring: parts that merely passed through
 * the session from opening someone else's project are not added here.
 */
export function withPart(parts: readonly UserPart[], part: UserPart): UserPart[] {
  return [...parts.filter((p) => p.id !== part.id), part]
}

/**
 * The part PLUS every custom part its internals reference, transitively (resolved from `all`, the
 * session registry) — what a save must persist so a saved module isn't silently broken in every other
 * project (a module built around custom sub-parts needs those sub-parts wherever it goes). Set-guarded,
 * so a self/mutual reference can't loop; a sub-part missing from `all` is simply not included (it loads
 * as an honest black box).
 */
export function withInternalParts(part: UserPart, all: readonly UserPart[]): UserPart[] {
  const byId = new Map(all.map((p) => [p.id, p]))
  const collect = (block: NonNullable<UserPart['internal']>, into: string[]) => {
    for (const inner of block.nodes) {
      into.push(inner.definition)
      if (inner.block) collect(inner.block, into)
    }
  }
  const result: UserPart[] = []
  const seen = new Set<string>()
  const queue = [part]
  seen.add(part.id)
  while (queue.length > 0) {
    const next = queue.shift() as UserPart
    result.push(next)
    if (next.internal === undefined) continue
    const referenced: string[] = []
    collect(next.internal, referenced)
    for (const id of referenced) {
      if (seen.has(id)) continue
      seen.add(id)
      const sub = byId.get(id)
      if (sub !== undefined) queue.push(sub)
    }
  }
  return result
}
