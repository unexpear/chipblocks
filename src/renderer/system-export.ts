import { buildZip, type ZipEntry } from '../zip-store.ts'
import { buildManufacturingZip, manufacturingProblems } from './pcb-fab.ts'
import { serializeSpiceNetlist } from './spice-netlist.ts'
import { type AssemblyBoard, systemBoardFab } from './system-fab.ts'
import { assemblyDocuments, type Schedule, wireSchedule } from './system-fab-documents.ts'
import type { SystemAnalysis, SystemDesign } from './system-model.ts'
import { type BoardOperatingPoint, systemOperatingPoint } from './system-solve.ts'

type OperatingPoints = ReadonlyMap<string, BoardOperatingPoint>
type Preparation = { boards: AssemblyBoard[]; problems: string[]; wires: Schedule }
type SystemZip = { bytes: Uint8Array; problems: string[] }

function prepare(
  design: SystemDesign,
  analysis: SystemAnalysis,
  points?: OperatingPoints,
): Preparation {
  const problems = analysis.diagnostics.filter((f) => f.severity === 'error').map((f) => f.message)
  const boards: AssemblyBoard[] = []
  if (analysis.status !== 'solved' && !problems.length)
    problems.push('A complete system DC solution is required before export.')
  if (problems.length) return { boards, problems, wires: [] }
  const solved = points ?? systemOperatingPoint(design).boards
  for (const [index, source] of design.boards.entries()) {
    // Archive names and refdes prefixes never depend on user-entered labels or IDs.
    const ref = `B${index + 1}`
    const point = solved.get(source.id)
    if (point?.solution.status !== 'solved') {
      problems.push(`${ref} (${source.name}) has no complete operating point.`)
      continue
    }
    try {
      const inputs = systemBoardFab(source.circuit, point)
      problems.push(...manufacturingProblems(inputs).map((p) => `${ref} (${source.name}) — ${p}`))
      boards.push({ ref, source, inputs })
    } catch (error) {
      problems.push(`${ref} (${source.name}) could not be checked. ${String(error)}`)
    }
  }
  if (problems.length) return { boards, problems, wires: [] }
  try {
    return { boards, problems, wires: wireSchedule(design, boards, analysis) }
  } catch (error) {
    return { boards, problems: [error instanceof Error ? error.message : String(error)], wires: [] }
  }
}

export function systemExportProblems(
  design: SystemDesign,
  analysis: SystemAnalysis,
  points?: OperatingPoints,
): string[] {
  return prepare(design, analysis, points).problems
}

function refused(problems: string[]): SystemZip {
  return { bytes: new Uint8Array(), problems }
}

/** Re-solve the exact snapshot being archived. Neither cached UI checks nor a
 * nominal, disconnected board solve can authorize an assembly export. */
export function buildSystemZip(design: SystemDesign, when: Date): SystemZip {
  try {
    const point = systemOperatingPoint(design)
    const { boards, problems, wires } = prepare(design, point.analysis, point.boards)
    if (problems.length) return refused(problems)
    const files: ZipEntry[] = []
    const spiceNotes: string[] = []
    for (const { ref, source, inputs } of boards) {
      const { netlist, unsupported, warnings } = serializeSpiceNetlist(source.circuit)
      spiceNotes.push(...warnings.map((w) => `${ref} SPICE · ${w}`))
      const fab = buildManufacturingZip({
        ...inputs,
        netlistText: netlist,
        netlistUnsupported: unsupported,
        when,
      })
      if (fab.validation.status !== 'pass')
        return refused(fab.validation.problems.map((p) => `${ref} (${source.name}) — ${p}`))
      files.push({ name: `boards/${ref}.zip`, data: fab.bytes })
    }
    const docs = assemblyDocuments(wires, point.analysis, boards, spiceNotes, when)
    return { bytes: buildZip([...docs, ...files], when), problems: [] }
  } catch (error) {
    return refused([`Could not build the system archive. ${String(error)}`])
  }
}
