import { expect, test } from 'vitest'
import { deserializeCircuit, systemFile } from '../src/renderer/circuit-file.ts'
import { BUILTIN_FOOTPRINTS } from '../src/renderer/footprint.ts'
import {
  assemblyProblems,
  assemblyReport,
  defaultAssembly,
  inspectAssembly,
  pruneAssembly,
  readAssembly,
  toAssembly,
} from '../src/renderer/system-assembly.ts'
import { assemblyScene } from '../src/renderer/system-assembly-scene.tsx'
import { demoSystem } from '../src/renderer/system-demo.ts'

function setup() {
  const design = demoSystem()
  return { ...design, assembly: defaultAssembly(design) }
}

test('assembly stays opt-in, unverified when absent and fully derived from current PCB snapshots when saved', () => {
  expect(assemblyProblems(demoSystem())).toEqual([])
  expect(assemblyReport(demoSystem())).toContain('unverified')
  const design = setup()
  expect(assemblyProblems(design)).toEqual([])
  const report = assemblyReport(design)
  expect(report).toContain('5 V supply')
  expect(report).toContain('5 V feed')
  expect(report).toContain('revision 1')
  expect(report).toContain('Verify mounting')
  const restored = readAssembly(JSON.parse(JSON.stringify(design.assembly)), design)
  expect(assemblyReport({ ...design, assembly: restored })).toEqual(report)
})

test('board pose rotates pin coordinates around the actual outline minimum and includes header height', () => {
  const design = setup()
  const old = inspectAssembly(design, design.assembly)
  const pcb = old.boards[0]
  const pin = old.paths[0]?.start
  if (!pcb || !pin) throw new Error('Missing supply header')
  expect(pin.z).toBeGreaterThan(pcb.slab.hi.z)
  const { x, y, w, h } = pcb.board.outline
  const p = pcb.pose
  const panel = (rotation: 0 | 90 | 180 | 270) =>
    toAssembly(pcb.board, { ...p, rotation }, { x: x + 1, y: y + 2, z: 1 })
  expect(panel(0)).toEqual({ x: p.x + 1, y: p.y + 2, z: p.z + 1 })
  expect(panel(90)).toEqual({ x: p.x + h - 2, y: p.y + 1, z: p.z + 1 })
  expect(panel(180)).toEqual({ x: p.x + w - 1, y: p.y + h - 2, z: p.z + 1 })
  expect(panel(270)).toEqual({ x: p.x + 2, y: p.y + w - 1, z: p.z + 1 })
  p.rotation = 90
  const after = inspectAssembly(design, design.assembly)
  expect(after.paths[0]?.start.x).toBeCloseTo(p.x + h - (pin.y - p.y))
  expect(after.paths[0]?.start.y).toBeCloseTo(p.y + pin.x - p.x)
  expect(after.paths[0]?.lengthMm).not.toBeCloseTo(old.paths[0]?.lengthMm ?? -1)
})

test('enclosure walls, component height, board overlap and stacked clearance block fit', () => {
  const design = setup()
  const { boards } = inspectAssembly(design, design.assembly)
  const [a, b] = boards
  if (!a || !b) throw new Error('missing boards')
  const { enclosure, clearanceMm } = design.assembly
  enclosure.z = a.slab.hi.z + clearanceMm
  expect(assemblyProblems(design).join()).toContain('5 V supply exceeds')
  enclosure.z = 100
  b.pose.x = a.pose.x
  expect(assemblyProblems(design).join()).toContain('overlap')
  b.pose.z = a.bounds.hi.z + clearanceMm
  expect(assemblyProblems(design).join()).not.toContain('overlap')
  b.pose.z -= 0.01
  expect(assemblyProblems(design).join()).toContain('overlap')
})

test('cable lengths use all 3 coordinates, polygonal bends and saved gauge lengths', () => {
  const design = setup()
  const route = inspectAssembly(design, design.assembly).paths[0]
  if (!route) throw new Error('missing path')
  const { start, end, cable, lengthMm } = route
  const up = { ...start, z: start.z + 2 }
  const down = { ...end, z: end.z + 2 }
  design.assembly.routes = [{ cableId: cable.id, bends: [up, down] }]
  expect(inspectAssembly(design, design.assembly).paths[0]?.lengthMm).toBeCloseTo(lengthMm + 4)
  cable.lengthM = lengthMm / 1000
  expect(assemblyProblems(design).join()).toContain('too short')
  up.z = -1
  expect(assemblyProblems(design).join()).toContain('leaves the enclosure')
  expect(assemblyProblems(design).join()).toContain('crosses 5 V supply')
  cable.from.pinId = 'missing'
  expect(assemblyProblems(design).join()).toContain('placed connector pads')
})

test('adding boards fills missing positions, deleting boards and cables drops only their layout records', () => {
  const design = setup()
  design.assembly.routes = [{ cableId: 'feed', bends: [{ x: 1, y: 2, z: 3 }] }]
  const b = design.boards[0]
  if (!b) throw new Error('missing board')
  const next = pruneAssembly({ ...design, boards: [b, { ...b, id: 'new' }], cables: [] })
  expect(next.assembly?.routes).toEqual([])
  expect(next.assembly?.poses.map((p) => p.boardId)).toEqual([b.id, 'new'])
  expect(design.assembly.routes).toHaveLength(1)
  expect(readAssembly(next.assembly, next)).toEqual(next.assembly)
})

test('unknown, duplicate or malformed placements, mounts, dimensions and paths are refused', () => {
  const design = setup()
  const { poses, enclosure } = design.assembly
  for (const bad of [
    { poses: [poses[0], poses[0]] },
    { poses: [] },
    { poses: [{ ...poses[0], rotation: 42 }, poses[1]] },
    { poses: [{ ...poses[0], z: NaN }, poses[1]] },
    { poses: [{ ...poses[0], mounts: [{}] }, poses[1]] },
    { enclosure: { ...enclosure, z: Infinity } },
    { enclosure: { ...enclosure, y: 0 } },
    { clearanceMm: -1 },
    { routes: [{ cableId: 'removed', bends: [] }] },
    { routes: [{ cableId: 'feed', bends: new Array(17).fill({ x: 0, y: 0, z: 0 }) }] },
    { routes: [{ cableId: 'feed', bends: [{ x: 0, y: 0 }] }] },
  ])
    expect(() => readAssembly({ ...design.assembly, ...bad }, design)).toThrow()
})

test('the project file preserves poses, routes and posts and rejects duplicate placements on load', () => {
  const design = setup()
  const pose = design.assembly.poses[0]
  if (!pose) throw new Error('missing pose')
  pose.rotation = 270
  pose.mounts.push({ x: 1, y: 0, postMm: 5, screwMm: 2 })
  design.assembly.routes = [{ cableId: 'feed', bends: [{ x: 10, y: 3, z: 21 }] }]
  const saved = systemFile(design)
  const back = deserializeCircuit(JSON.stringify(saved))
  expect(back.ok && back.file.system?.assembly).toEqual(design.assembly)
  saved.system?.assembly?.poses.push(pose)
  expect(deserializeCircuit(JSON.stringify(saved)).ok).toBe(false)
})

test('standoffs require an actual non-plated PCB hole and recheck after a revision', () => {
  const design = setup()
  const pcb = inspectAssembly(design, design.assembly).boards[0]
  const pl = pcb?.board.placements[0]
  const fp = pl && BUILTIN_FOOTPRINTS[pl.footprintId]
  if (!pcb || !pl || !fp) throw new Error('missing header')
  const mount = { x: pl.x + 3, y: pl.y, screwMm: 2, postMm: 4 }
  pcb.pose.mounts.push(mount)
  expect(assemblyProblems(design).join()).toContain('non-plated')
  try {
    BUILTIN_FOOTPRINTS[fp.id] = {
      ...fp,
      pads: [
        ...fp.pads,
        {
          id: 'MH',
          center: { x: 3, y: 0 },
          size: { w: 3, h: 3 },
          shape: 'circle',
          type: 'through_hole',
          holeDiameter: 3,
          plated: false,
        },
      ],
    }
    expect(assemblyProblems(design)).toEqual([])
    expect(assemblyReport(design)).toContain('screw Ø2')
    mount.screwMm = 3.5
    expect(assemblyProblems(design).join()).toContain('diameter')
    mount.screwMm = 2
    pcb.source.revision++
    pcb.source.circuit.placements = [{ id: pl.partId, x: pl.x + 2, y: pl.y, rotation: 0 }]
    expect(assemblyProblems(design).join()).toContain('non-plated')
  } finally {
    BUILTIN_FOOTPRINTS[fp.id] = fp
  }
})

test('the exploded rendering lifts actual geometry without moving installed pads or changing cable measurements', () => {
  const design = setup()
  const inspection = inspectAssembly(design, design.assembly)
  const before = assemblyReport(design)
  const normal = assemblyScene(inspection, false)
  const exploded = assemblyScene(inspection, true)
  expect(normal.scene.faces.length).toBeGreaterThan(12)
  expect(exploded.scene.faces).toHaveLength(normal.scene.faces.length)
  expect(normal.lift('supply')).toBe(0)
  expect(exploded.lift('indicator')).toBeGreaterThan(exploded.lift('supply'))
  expect(exploded.scene.faces[0]?.verts[0]?.z).toBeGreaterThan(
    normal.scene.faces[0]?.verts[0]?.z ?? 0,
  )
  expect(assemblyReport(design)).toEqual(before)
})
