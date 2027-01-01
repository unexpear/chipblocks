import type { World } from './cross-fk-validator.ts'

/** A supported part can still lack a usable model for this run. Count each omitted
 * stamp only once across Newton iterations and keep ordinary warnings separate. */
export function solverCoverage(world: World, supported: ReadonlySet<string>, warnings: string[]) {
  const omissions = new Set<string>()
  function skip(message: string) {
    if (omissions.has(message)) return
    omissions.add(message)
    warnings.push(message)
  }
  for (const inst of world.instances.values()) {
    if (inst.kind_ref === 'primitive_device' && !supported.has(inst.definition))
      skip(
        `Unsupported element '${inst.id}' (${inst.definition}) — not modeled; treated as an open circuit`,
      )
  }
  return {
    skip,
    get status(): 'unsupported-element' | 'solved' {
      return omissions.size ? 'unsupported-element' : 'solved'
    },
  }
}
