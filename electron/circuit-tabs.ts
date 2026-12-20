import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, realpathSync } from 'node:fs'
import { lstat, readFile, realpath, rename, stat } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import type { SaveDialogOutcome } from '../src/renderer/save-outcome.ts'
import { writeFileAtomic } from './atomic-write.ts'
import { acquireFileLock } from './home-lock.ts'
import { isMissingFile } from './missing-file.ts'

export type CircuitSaveRequest = { tabId: string; designId: string; saveAs: boolean }
export type CircuitReplacement = { tabId: string; ticket: string }

export type OpenedCircuit = { path: string; bytes: Buffer; target?: string }
type CircuitTab = {
  id: string
  designId: string
  path: string | null
  targetKey: string | null
  diskHash: string | null
  saving: boolean
  proposed?: CircuitTab
  previous?: Pick<CircuitTab, 'path' | 'targetKey' | 'diskHash'>
}

// Keep the chosen name for titles and recent projects. Bind the resolved destination
// before reading so a link redirected later cannot grant access to a different file.
export async function readProject(path: string): Promise<OpenedCircuit> {
  const target = await realpath(path)
  return { path, target, bytes: await readFile(target) }
}

function openedKey(file: OpenedCircuit): string {
  if (file.target) return pathKey(file.target)
  // Callers that already have bytes may supply just the selected path.
  try {
    return pathKey(realpathSync.native(file.path))
  } catch (error) {
    if (!isMissingFile(error)) throw error
    return pathKey(file.path)
  }
}

function newDesign(id: string, file: OpenedCircuit | null, targetKey: string | null): CircuitTab {
  return {
    id,
    designId: randomUUID(),
    path: file?.path ?? null,
    targetKey,
    diskHash: file ? createHash('sha256').update(file.bytes).digest('hex') : null,
    saving: false,
  }
}

function pathKey(path: string): string {
  const full = resolve(path)
  return process.platform === 'win32' ? full.toLowerCase() : full
}

export const circuitPathBusy =
  'This file is open in another tab or still being saved. Switch to that tab or choose a different file.'

class SaveConflict extends Error {}

async function saveTarget(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch (error) {
    if (!isMissingFile(error)) throw new SaveConflict('Cannot resolve the project file.')
  }
  // A new name may be in a linked folder. A dangling link also gives ENOENT
  // from realpath, but replacing that directory entry would destroy the link.
  try {
    await lstat(path)
  } catch (error) {
    if (isMissingFile(error)) {
      const folder = await realpath(dirname(path)).catch(() => null)
      if (!folder) throw new SaveConflict('Cannot resolve the project folder.')
      return join(folder, basename(path))
    }
  }
  throw new SaveConflict('The project link is broken or its target cannot be checked.')
}

// The compare-and-rename must run under the same lock in every ChipBlocks process.
// Refuse a concurrent Save As too, before it can overwrite the other writer's new file.
const writeProject: typeof writeFileAtomic = async (path, text, io) => {
  const lockPath = join(dirname(path), `.${basename(path)}.chipblocks-save.lock`)
  const held = await acquireFileLock(lockPath, { purpose: 'project', timeoutMs: 0 })
  if (!held.ok) {
    throw new SaveConflict(
      held.owner
        ? 'Another window is saving this project. Wait for it to finish and try again.'
        : 'Cannot lock the project for saving. Check the folder and try again.',
    )
  }
  const heartbeat = setInterval(() => void held.lock.refresh(), 5000)
  try {
    await writeFileAtomic(path, text, io)
  } finally {
    clearInterval(heartbeat)
    await held.lock.release()
  }
}

// Compare bytes just before each rename, after the temporary file has been flushed.
// A timestamp alone misses same-time edits and flags harmless rewrites.
function checkedRename(previous: string, next: string) {
  return async (from: string, to: string) => {
    const hash = createHash('sha256')
    try {
      const before = await stat(to, { bigint: true })
      if (!before.isFile()) throw new SaveConflict('The project path no longer points to a file.')
      for await (const chunk of createReadStream(to, { end: Number(before.size) })) {
        hash.update(chunk)
      }
      const after = await stat(to, { bigint: true })
      if (
        before.dev !== after.dev ||
        before.ino !== after.ino ||
        before.size !== after.size ||
        before.mtimeNs !== after.mtimeNs
      ) {
        throw new SaveConflict('The project file changed while it was being checked.')
      }
    } catch (error) {
      if (error instanceof SaveConflict) throw error
      throw new SaveConflict(
        isMissingFile(error)
          ? 'The project file was moved or deleted.'
          : 'The project file could not be checked for outside changes.',
      )
    }
    const current = hash.digest('hex')
    if (current !== previous && current !== next) {
      throw new SaveConflict('The project file changed on disk since you opened or saved it.')
    }
    await rename(from, to)
  }
}

/** Only main binds a path, after a validated Open or a successful Save dialog. */
export class CircuitTabs {
  private readonly tabs = new Map<string, CircuitTab>()
  private readonly writing = new Set<string>()
  private readonly drawing = new Set<string>()
  private selected: string | null = null

  get active(): CircuitTab | undefined {
    return this.selected === null ? undefined : this.tabs.get(this.selected)
  }

  get canExport(): boolean {
    const tab = this.active
    return !!tab && !tab.previous && !this.drawing.has(tab.id)
  }

  get canReplace(): boolean {
    return this.canExport && !this.active?.saving
  }

  get saving(): boolean {
    return this.writing.size > 0 || [...this.tabs.values()].some((tab) => tab.saving)
  }

  setDrawing(id: string, drawing: boolean): void {
    if (drawing) this.drawing.add(id)
    else this.drawing.delete(id)
  }

  private owner(key: string): string | undefined {
    for (const tab of this.tabs.values()) {
      if (tab.targetKey === key) return tab.id
    }
    return undefined
  }

  private unavailable(id: string, key: string): boolean {
    const owner = this.owner(key)
    if (owner !== undefined && owner !== id) return true
    return this.reserved(key)
  }

  private reserved(key: string): boolean {
    if (this.writing.has(key)) return true
    for (const tab of this.tabs.values()) {
      if (tab.previous?.targetKey === key) return true
    }
    return false
  }

  open(file: OpenedCircuit): string | null {
    const key = openedKey(file)
    const existing = this.owner(key)
    if (existing) return existing
    if (this.reserved(key)) return null
    const id = randomUUID()
    this.tabs.set(id, newDesign(id, file, key))
    return id
  }

  select(id: string | null): void {
    if (id !== null && !this.tabs.has(id)) this.tabs.set(id, newDesign(id, null, null))
    this.selected = id
  }

  close(id: string): void {
    if (this.selected === id) this.selected = null
    this.tabs.delete(id)
    this.drawing.delete(id)
  }

  // A native file picker only proposes a replacement. Keep the original save path and
  // disk fingerprint until the renderer has decoded the file and can install the design.
  proposeReplacement(file: OpenedCircuit | null): CircuitReplacement | undefined {
    const tab = this.active
    if (!tab || !this.canReplace) return
    const key = file && openedKey(file)
    if (key && this.unavailable(tab.id, key)) return
    tab.proposed = newDesign(tab.id, file, key)
    return { tabId: tab.id, ticket: tab.proposed.designId }
  }

  acceptReplacement(request: CircuitReplacement): boolean {
    const tab = this.active
    if (!tab || tab.id !== request.tabId || !this.canReplace) return false
    const proposed = tab.proposed
    if (!proposed || proposed.designId !== request.ticket) return false
    if (proposed.targetKey && this.unavailable(tab.id, proposed.targetKey)) return false
    // File ▸ Open draws in batches. Keep both paths reserved until the user can
    // no longer stop the draw. Netlist and chip imports finish in one step.
    if (proposed.path) {
      proposed.previous = { path: tab.path, targetKey: tab.targetKey, diskHash: tab.diskHash }
    }
    this.tabs.set(tab.id, proposed)
    return true
  }

  finishOpen(request: CircuitReplacement, stopped: boolean): void {
    const tab = this.tabs.get(request.tabId)
    if (!tab?.previous || tab.designId !== request.ticket) return
    if (stopped) {
      tab.path = tab.previous.path
      tab.targetKey = tab.previous.targetKey
      tab.diskHash = tab.previous.diskHash
      tab.designId = randomUUID()
    }
    delete tab.previous
  }

  replace(id: string, file: OpenedCircuit | null): boolean {
    const key = file && openedKey(file)
    if (!this.tabs.has(id) || (key && this.unavailable(id, key))) return false
    this.tabs.set(id, newDesign(id, file, key))
    return true
  }

  requestSave(saveAs: boolean): CircuitSaveRequest | undefined {
    const tab = this.active
    if (tab) return { tabId: tab.id, designId: tab.designId, saveAs }
  }

  async save(
    request: CircuitSaveRequest,
    text: string,
    choose: (defaultPath: string) => Promise<string | undefined>,
    write = writeProject,
  ): Promise<SaveDialogOutcome> {
    const tab = this.active
    if (!tab || tab.id !== request.tabId || tab.designId !== request.designId) {
      return { ok: false, reason: 'The active project changed. Select the project and save again.' }
    }
    if (tab.previous || this.drawing.has(tab.id)) {
      return { ok: false, reason: 'Wait for the drawing to finish or press Stop before saving.' }
    }
    if (tab.saving) {
      return { ok: false, reason: 'This project is still saving. Please wait and save again.' }
    }
    tab.saving = true
    let reserved: string | undefined
    try {
      const path =
        request.saveAs || !tab.path ? await choose(tab.path ?? 'circuit.chipblocks') : tab.path
      if (!path || this.tabs.get(tab.id) !== tab) return { ok: false, cancelled: true }
      if (this.unavailable(tab.id, pathKey(path))) return { ok: false, reason: circuitPathBusy }
      const target = await saveTarget(path)
      if (this.tabs.get(tab.id) !== tab) return { ok: false, cancelled: true }
      const key = pathKey(target)
      if (tab.path && pathKey(path) === pathKey(tab.path) && key !== tab.targetKey) {
        throw new SaveConflict('The project path now points to a different file.')
      }
      if (this.unavailable(tab.id, key)) return { ok: false, reason: circuitPathBusy }
      // Save As must reserve the new path before the write, even if its tab closes meanwhile.
      reserved = key
      this.writing.add(key)
      const next = createHash('sha256').update(text).digest('hex')
      const commit =
        tab.diskHash && tab.targetKey === key ? checkedRename(tab.diskHash, next) : rename
      await write(target === resolve(path) ? path : target, text, {
        rename: async (from, to) => {
          if (pathKey(await saveTarget(path)) !== key) {
            throw new SaveConflict('The project path changed while saving.')
          }
          await commit(from, to)
        },
      })
      if (tab.path !== path) tab.designId = randomUUID()
      tab.path = path
      tab.targetKey = key
      tab.diskHash = next
      return { ok: true, path }
    } catch (error) {
      if (!(error instanceof SaveConflict)) throw error
      return {
        ok: false,
        reason: `${error.message} Use File ▸ Save Circuit As… to keep your work in a different file.`,
      }
    } finally {
      if (reserved !== undefined) this.writing.delete(reserved)
      tab.saving = false
    }
  }
}
