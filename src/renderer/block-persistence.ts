import type { BlockData, BlockElectricalTest, BlockTestCase } from './blocks.ts'

export const BLOCK_FORMAT_VERSION = 1
export const BLOCK_MAX_DEPTH = 64
export const BLOCK_TEST_MAX_COUNT = 256
export const BLOCK_TEST_MAX_CYCLES = 256

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const unsigned = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

export function readSavedBlockTests(raw: unknown): BlockTestCase[] | null {
  if (raw === undefined) return []
  if (!Array.isArray(raw) || raw.length > BLOCK_TEST_MAX_COUNT) return null
  const ids = new Set<string>()
  const tests: BlockTestCase[] = []
  for (const candidate of raw) {
    if (
      !record(candidate) ||
      typeof candidate.id !== 'string' ||
      !candidate.id.trim() ||
      ids.has(candidate.id)
    )
      return null
    if (typeof candidate.name !== 'string' || !candidate.name.trim()) return null
    if (
      !unsigned(candidate.cycles) ||
      candidate.cycles < 1 ||
      candidate.cycles > BLOCK_TEST_MAX_CYCLES
    )
      return null
    if (!record(candidate.inputs) || !record(candidate.expected)) return null
    if (
      Object.keys(candidate.inputs).length > 1024 ||
      Object.keys(candidate.expected).length === 0 ||
      Object.keys(candidate.expected).length > 1024
    )
      return null
    const inputs: [string, number][] = []
    const expected: [string, number[]][] = []
    for (const [name, value] of Object.entries(candidate.inputs)) {
      if (!name.trim() || !unsigned(value)) return null
      inputs.push([name, value])
    }
    for (const [name, values] of Object.entries(candidate.expected)) {
      if (
        !name.trim() ||
        !Array.isArray(values) ||
        values.length !== candidate.cycles ||
        !values.every(unsigned)
      )
        return null
      expected.push([name, [...values]])
    }
    ids.add(candidate.id)
    tests.push({
      id: candidate.id,
      name: candidate.name,
      cycles: candidate.cycles,
      inputs: Object.fromEntries(inputs),
      expected: Object.fromEntries(expected),
    })
  }
  return tests
}

const text = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= 4096
const finite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

function readElectricalRun(raw: unknown): BlockElectricalTest['run'] | null {
  if (!record(raw)) return null
  if (raw.kind === 'dc') return { kind: 'dc' }
  if (raw.kind === 'ac' && finite(raw.frequencyHz) && raw.frequencyHz > 0)
    return { kind: 'ac', frequencyHz: raw.frequencyHz }
  if (
    raw.kind === 'transient' &&
    finite(raw.sampleS) &&
    finite(raw.stepS) &&
    raw.stepS > 0 &&
    raw.sampleS >= raw.stepS
  ) {
    const steps = raw.sampleS / raw.stepS
    if (!Number.isSafeInteger(Math.round(steps)) || Math.abs(steps - Math.round(steps)) > 1e-8)
      return null
    return { kind: 'transient', sampleS: raw.sampleS, stepS: raw.stepS }
  }
  return null
}

export function readElectricalTests(raw: unknown): BlockElectricalTest[] | null {
  if (raw === undefined) return []
  if (!Array.isArray(raw) || raw.length > BLOCK_TEST_MAX_COUNT) return null
  const ids = new Set<string>()
  const tests: BlockElectricalTest[] = []
  for (const item of raw) {
    if (!record(item)) return null
    const {
      version,
      id,
      name,
      input,
      output,
      ground,
      driveV,
      loadOhms,
      ambientC,
      expected,
      tolerance,
      reference,
    } = item
    const run = readElectricalRun(item.run)
    if (
      version !== 1 ||
      !text(id) ||
      ids.has(id) ||
      !text(name) ||
      !text(reference) ||
      !run ||
      !text(input) ||
      !text(output) ||
      !text(ground) ||
      new Set([input, output, ground]).size !== 3 ||
      !finite(driveV) ||
      !finite(loadOhms) ||
      loadOhms <= 0 ||
      !finite(ambientC) ||
      ambientC < -273.15 ||
      !finite(expected) ||
      !finite(tolerance) ||
      tolerance < 0
    )
      return null
    ids.add(id)
    tests.push({
      version,
      id,
      name,
      input,
      output,
      ground,
      driveV,
      loadOhms,
      ambientC,
      expected,
      tolerance,
      reference,
      run,
    })
  }
  return tests
}

/** Older personal libraries drop electrical checks and refuse internal circuits over eight levels deep. */
export function requiresNewBlockReader(block: BlockData | undefined, depth = 1): boolean {
  return (
    !!block &&
    (depth > 8 ||
      !!block.electricalTests?.length ||
      block.nodes.some((node) => requiresNewBlockReader(node.block, depth + 1)))
  )
}

export function versionedBlockData(block: BlockData, depth = 0): BlockData {
  if (depth >= BLOCK_MAX_DEPTH)
    throw new Error(`Block hierarchy exceeds the supported save depth (${BLOCK_MAX_DEPTH}).`)
  if (block.version !== undefined && block.version !== BLOCK_FORMAT_VERSION)
    throw new Error('Unsupported block format version; refusing to downgrade it.')
  const tests = readSavedBlockTests(block.tests)
  if (tests === null) throw new Error(`Block ${block.name} has malformed saved tests.`)
  const electricalTests = readElectricalTests(block.electricalTests)
  if (electricalTests === null)
    throw new Error(`Block ${block.name} has malformed electrical tests.`)
  return {
    ...block,
    version: BLOCK_FORMAT_VERSION,
    ...(block.tests === undefined ? {} : { tests }),
    ...(block.electricalTests === undefined ? {} : { electricalTests }),
    nodes: block.nodes.map((node) =>
      node.block ? { ...node, block: versionedBlockData(node.block, depth + 1) } : { ...node },
    ),
  }
}
