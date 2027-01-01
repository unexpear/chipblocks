import { expect, test } from 'vitest'
import { deserializeCircuit, systemFile } from '../src/renderer/circuit-file.ts'
import { manufacturingProblems } from '../src/renderer/pcb-fab.ts'
import { assemblyProblems } from '../src/renderer/system-assembly.ts'
import { buildSystemZip } from '../src/renderer/system-export.ts'
import { systemBoardFab } from '../src/renderer/system-fab.ts'
import { motorSystem } from '../src/renderer/system-motor-demo.ts'
import { scenarioReport } from '../src/renderer/system-scenarios.ts'
import { systemOperatingPoint } from '../src/renderer/system-solve.ts'

test('motor board assembly', () => {
  const design = motorSystem()
  const point = systemOperatingPoint(design)
  const messages = [
    ...assemblyProblems(design),
    ...point.analysis.diagnostics.map((d) => d.message),
  ]
  for (const board of design.boards) {
    const state = point.boards.get(board.id)
    if (state)
      messages.push(
        ...manufacturingProblems(systemBoardFab(board.circuit, state)).map(
          (m) => `${board.id} ${m}`,
        ),
      )
  }
  expect(messages).toEqual([])
  expect(point.analysis.status).toBe('solved')
})

test('motor example tests and export survive reload', () => {
  const design = motorSystem()
  const saved = systemFile(design)
  expect(saved.version).toBe(5)
  const loaded = deserializeCircuit(JSON.stringify(saved))
  if (!loaded.ok || !loaded.file.system)
    throw new Error(loaded.ok ? 'Missing system' : loaded.reason)
  expect(loaded.file.system).toEqual(design)
  const report = scenarioReport(loaded.file.system)
  expect(report.problems, report.text).toEqual([])
  const result = buildSystemZip(loaded.file.system, new Date(2026, 1, 1))
  expect(result.problems).toEqual([])
  expect(result.bytes.length).toBeGreaterThan(1000)
})
