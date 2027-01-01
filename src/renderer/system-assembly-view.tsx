import { useState } from 'react'
import type { Vec3 } from './pcb-3d.ts'
import {
  type AssemblyPath,
  type BoardPose,
  defaultAssembly,
  FIT_LIMITS,
  type InstalledBoard,
  inspectAssembly,
  MM_LIMIT,
  mmText,
  type SystemAssemblyLayout,
} from './system-assembly.ts'
import { AssemblyScene } from './system-assembly-scene.tsx'
import { endpointKey, type SystemDesign } from './system-model.ts'
import { endpointTitle } from './system-ui.ts'
import { Field } from './system-ui-editors.tsx'
import type { SystemWorkspaceProps } from './system-workspace.tsx'
import './system-assembly.css'

const axes = ['x', 'y', 'z'] as const
const position = (p: Vec3) => axes.map((k) => mmText(p[k])).join(', ')
function keys(items: readonly { x: number; y: number; z?: number }[]) {
  const counts = new Map<string, number>()
  return items.map((p) => {
    const key = JSON.stringify([p.x, p.y, p.z])
    const n = (counts.get(key) ?? 0) + 1
    counts.set(key, n)
    return key + n
  })
}

type Change = (next: SystemDesign) => void
type Move = (pose: BoardPose) => void

function Coordinates({
  point,
  edit,
  min = -MM_LIMIT,
}: {
  point: Vec3
  edit: (next: Vec3) => void
  min?: number
}) {
  return (
    <div className="sys-coordinates">
      {axes.map((k) => (
        <Field
          key={k}
          label={`${k.toUpperCase()} (mm)`}
          value={Number(point[k].toPrecision(12))}
          min={min}
          max={MM_LIMIT}
          commit={(v) => edit({ ...point, [k]: Number(v) })}
        />
      ))}
    </div>
  )
}

function BoardPanel({
  active,
  move,
  onOpen,
}: {
  active: InstalledBoard
  move: Move
  onOpen: SystemWorkspaceProps['onOpen'] | undefined
}) {
  const { source, pose, board, slab, holes, unknown } = active
  const { mounts } = pose
  const mountKeys = keys(mounts),
    holeKeys = keys(holes)
  const free = holes.filter((h) => !mounts.some((m) => m.x === h.x && m.y === h.y))
  function addMount() {
    const hole = free[0]
    const { x, y } = hole ?? {
      x: board.outline.x + board.outline.w / 2,
      y: board.outline.y + board.outline.h / 2,
    }
    move({
      ...pose,
      mounts: [
        ...mounts,
        { x, y, screwMm: hole?.diameter ?? 3, postMm: hole ? hole.diameter + 2 : 5 },
      ],
    })
  }
  return (
    <>
      <div className="sys-supply">
        <strong>Rev {source.revision}</strong>
        <code>
          {mmText(board.outline.w)} × {mmText(board.outline.h)} × {mmText(slab.hi.z - slab.lo.z)} mm
        </code>
      </div>
      <p>Position the bottom corner with the lowest X and Y. Z sets the height above the floor.</p>
      <Coordinates point={pose} edit={(p) => move({ ...pose, ...p })} />
      <div className="sys-pair">
        <label>
          Turn about Z
          <select
            value={pose.rotation}
            onChange={(e) =>
              move({ ...pose, rotation: Number(e.target.value) as BoardPose['rotation'] })
            }
          >
            {[0, 90, 180, 270].map((angle) => (
              <option key={angle} value={angle}>
                {angle}°
              </option>
            ))}
          </select>
        </label>
        {onOpen && (
          <button type="button" onClick={() => onOpen(source.id, 'board')}>
            Open PCB
          </button>
        )}
      </div>
      {unknown.length > 0 && (
        <p className="sys-assembly-warning">
          Missing body size for {unknown.join(', ')}. Check the fit by hand.
        </p>
      )}
      <h3>Connector positions · mm</h3>
      <p>
        Pad centres or header tips. Move a part on the PCB and refresh its snapshot to change a pin
        position.
      </p>
      {source.connectors.map((c) =>
        c.pins.map((p) => {
          const id = endpointKey({ boardId: source.id, connectorId: c.id, pinId: p.id })
          const pin = active.pins.get(id)
          return (
            <div key={id} className="sys-supply">
              <span>
                {c.name} · {p.label} · pad {p.pad}
              </span>
              <code>{pin ? position(pin) : 'Unplaced'}</code>
            </div>
          )
        }),
      )}
      <h3>Mounting holes and standoffs</h3>
      <p>
        {holes.length} non-plated holes on this PCB. Match post centres in PCB coordinates. Planning
        a post here leaves the drill file unchanged.
      </p>
      {mounts.map((mount, i) => {
        function edit(patch: Partial<typeof mount>) {
          move({ ...pose, mounts: mounts.map((m) => (m === mount ? { ...m, ...patch } : m)) })
        }
        return (
          <div className="sys-pin-editor" key={mountKeys[i]}>
            <div className="sys-supply">
              <strong>
                Post {i + 1} · {mmText(pose.z)} mm tall
              </strong>
              <button
                type="button"
                className="sys-remove"
                onClick={() => move({ ...pose, mounts: mounts.filter((m) => m !== mount) })}
              >
                Remove
              </button>
            </div>
            {holes.length > 0 && (
              <label>
                Hole centre and diameter
                <select
                  value={holes.findIndex((h) => h.x === mount.x && h.y === mount.y)}
                  onChange={(e) => {
                    const h = holes[Number(e.target.value)]
                    if (h) edit({ x: h.x, y: h.y })
                  }}
                >
                  <option disabled value={-1}>
                    No match
                  </option>
                  {holes.map((h, j) => (
                    <option key={holeKeys[j]} value={j}>
                      {mmText(h.x)}, {mmText(h.y)} · Ø{mmText(h.diameter)} mm
                    </option>
                  ))}
                </select>
              </label>
            )}
            <div className="sys-pair">
              <Field
                label="PCB X (mm)"
                value={Number(mount.x.toPrecision(12))}
                min={-MM_LIMIT}
                max={MM_LIMIT}
                commit={(v) => edit({ x: Number(v) })}
              />
              <Field
                label="PCB Y (mm)"
                value={Number(mount.y.toPrecision(12))}
                min={-MM_LIMIT}
                max={MM_LIMIT}
                commit={(v) => edit({ y: Number(v) })}
              />
              <Field
                label="Post Ø (mm)"
                value={mount.postMm}
                min={0.001}
                max={MM_LIMIT}
                commit={(v) => edit({ postMm: Number(v) })}
              />
              <Field
                label="Screw Ø (mm)"
                value={mount.screwMm}
                min={0.001}
                max={MM_LIMIT}
                commit={(v) => edit({ screwMm: Number(v) })}
              />
            </div>
          </div>
        )
      })}
      <button type="button" disabled={mounts.length >= 16} onClick={addMount}>
        {free.length ? 'Add post at next hole' : 'Plan a standoff'}
      </button>
    </>
  )
}

function RoutePanel({
  design,
  layout,
  route,
  move,
  onChange,
  highZ,
}: {
  design: SystemDesign
  layout: SystemAssemblyLayout
  route: AssemblyPath
  move: Move
  onChange: Change
  highZ: number
}) {
  const { cable, start, end, lengthMm, points } = route
  const assigned = 1000 * cable.lengthM
  const target = layout.poses.find((p) => p.boardId === cable.to.boardId)
  const bends = points.slice(1, -1)
  const bendKeys = keys(bends)
  function path(next: Vec3[]) {
    const routes = layout.routes.filter((r) => r.cableId !== cable.id)
    if (next.length) routes.push({ cableId: cable.id, bends: next })
    onChange({ ...design, assembly: { ...layout, routes } })
  }
  function insert(i: number) {
    const a = points[i],
      b = points[i + 1]
    if (a && b)
      path([
        ...bends.slice(0, i),
        { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, z: (a.z + b.z) / 2 },
        ...bends.slice(i),
      ])
  }
  const minMm = Math.max(1, Math.ceil(lengthMm))
  return (
    <>
      <div className="sys-supply">
        <strong>Route minimum</strong>
        <code>{mmText(lengthMm)} mm</code>
      </div>
      <Field
        label="Assigned length (mm)"
        min={1}
        max={10_000_000}
        value={assigned}
        commit={(v) =>
          onChange({
            ...design,
            assembly: layout,
            cables: design.cables.map((c) =>
              c === cable ? { ...c, lengthM: Number(v) / 1000 } : c,
            ),
          })
        }
      />
      <p className={assigned < lengthMm ? 'sys-assembly-warning' : ''}>
        {mmText(assigned - lengthMm)} mm remaining before slack, bends and terminations. The
        assigned length also sets the electrical model.
      </p>
      <button
        type="button"
        disabled={minMm > 10_000_000 || minMm === assigned}
        onClick={() =>
          onChange({
            ...design,
            assembly: layout,
            cables: design.cables.map((c) => (c === cable ? { ...c, lengthM: minMm / 1000 } : c)),
          })
        }
      >
        Set to minimum · {minMm} mm
      </button>
      <h3>Pin alignment · mm</h3>
      <div>
        {endpointTitle(design, cable.from)}
        <br />
        <code>{position(start)}</code>
      </div>
      <div>
        {endpointTitle(design, cable.to)}
        <br />
        <code>{position(end)}</code>
      </div>
      <p>Offset from first pin to second</p>
      <div className="sys-metrics">
        {axes.map((k) => (
          <span key={k}>
            {k.toUpperCase()}
            <code>{mmText(end[k] - start[k])}</code>
          </span>
        ))}
      </div>
      {target && (
        <>
          <p>Move the destination board to align the two pins.</p>
          <div className="sys-pair">
            {(['x', 'y'] as const).map((k) => (
              <button
                key={k}
                type="button"
                disabled={Math.abs(start[k] - end[k]) < 1e-7}
                onClick={() => move({ ...target, [k]: target[k] + start[k] - end[k] })}
              >
                Align {k.toUpperCase()}
              </button>
            ))}
          </div>
        </>
      )}
      <h3>Path in enclosure coordinates</h3>
      <div className="sys-pair">
        <button type="button" disabled={!bends.length} onClick={() => path([])}>
          Direct
        </button>
        <button
          type="button"
          onClick={() =>
            path([
              { ...start, z: highZ },
              { ...end, z: highZ },
            ])
          }
        >
          Over boards
        </button>
      </div>
      <p>
        Over boards adds two bends 2 mm above the tallest modeled part. Adjust each point to suit
        your cable.
      </p>
      {bends.map((p, i) => (
        <div className="sys-pin-editor" key={bendKeys[i]}>
          <div className="sys-supply">
            <strong>Bend {i + 1}</strong>
            <button type="button" disabled={bends.length >= 16} onClick={() => insert(i)}>
              Insert before
            </button>
            <button
              type="button"
              className="sys-remove"
              onClick={() => path(bends.filter((b) => b !== p))}
            >
              Remove
            </button>
          </div>
          <Coordinates point={p} edit={(point) => path(bends.map((b) => (b === p ? point : b)))} />
        </div>
      ))}
      <button type="button" disabled={bends.length >= 16} onClick={() => insert(bends.length)}>
        Add bend
      </button>
    </>
  )
}

export function SystemAssembly({
  design,
  onChange,
  onOpen,
}: Pick<SystemWorkspaceProps, 'design' | 'onChange'> &
  Partial<Pick<SystemWorkspaceProps, 'onOpen'>>) {
  const [boardId, setBoardId] = useState('')
  const [cableId, setCableId] = useState('')
  const [page, setPage] = useState<'Boards' | 'Cables' | 'Fit'>('Boards')
  const inspection = inspectAssembly(design, design.assembly ?? defaultAssembly(design))
  const { layout, boards, paths, problems } = inspection
  const active = boards.find((b) => b.source.id === boardId) ?? boards[0]
  const cable = design.cables.find((c) => c.id === cableId) ?? design.cables[0]
  const route = paths.find((p) => p.cable === cable)
  if (!active)
    return (
      <div className="sys-empty">
        <p>Add a board in Wiring to start a physical layout.</p>
      </div>
    )
  function edit(patch: Partial<SystemAssemblyLayout>) {
    onChange({ ...design, assembly: { ...layout, ...patch } })
  }
  function move(next: BoardPose) {
    edit({ poses: layout.poses.map((p) => (p.boardId === next.boardId ? next : p)) })
  }
  function select(id: string) {
    setBoardId(id)
    setPage('Boards')
  }
  const highZ = Math.max(...boards.map((b) => b.bounds.hi.z)) + 2
  return (
    <div className="sys-body sys-assembly">
      <main>
        <AssemblyScene
          inspection={inspection}
          active={active}
          select={select}
          move={move}
          cableId={page === 'Cables' ? cable?.id : undefined}
        />
        <div className="sys-tools">
          <label>
            Selected board
            <select value={active.source.id} onChange={(e) => select(e.target.value)}>
              {boards.map((b, i) => (
                <option key={b.source.id} value={b.source.id}>
                  {String(i + 1).padStart(2, '0')} · {b.source.name}
                </option>
              ))}
            </select>
          </label>
          <button
            className="sys-status"
            type="button"
            data-issue={problems.length > 0}
            onClick={() => setPage('Fit')}
          >
            {problems.length ? `${problems.length} fit issues` : 'No modeled conflicts'}
          </button>
        </div>
      </main>
      <aside>
        <nav aria-label="Assembly tools">
          {(['Boards', 'Cables', 'Fit'] as const).map((name) => (
            <button
              key={name}
              type="button"
              aria-pressed={page === name}
              onClick={() => setPage(name)}
            >
              {name}
            </button>
          ))}
        </nav>
        <div className="sys-details" key={page}>
          {!design.assembly && (
            <>
              <p>
                Preview only. Enable this layout or edit a dimension to save it and check fit before
                export.
              </p>
              <button type="button" className="sys-primary" onClick={() => edit({})}>
                Use this layout
              </button>
            </>
          )}
          {page === 'Boards' && (
            <BoardPanel key={active.source.id} active={active} move={move} onOpen={onOpen} />
          )}
          {page === 'Cables' &&
            (cable ? (
              <>
                <label>
                  Cable path
                  <select value={cable.id} onChange={(e) => setCableId(e.target.value)}>
                    {design.cables.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </label>
                {route ? (
                  <RoutePanel
                    key={cable.id}
                    design={design}
                    layout={layout}
                    route={route}
                    move={move}
                    onChange={onChange}
                    highZ={highZ}
                  />
                ) : (
                  <p>Connect both ends to placed pads before routing this cable.</p>
                )}
              </>
            ) : (
              <p>Connect two boards to plan cable paths.</p>
            ))}
          {page === 'Fit' && (
            <>
              <strong>Enclosure interior</strong>
              <Coordinates
                point={layout.enclosure}
                min={0.001}
                edit={(enclosure) => edit({ enclosure })}
              />
              <Field
                label="Board and wall clearance (mm)"
                min={0}
                max={MM_LIMIT}
                value={layout.clearanceMm}
                commit={(v) => edit({ clearanceMm: Number(v) })}
              />
              <h3>Fit check</h3>
              {problems.length ? (
                Array.from(new Set(problems), (msg) => (
                  <p className="sys-assembly-warning" key={msg}>
                    {msg}
                  </p>
                ))
              ) : (
                <p>No modeled conflicts found.</p>
              )}
              <strong>Verify separately</strong>
              {boards.map((b) => (
                <div key={b.source.id}>
                  {b.unknown.length > 0 && (
                    <p>
                      {b.source.name} · missing dimensions for {b.unknown.join(', ')}
                    </p>
                  )}
                  {!b.posts.length && <p>{b.source.name} · no standoffs assigned</p>}
                </div>
              ))}
              <p>{FIT_LIMITS}</p>
              {design.assembly && (
                <button
                  type="button"
                  className="sys-remove"
                  onClick={() => {
                    const copy = { ...design }
                    delete copy.assembly
                    onChange(copy)
                  }}
                >
                  Remove saved layout
                </button>
              )}
            </>
          )}
        </div>
      </aside>
    </div>
  )
}
