import { describe, expect, test } from 'vitest'
import {
  CIRCUIT_WITH_SYSTEM_VERSION,
  deserializeCircuit,
  serializeCircuit,
  systemFile,
} from '../src/renderer/circuit-file.ts'
import { FOOTPRINT_0603 } from '../src/renderer/footprint.ts'
import { newSystemBoard, systemConnections } from '../src/renderer/system-boards.ts'
import { demoSystem } from '../src/renderer/system-demo.ts'
import { bindSystem } from '../src/renderer/system-project.tsx'
import { solveSystem } from '../src/renderer/system-solve.ts'
import { allUserFootprints, setUserFootprints } from '../src/renderer/user-footprints.ts'
import {
  deserializeUserTemplates,
  serializeUserTemplates,
  templatesAfterDelete,
} from '../src/renderer/user-templates.ts'

const read = (raw: unknown) => deserializeCircuit(JSON.stringify(raw))
function example() {
  const design = demoSystem()
  const [source, load] = design.boards
  const [feed] = design.cables
  const connector = source?.connectors[0]
  const pin = connector?.pins[0]
  if (!source || !load || !connector || !pin || !feed) throw new Error('Missing example wiring')
  return { design, source, load, feed, connector, pin }
}

describe('portable system files', () => {
  test('keeps placements, revisions, circuit parameters, cable data and pin identities independent of list order', () => {
    const { design, source, load, feed, connector } = example()
    source.x = 340
    load.y = 547
    load.revision = 4
    connector.pins.reverse()
    design.boards.reverse()
    feed.kind = 'harness'
    feed.name = 'PWR'
    feed.gaugeAwg = 26
    feed.lengthM = 2
    const file = systemFile(design)
    expect(file.version).toBe(CIRCUIT_WITH_SYSTEM_VERSION)
    const result = read(file)
    if (!result.ok || !result.file.system) throw new Error('Unreadable system')
    expect(result.file.system).toEqual(design)
    expect(solveSystem(result.file.system).status).toBe('solved')
    source.name = 'Renamed'
    expect(result.file.system.boards[1]?.name).toBe('5 V supply')
  })
  test('keeps a broken wire and its identity through reload for explicit repair', () => {
    const { design, feed } = example()
    feed.to.pinId = 'old-pad'
    const result = read(systemFile(design))
    if (!result.ok || !result.file.system) throw new Error('Unreadable system')
    expect(result.file.system.cables[0]?.to.pinId).toBe('old-pad')
    const analysis = solveSystem(result.file.system)
    expect(analysis.status).toBe('invalid')
    expect(analysis.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'missing-endpoint', cableId: 'feed' }),
    )
  })
  test('rejects mixed or nested systems and damaged board data instead of dropping it', () => {
    const { design, source } = example()
    const file = systemFile(design)
    expect(read({ ...file, version: 1 }).ok).toBe(false)
    expect(read({ ...file, placements: [] }).ok).toBe(false)
    expect(read({ ...file, nodes: source.circuit.nodes }).ok).toBe(false)
    expect(read({ ...file, system: undefined }).ok).toBe(false)
    expect(read({ ...file, version: 5 }).ok).toBe(false)
    source.circuit = file
    expect(read({ ...file, system: design }).ok).toBe(false)
    expect(() => systemFile(design)).toThrow(/cannot contain/)
    source.circuit = { ...serializeCircuit([], []), version: 3 }
    expect(read({ ...file, system: design }).ok).toBe(false)
    expect(read(serializeCircuit([], [])).ok).toBe(true)
    expect(read(systemFile({ boards: [], cables: [] })).ok).toBe(true)
  })
  test('keeps broken parameter slots and handles out of board editors', () => {
    const text = JSON.stringify(systemFile(demoSystem()))
    const raw = JSON.parse(text)
    raw.system.boards[1].circuit.nodes[0].parameters.nominal_voltage = null
    expect(read(raw).ok).toBe(false)
    const wire = JSON.parse(text)
    wire.system.boards[1].circuit.wires[0].targetHandle = { id: 'bad' }
    expect(read(wire).ok).toBe(false)
  })
  test('bounds persisted records and rejects conflicting IDs at each level', () => {
    const { design, source, connector, pin, feed } = example()
    const file = systemFile(design)
    for (const patch of [
      { boards: [source, source] },
      { boards: Array.from({ length: 33 }, (_, n) => ({ ...source, id: String(n) })) },
      { cables: [feed, feed] },
      { cables: [{ ...feed, gaugeAwg: 13 }] },
      { cables: [{ ...feed, from: undefined }] },
      { cables: [{ ...feed, lengthM: -1 }] },
      { cables: [{ ...feed, kind: 'unknown' }] },
      { boards: [{ ...source, x: null }] },
      { boards: [{ ...source, revision: 0 }] },
      { boards: [{ ...source, connectors: [connector, connector] }] },
      ...[
        [pin, pin],
        [{ ...pin, maxCurrentA: 0 }],
        [{ ...pin, required: 'no' }],
        [{ ...pin, role: 'unknown' }],
        [{ ...pin, voltageV: -5 }],
      ].map((pins) => ({ boards: [{ ...source, connectors: [{ ...connector, pins }] }] })),
    ])
      expect(read({ ...file, system: { ...design, ...patch } }).ok).toBe(false)
  })
  test('a system raises the template library version and damaged entries block rewriting', () => {
    const template = {
      id: 'T',
      name: 'Example',
      workspace: 'system' as const,
      createdAt: 1,
      circuit: systemFile(demoSystem()),
    }
    const text = serializeUserTemplates([template])
    expect(JSON.parse(text).version).toBe(4)
    const result = deserializeUserTemplates(text)
    expect(result.ok && result.templates).toEqual([template])
    const damaged = JSON.parse(text)
    damaged.templates[0].circuit.system.boards[1].revision = 0
    expect(templatesAfterDelete(JSON.stringify(damaged), 'T').ok).toBe(false)
  })
})

describe('system pin ownership', () => {
  test('matching header jumpers and sockets are supported, conflicting connectors and shared pads are flagged', () => {
    const { design, connector, load, pin, feed } = example()
    const socket = load.connectors[0]
    if (!socket) throw new Error('Missing load')
    expect(systemConnections(design)).toEqual([])
    connector.kind = 'plug'
    expect(systemConnections(design).some((d) => d.code === 'connector-mismatch')).toBe(true)
    socket.kind = 'socket'
    expect(systemConnections(design)).toEqual([])
    connector.pins.push({ ...pin, id: '3', required: false })
    design.cables.push({ ...feed, id: 'extra' })
    const codes = systemConnections(design).map((d) => d.code)
    expect(codes).toContain('occupied-pin')
    expect(codes).toContain('duplicate-pad')
  })
  test('replacing a board cannot silently redirect a pad with the same label', () => {
    const { design, pin } = example()
    pin.footprintId = 'old-package'
    expect(systemConnections(design)).toContainEqual(
      expect.objectContaining({ code: 'stale-pin', endpoint: design.cables[0]?.from }),
    )
    expect(solveSystem(design).status).toBe('invalid')
  })
  test('auto-maps only a single two-terminal header, without inventing an amp rating', () => {
    const { design, source } = example()
    const circuit = source.circuit
    const board = newSystemBoard(circuit, 'Copy', design, 'copy')
    expect(board.connectors[0]?.pins[0]?.role).toBe('load')
    expect(board.connectors[0]?.pins[0]?.maxCurrentA).toBeUndefined()
    const v = circuit.nodes.find((n) => n.id === 'V1')
    if (!v) throw new Error('Missing source')
    v.parameters = {
      ...v.parameters,
      terminal_count: { value: { kind: 'scalar', amount: 3, unit: 'dimensionless' } },
    }
    expect(newSystemBoard(circuit, 'Taps', design, 'taps').connectors).toEqual([])
  })
})

test('same-ID board packages stay scoped, and a later library edit invalidates the live assembly', () => {
  const original = allUserFootprints()
  try {
    const { design, load, source } = example()
    const local = { ...FOOTPRINT_0603, id: 'custom_same', name: 'Alpha' }
    source.circuit.userFootprints = [local]
    load.circuit.userFootprints = [{ ...local, name: 'Beta' }]
    const scoped = bindSystem(design)
    const first = scoped.boards[0]?.circuit.userFootprints?.[0]
    const second = scoped.boards[1]?.circuit.userFootprints?.[0]
    expect(first?.id).toBe(local.id)
    expect(second?.id).toMatch(/_project_/)
    expect(systemConnections(scoped)).toEqual([])
    setUserFootprints([{ ...local, name: 'Replacement' }])
    expect(solveSystem(scoped).diagnostics.some((d) => d.code === 'changed-library')).toBe(true)
  } finally {
    setUserFootprints(original)
  }
})
