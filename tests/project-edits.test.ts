import { describe, expect, test } from 'vitest'
import { boardFabStateFromFile } from '../src/renderer/board-fab-seed.ts'
import { FOOTPRINT_0603 } from '../src/renderer/footprint.ts'
import { hasProjectEdits, type ProjectDraft } from '../src/renderer/project-edits.ts'
import type { UserPart } from '../src/renderer/user-parts.ts'

function project(): ProjectDraft {
  return {
    ...boardFabStateFromFile(undefined),
    placements: new Map([['R1', { x: 0, y: 3, rotation: 90 }]]),
    nodes: [{ id: 'R1', position: { x: 10, y: 15 }, data: { definition: 'resistor' } }],
    edges: [
      { id: 'w', source: 'R1', target: 'V1', data: { waypoints: [{ id: 'p', x: 10, y: 2 }] } },
    ],
    userParts: [],
    userFootprints: [],
    simulationTests: [],
  }
}

describe('unsaved project edits', () => {
  test('adding, removing or flipping a milled pocket is a board edit, including during a save', () => {
    const blank = project()
    const cut = { x: 1, y: 2, w: 3, h: 4, depthMm: 1, side: 'top' } as const
    const milled = { ...blank, recesses: [cut] }
    expect(hasProjectEdits(blank, milled)).toBe(true)
    expect(hasProjectEdits(milled, blank)).toBe(true)
    expect(hasProjectEdits(milled, { ...milled, recesses: [{ ...cut, side: 'bottom' }] })).toBe(
      true,
    )
    expect(hasProjectEdits(blank, blank, milled)).toBe(true)
    expect(hasProjectEdits(milled, structuredClone(milled))).toBe(false)
  })
  test('a fresh import stays unsaved until a write finishes, even after importing the same design twice', () => {
    const imported = project()
    expect(hasProjectEdits(null, imported)).toBe(true)
    expect(hasProjectEdits(null, imported, imported)).toBe(true)
    expect(hasProjectEdits(imported, imported)).toBe(false)
    expect(hasProjectEdits(null, structuredClone(imported))).toBe(true)
  })

  const footprint = { ...FOOTPRINT_0603, id: 'custom_resistor' }
  const resized = {
    ...footprint,
    pads: footprint.pads.map((pad) => ({ ...pad, size: { ...pad.size, w: pad.size.w + 0.1 } })),
  }

  test('changing an assigned package under the same ID edits only projects using it', () => {
    const saved = project()
    saved.userFootprints = [footprint]
    expect(hasProjectEdits(saved, { ...saved, userFootprints: [resized] })).toBe(false)
    saved.nodes = saved.nodes.map((node) => ({
      ...node,
      data: { ...node.data, footprintId: footprint.id },
    }))
    expect(hasProjectEdits(saved, { ...saved, userFootprints: [resized] })).toBe(true)
    expect(hasProjectEdits(saved, structuredClone(saved))).toBe(false)
    expect(hasProjectEdits(saved, { ...saved, userFootprints: [] })).toBe(true)
  })

  test('the project follows a module’s custom parts and their packages, ignoring unrelated definitions', () => {
    const part: UserPart = {
      id: 'my_resistor',
      name: 'My resistor',
      designatorPrefix: 'R',
      footprintId: footprint.id,
      pins: [
        { id: 'a', name: 'A', side: 'left', electrical: 'passive' },
        { id: 'b', name: 'B', side: 'right', electrical: 'passive' },
      ],
    }
    const module: UserPart = {
      id: 'my_module',
      name: 'My module',
      designatorPrefix: 'U',
      pins: part.pins,
      internal: {
        name: 'core',
        origin: { x: 0, y: 0 },
        nodes: [{ id: 'r', definition: part.id, x: 0, y: 0 }],
        edges: [],
        ports: [
          { id: 'a', label: 'A', side: 'left', inner: { nodeId: 'r', handleId: 'a' } },
          { id: 'b', label: 'B', side: 'right', inner: { nodeId: 'r', handleId: 'b' } },
        ],
      },
    }
    const saved = project()
    saved.nodes = saved.nodes.map((node) => ({ ...node, data: { definition: module.id } }))
    saved.userParts = [module, part]
    saved.userFootprints = [footprint]
    expect(
      hasProjectEdits(saved, { ...saved, userParts: [module, { ...part, name: 'Trim' }] }),
    ).toBe(true)
    expect(hasProjectEdits(saved, { ...saved, userFootprints: [resized] })).toBe(true)
    expect(
      hasProjectEdits(saved, {
        ...saved,
        userParts: [{ ...part, id: 'unused' }, part, module],
        userFootprints: [footprint, { ...resized, id: 'unused' }],
      }),
    ).toBe(false)
  })

  test('selection, measurement, simulation output and undoing edits do not prompt on close', () => {
    const saved = project()
    const current = structuredClone(saved)
    current.nodes = current.nodes.map((n) => ({ ...n, selected: true, measured: { width: 200 } }))
    current.edges = current.edges.map((e) => ({
      ...e,
      selected: true,
      data: { ...e.data, amps: 0.1, ohms: 0.01 },
    }))
    expect(hasProjectEdits(saved, current)).toBe(false)
    expect(hasProjectEdits(saved, { ...current, ambient: 38 })).toBe(true)
    expect(hasProjectEdits(saved, structuredClone(saved))).toBe(false)
  })

  test('light readings are derived on open, but a sensor setting is saved', () => {
    const saved = project()
    const lux = (amount: number) => ({ value: { kind: 'scalar', amount, unit: 'lux' } })
    const sensor = { definition: 'photoresistor', parameters: { ambient_illuminance: lux(10) } }
    saved.nodes = saved.nodes.map((node) => ({ ...node, data: sensor }))
    const withLight = (ambient: number) => ({
      ...saved,
      nodes: saved.nodes.map((node) => ({
        ...node,
        data: {
          ...sensor,
          parameters: { ambient_illuminance: lux(ambient), incident_illuminance: lux(250) },
        },
      })),
    })
    expect(hasProjectEdits(saved, withLight(10))).toBe(false)
    expect(hasProjectEdits(saved, withLight(15))).toBe(true)
  })

  test('returning to default rotation and wire settings clears the edit marker', () => {
    const saved = project()
    saved.edges = saved.edges.map(({ data: _data, ...edge }) => edge)
    const current = {
      ...saved,
      nodes: saved.nodes.map((node) => ({
        ...node,
        data: { ...node.data, rotation: 0, networkGroup: '' },
      })),
      edges: saved.edges.map((edge) => ({
        ...edge,
        data: { waypoints: [], curved: false, netName: '' },
      })),
    }
    expect(hasProjectEdits(saved, current)).toBe(false)
    expect(hasProjectEdits(current, saved)).toBe(false)
    const bent = current.edges.map((edge) => ({ ...edge, data: { ...edge.data, curved: true } }))
    expect(hasProjectEdits(saved, { ...current, edges: bent })).toBe(true)
  })

  test('edits made while saving are compared to the draft sent to disk', () => {
    const submitted = project()
    const moved = {
      ...submitted,
      nodes: submitted.nodes.map((node) => ({ ...node, position: { x: 11, y: 15 } })),
    }
    expect(hasProjectEdits(submitted, moved)).toBe(true)
    expect(hasProjectEdits(moved, moved)).toBe(false)
    const newWaypoints = moved.edges.map((edge) => ({ ...edge, data: { waypoints: [] } }))
    expect(hasProjectEdits(moved, { ...moved, edges: newWaypoints })).toBe(true)
    expect(hasProjectEdits(moved, { ...moved, nodes: [] })).toBe(true)
  })

  test('reverting during a delayed save stays protected until the disk result is known', () => {
    const saved = { ...project(), ambient: 25 }
    const submitted = { ...saved, ambient: 37 }
    const reverted = { ...submitted, ambient: 25 }
    expect(hasProjectEdits(saved, submitted, submitted)).toBe(true)
    expect(hasProjectEdits(saved, reverted, submitted)).toBe(true)
    expect(hasProjectEdits(submitted, reverted)).toBe(true)
    expect(hasProjectEdits(saved, reverted)).toBe(false)
    expect(hasProjectEdits(saved, saved, saved)).toBe(false)
  })

  test('detects properties, copper, sheet and placement changes even when the wires do not change', () => {
    const saved = project()
    const changes: Partial<ProjectDraft>[] = [
      { nodes: saved.nodes.map((node) => ({ ...node, data: { ...node.data, rotation: 90 } })) },
      { placements: new Map([['R1', { x: 0, y: 2, rotation: 90 }]]) },
      { sheet: { ...saved.sheet, title: 'Power board' } },
      {
        boardProfile: {
          points: [
            { x: 0, y: 0 },
            { x: 5, y: 0 },
            { x: 3, y: 4 },
          ],
        },
      },
      { vScoredSides: ['top'] },
      {
        traces: [
          {
            net: 'Vcc',
            layer: 'top',
            widthMm: 0.3,
            points: [
              { x: 0, y: 0 },
              { x: 10, y: 10 },
            ],
          },
        ],
      },
    ]
    for (const change of changes) expect(hasProjectEdits(saved, { ...saved, ...change })).toBe(true)
  })
})
