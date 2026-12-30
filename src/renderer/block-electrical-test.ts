import type { Edge, Node } from '@xyflow/react'
import {
  declaredPortDirection,
  portContractProblems,
  resolvedBlockPort,
} from './block-contracts.ts'
import { readElectricalTests } from './block-persistence.ts'
import type { BlockData, BlockElectricalTest } from './blocks.ts'
import { defaultParameters } from './part-defaults.ts'
import { type ElectricalTestRun, runElectricalTestCopy } from './simulation-test-runner.ts'
import { simulationTestWorld } from './simulation-test-world.ts'

export function electricalPortProblem(block: BlockData, test: BlockElectricalTest): string | null {
  const pins = [test.input, test.output, test.ground]
  if (new Set(pins).size !== 3) return 'Choose three different pins for input, output and ground.'
  for (const id of pins) {
    const pin = block.ports.find((p) => p.id === id)
    if (!pin) return `Pin “${id}” is missing. Recreate the check with the current pins.`
    const port = resolvedBlockPort(block, pin)
    const problem = portContractProblems(port)[0]
    if (problem) return `Pin “${port.name || port.label}” — ${problem}`
    const direction = declaredPortDirection(port)
    if (id === test.input && direction === 'output')
      return `Pin “${port.name || port.label}” is an output. Choose an input pin to drive.`
    if (id === test.output && direction === 'input')
      return `Pin “${port.name || port.label}” is an input. Choose an output pin to measure.`
    if (
      (port.domain && port.domain !== 'electrical') ||
      (port.unit && port.unit !== 'unknown' && port.unit !== 'volt')
    )
      return `Pin “${port.name || port.label}” needs an electrical voltage connection.`
  }
  return null
}

// Keep the fixture independent of drawing position and surrounding circuitry. The load
// provides a real measurement terminal even if the block output has no internal wire.
export function runBlockElectricalTest(block: BlockData, test: BlockElectricalTest) {
  const problem = electricalPortProblem(block, test)
  if (problem) throw new Error(problem)
  if (!readElectricalTests([test])) throw new Error('Invalid block check settings.')
  const position = { x: 0, y: 0 }
  const scalar = (amount: number, unit: string) => ({ value: { kind: 'scalar', amount, unit } })
  const nodes: Node[] = [
    { id: 'dut', position, data: { definition: 'block', block } },
    {
      id: 'drive',
      position,
      data: {
        definition: 'power_source',
        parameters: {
          ...defaultParameters('power_source'),
          nominal_voltage: scalar(test.driveV, 'volt'),
          internal_resistance: scalar(0, 'ohm'),
        },
      },
    },
    {
      id: 'load',
      position,
      data: {
        definition: 'resistor',
        parameters: {
          ...defaultParameters('resistor'),
          resistance: scalar(test.loadOhms, 'ohm'),
        },
      },
    },
    { id: 'ground', position, data: { definition: 'ground' } },
  ]
  const wire = (
    source: string,
    sourceHandle: string,
    target: string,
    targetHandle: string,
  ): Edge => ({
    id: `${source}-${target}`,
    source,
    sourceHandle,
    target,
    targetHandle,
    data: { internalBond: true },
  })
  const edges = [
    wire('drive', 'terminal_positive', 'dut', test.input),
    wire('dut', test.output, 'load', 'terminal_a'),
    wire('dut', test.ground, 'ground', 'reference_terminal'),
    wire('drive', 'terminal_negative', 'ground', 'reference_terminal'),
    wire('load', 'terminal_b', 'ground', 'reference_terminal'),
  ]
  const world = simulationTestWorld(nodes, edges)
  const outputProbe = { blockId: 'load', terminalId: 'terminal_a' }
  const net = world.instances
    .get('load')
    ?.connects?.find((c) => c.terminal === outputProbe.terminalId)?.net
  if (!net) throw new Error('The output pin has no measurement connection.')
  const { run, ambientC: projectAmbientC } = test
  const request: ElectricalTestRun =
    run.kind === 'ac'
      ? {
          kind: 'ac',
          projectAmbientC,
          inputSource: 'drive',
          outputNet: net,
          outputProbe,
          frequenciesHz: [run.frequencyHz],
        }
      : run.kind === 'transient'
        ? { kind: 'transient', projectAmbientC, duration: run.sampleS, timeStep: run.stepS }
        : { kind: 'dc', projectAmbientC }
  const ac = run.kind === 'ac'
  return runElectricalTestCopy(world, request, [
    {
      id: test.id,
      label: test.name,
      signal: `${ac ? 'gain' : 'voltage'}:${net}`,
      probe: { ...outputProbe, kind: ac ? 'ac-output' : 'terminal-voltage' },
      unit: ac ? 'dimensionless' : 'volt',
      measurement: {
        kind: 'point',
        at: run.kind === 'ac' ? run.frequencyHz : run.kind === 'transient' ? run.sampleS : 0,
      },
      expected: { kind: 'near', value: test.expected, absolute: test.tolerance, relative: 0 },
      provenance: { kind: 'manual', description: test.reference },
    },
  ])
}
