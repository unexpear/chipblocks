import { useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { type CircuitFile, systemFile } from './circuit-file.ts'
import type { ProjectChoice } from './project-browser.tsx'
import { bindProjectLibrary } from './project-library.ts'
import type { ProjectTab } from './project-tabs.tsx'
import { manufacturingZipNote } from './save-outcome.ts'
import { newSystemBoard } from './system-boards.ts'
import { demoSystem } from './system-demo.ts'
import { buildSystemZip, systemExportProblems } from './system-export.ts'
import type { SystemBoard, SystemDesign } from './system-model.ts'
import { readSystem } from './system-persistence.ts'
import { systemOperatingPoint } from './system-solve.ts'
import { SystemWorkspace, type SystemWorkspaceProps } from './system-workspace.tsx'
import {
  getUserFootprintsSnapshot,
  mergeUserFootprints,
  subscribeUserFootprints,
} from './user-footprints.ts'
import { getUserPartsSnapshot, mergeUserParts, subscribeUserParts } from './user-parts.ts'

export type SystemTabs = {
  tabs: ProjectTab[]
  snapshots: Map<string, () => CircuitFile>
  open: (choice: ProjectChoice) => void
}

/** Install each board's project-local definitions before resolving any pin or solving the assembly. */
export function bindSystem(design: SystemDesign): SystemDesign {
  const boards = design.boards.map((board) => {
    const { file, ids } = bindProjectLibrary(board.circuit)
    mergeUserParts(file.userParts ?? [])
    mergeUserFootprints(file.userFootprints ?? [])
    if (file === board.circuit) return board
    return {
      ...board,
      circuit: file,
      connectors: board.connectors.map((c) => ({
        ...c,
        pins: c.pins.map((p) => ({
          ...p,
          footprintId: ids.footprints.get(p.footprintId) ?? p.footprintId,
        })),
      })),
    }
  })
  return { ...design, boards }
}

export function startSystem(circuit: CircuitFile, name: string): ProjectChoice {
  const system: SystemDesign = { boards: [], cables: [] }
  if (circuit.nodes.length) system.boards.push(newSystemBoard(circuit, name, system))
  return {
    template: 'blank-system',
    templateName: 'System',
    name: `${name} system`,
    depth: 'block',
    loaded: systemFile(system),
    initialWorkspace: 'system',
  }
}

function download(data: BlobPart, name: string) {
  const url = URL.createObjectURL(new Blob([data]))
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

type Props = Pick<
  SystemWorkspaceProps,
  | 'name'
  | 'active'
  | 'light'
  | 'design'
  | 'saving'
  | 'onChange'
  | 'onUndo'
  | 'onRedo'
  | 'canUndo'
  | 'canRedo'
> & {
  tabId: string
  projects: SystemTabs
  commitFields: () => boolean
}
export function SystemProject(props: Props) {
  const { projects, tabId, design } = props
  const latest = useRef(design)
  latest.current = design
  const [notice, setNotice] = useState<{ design: SystemDesign; text: string | null }>()
  const note = (text: string | null) => setNotice({ design, text })
  const availableBoards = projects.tabs
    .filter((t) => t.id !== tabId && !t.system)
    .map((t) => ({ tabId: t.id, name: t.project.name }))
  const parts = useSyncExternalStore(subscribeUserParts, getUserPartsSnapshot)
  const footprints = useSyncExternalStore(subscribeUserFootprints, getUserFootprintsSnapshot)
  const { analysis, exportProblems } = useMemo(() => {
    // The board resolver looks up pad maps in these registries.
    void parts
    void footprints
    const point = systemOperatingPoint(design)
    return {
      analysis: point.analysis,
      exportProblems: systemExportProblems(design, point.analysis, point.boards),
    }
  }, [design, parts, footprints])

  function change(next: SystemDesign) {
    // The embedded circuits have already passed the file reader. Check new pin/cable
    // records and aggregate size without re-parsing every board on every mouse move.
    const checked = readSystem(next, (data) => ({ ok: true, file: data as CircuitFile }))
    if (!checked.ok) return note(checked.reason)
    setNotice(undefined)
    props.onChange(next)
  }
  function bringBoard(from: string, replace?: SystemBoard) {
    try {
      const source = availableBoards.find((t) => t.tabId === from)
      const snapshot = projects.snapshots.get(from)?.()
      if (!source || !snapshot || snapshot.system || !snapshot.nodes.length)
        return note('Select a nonempty circuit or board tab.')
      const circuit = structuredClone(snapshot)
      const next = replace
        ? design.boards.map((b) =>
            b === replace ? { ...b, circuit, revision: b.revision + 1 } : b,
          )
        : [...design.boards, newSystemBoard(circuit, source.name, design)]
      change(bindSystem({ ...design, boards: next }))
    } catch (error) {
      note(String(error))
    }
  }
  function save() {
    if (!props.commitFields()) return
    if (window.chipblocks?.requestCircuitSave)
      return window.chipblocks.requestCircuitSave(tabId, false)
    try {
      download(JSON.stringify(systemFile(latest.current), null, 2), `${props.name}.chipblocks`)
    } catch (error) {
      note(String(error))
    }
  }
  async function exportAssembly() {
    if (!props.commitFields()) return
    const design = latest.current
    try {
      const result = buildSystemZip(design, new Date())
      if (result.problems.length) return note(result.problems.join(' '))
      if (!window.chipblocks?.saveFabZip)
        return download(new Uint8Array(result.bytes), `${props.name}.zip`)
      const outcome = await window.chipblocks.saveFabZip(result.bytes)
      if (latest.current === design) note(manufacturingZipNote(outcome))
    } catch (error) {
      if (latest.current === design) note(String(error))
    }
  }
  return (
    <SystemWorkspace
      {...props}
      analysis={analysis}
      availableBoards={availableBoards}
      onChange={change}
      onAdd={(from) => bringBoard(from)}
      onRefresh={(id, from) =>
        bringBoard(
          from,
          design.boards.find((b) => b.id === id),
        )
      }
      onOpen={(id, mode) => {
        const board = design.boards.find((b) => b.id === id)
        if (board)
          projects.open({
            name: board.name,
            template: '',
            templateName: 'Board',
            depth: 'block',
            loaded: structuredClone(board.circuit),
            initialWorkspace: mode,
            parentSystem: tabId,
          })
      }}
      onDemo={() => change(demoSystem())}
      onSave={save}
      onExport={() => void exportAssembly()}
      exportProblems={exportProblems}
      exportNote={notice?.design === design ? notice.text : null}
    />
  )
}
