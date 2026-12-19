import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import type { SaveDialogOutcome } from '../src/renderer/save-outcome.ts'
import { writeFileAtomic } from './atomic-write.ts'

export type CircuitSaveRequest = { tabId: string; designId: string; saveAs: boolean }

type CircuitTab = { id: string; designId: string; path: string | null; saving: boolean }

function newDesign(id: string, path: string | null): CircuitTab {
  return { id, designId: randomUUID(), path, saving: false }
}

function pathKey(path: string): string {
  const full = resolve(path)
  return process.platform === 'win32' ? full.toLowerCase() : full
}

export const circuitPathBusy =
  'This file is open in another tab or still being saved. Switch to that tab or choose a different file.'

/** Only main binds a path, after a validated Open or a successful Save dialog. */
export class CircuitTabs {
  private readonly tabs = new Map<string, CircuitTab>()
  private readonly writing = new Set<string>()
  private selected: string | null = null

  get active(): CircuitTab | undefined {
    return this.selected === null ? undefined : this.tabs.get(this.selected)
  }

  private owner(key: string): string | undefined {
    for (const tab of this.tabs.values()) {
      if (tab.path && pathKey(tab.path) === key) return tab.id
    }
    return undefined
  }

  private unavailable(id: string, key: string): boolean {
    const owner = this.owner(key)
    return this.writing.has(key) || (owner !== undefined && owner !== id)
  }

  open(path: string): string | null {
    const key = pathKey(path)
    const existing = this.owner(key)
    if (existing) return existing
    if (this.writing.has(key)) return null
    const id = randomUUID()
    this.tabs.set(id, newDesign(id, path))
    return id
  }

  select(id: string | null): void {
    if (id !== null && !this.tabs.has(id)) this.tabs.set(id, newDesign(id, null))
    this.selected = id
  }

  close(id: string): void {
    if (this.selected === id) this.selected = null
    this.tabs.delete(id)
  }

  replace(id: string, path: string | null): boolean {
    if (!this.tabs.has(id) || (path && this.unavailable(id, pathKey(path)))) return false
    this.tabs.set(id, newDesign(id, path))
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
    write = writeFileAtomic,
  ): Promise<SaveDialogOutcome> {
    const tab = this.active
    if (!tab || tab.id !== request.tabId || tab.designId !== request.designId) {
      return { ok: false, reason: 'The active project changed. Select the project and save again.' }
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
      const key = pathKey(path)
      if (this.unavailable(tab.id, key)) return { ok: false, reason: circuitPathBusy }
      // Save As must reserve the new path before the write, even if its tab closes meanwhile.
      reserved = key
      this.writing.add(key)
      await write(path, text)
      if (tab.path !== path) tab.designId = randomUUID()
      tab.path = path
      return { ok: true, path }
    } finally {
      if (reserved !== undefined) this.writing.delete(reserved)
      tab.saving = false
    }
  }
}
