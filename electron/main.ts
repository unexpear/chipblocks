import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  type MenuItemConstructorOptions,
  safeStorage,
  session,
} from 'electron'
import { packIdProblem } from '../src/renderer/content-pack.ts'
import {
  REGISTRY_DOWNLOAD_TIMEOUT_MS,
  REGISTRY_MAX_PACK_BYTES,
} from '../src/renderer/content-registry.ts'
import { DEFAULT_KEYBINDS, type Keybinds, mergeKeybinds } from '../src/renderer/keybinds.ts'
import { isRotationState } from '../src/renderer/rotation-state.ts'
import type { SaveDialogOutcome } from '../src/renderer/save-outcome.ts'
import { writeFileAtomic } from './atomic-write.ts'
import {
  CANVAS_LOADING_ITEMS,
  type CanvasLoadingItemId,
  canvasLoadingItems,
} from './canvas-menu.ts'
import { planChipDescriptionRequest } from './chip-description.ts'
import { type CircuitOpenDecision, decideCircuitOpen } from './circuit-open.ts'
import {
  type CircuitReplacement,
  type CircuitSaveRequest,
  CircuitTabs,
  circuitPathBusy,
  type OpenedCircuit,
  readProject,
} from './circuit-tabs.ts'
import { type ContentStore, createContentStore } from './content-store.ts'
import { createChangeNotifier, watchContentHome } from './content-watch.ts'
import { ContentLock } from './home-lock.ts'
import { isMissingFile } from './missing-file.ts'
import { isInternalNavigation } from './navigation.ts'
import { downloadBounded } from './registry-download.ts'
import type { SealCrypto } from './trust-seal.ts'

// Reconstruct __dirname under ESM output (package.json is type: module).
const moduleDir = dirname(fileURLToPath(import.meta.url))

// Dev-only, env-gated: open a Chrome DevTools Protocol endpoint so the REAL window can be driven +
// screenshotted over CDP for verification. No effect in production (the env var is never set there);
// the switches must be appended before the app is ready.
if (process.env.CHIP_DEBUG_PORT) {
  app.commandLine.appendSwitch('remote-debugging-port', process.env.CHIP_DEBUG_PORT)
  app.commandLine.appendSwitch('remote-allow-origins', '*')
  // Keep the compositor producing frames while the window is covered or minimized. Windows' native
  // occlusion tracking otherwise marks the page hidden and stops requestAnimationFrame entirely
  // (even with backgroundThrottling off), which freezes React Flow's node measuring — new nodes
  // stay visibility:hidden and CDP-driven verification clicks fall through to the pane.
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion')
}

// ---------------------------------------------------------------------------
// Save / Load (S19-v3-52). The renderer holds the circuit; the main process
// owns the file dialogs + disk I/O. Open validates HERE (a bad file gets a
// native error box and never reaches the canvas); Save asks the renderer for
// the serialized circuit, then writes it.
// ---------------------------------------------------------------------------

const CIRCUIT_FILTERS = [{ name: 'ChipBlocks Circuit', extensions: ['chipblocks'] }]
const NETLIST_FILTERS = [
  {
    name: 'Schematic / netlist',
    extensions: ['cir', 'net', 'sp', 'spice', 'ckt', 'kicad_sch', 'v', 'sv', 'verilog'],
  },
  { name: 'SPICE netlist', extensions: ['cir', 'net', 'sp', 'spice', 'ckt'] },
  { name: 'KiCad schematic', extensions: ['kicad_sch'] },
  { name: 'Verilog', extensions: ['v', 'sv', 'verilog'] },
  { name: 'All files', extensions: ['*'] },
]
const VERILOG_FILTERS = [
  { name: 'Verilog', extensions: ['v'] },
  { name: 'All files', extensions: ['*'] },
]
const GDS_FILTERS = [
  { name: 'GDSII layout', extensions: ['gds'] },
  { name: 'All files', extensions: ['*'] },
]
const OASIS_FILTERS = [
  { name: 'OASIS layout', extensions: ['oas'] },
  { name: 'All files', extensions: ['*'] },
]
const LEF_FILTERS = [
  { name: 'LEF library', extensions: ['lef'] },
  { name: 'All files', extensions: ['*'] },
]
const DEF_FILTERS = [
  { name: 'DEF placed design', extensions: ['def'] },
  { name: 'All files', extensions: ['*'] },
]
const LIB_FILTERS = [
  { name: 'Liberty timing library', extensions: ['lib'] },
  { name: 'All files', extensions: ['*'] },
]
// A programmed FPGA chip file, and the open-source description of the chip it was programmed into. Only the
// extensions the renderer can actually read are offered by name; All files is there so anything else can be
// tried and get the renderer's specific refusal rather than being hidden behind a filter.
const BITSTREAM_FILTERS = [
  { name: 'FPGA chip file', extensions: ['bin', 'asc', 'bit', 'fs'] },
  { name: 'All files', extensions: ['*'] },
]
const CHIP_DESCRIPTION_FILTERS = [
  { name: 'FPGA chip description', extensions: ['txt', 'db', 'json'] },
  { name: 'All files', extensions: ['*'] },
]

let circuitTabs = new CircuitTabs()
let activeEdited = false
let activeSystem = false

function allowReplacement(window: BrowserWindow): boolean {
  if (!circuitTabs.canReplace) return false
  if (!activeEdited) return true
  return (
    dialog.showMessageBoxSync(window, {
      type: 'warning',
      title: 'Unsaved changes',
      message: 'Replace the project in this tab?',
      detail:
        'Replacing it will discard your unsaved changes. Choose Keep editing to save them first.',
      buttons: ['Replace project', 'Keep editing'],
      defaultId: 1,
      cancelId: 1,
    }) === 0
  )
}

function updateCircuitTitle(window: BrowserWindow): void {
  if (window.isDestroyed()) return
  const path = circuitTabs.active?.path
  window.setTitle(path ? `ChipBlocks — ${basename(path)}` : 'ChipBlocks')
}

/**
 * Whether a project's circuit canvas is on screen — the renderer says so whenever the user changes tab.
 *
 * The three File items below hand a file to that canvas. Without one there is nothing listening: measured in
 * the running app, picking "Read an FPGA Chip File…" from the My Projects screen opened the file chooser, read
 * the file, and then showed the user nothing whatsoever. Worse, with two projects open it was delivered to
 * whichever tab happened to have subscribed last — so a design could be read into a tab the user was not
 * looking at, over the top of the work already in it. The renderer now only listens in the tab on screen, and
 * these items go grey when there is no such tab, so the door is shut at both ends.
 */
function updateCanvasMenu(): void {
  const file = Menu.getApplicationMenu()?.items.find((item) => item.label === 'File')
  for (const item of file?.submenu?.items ?? []) {
    if (item.type === 'separator' || item.role === 'quit') continue
    if (
      activeSystem &&
      !['open-circuit', 'save-circuit', 'save-circuit-as', 'save-template'].includes(item.id)
    ) {
      item.enabled = false
      continue
    }
    item.enabled = CANVAS_LOADING_ITEMS.some((load) => load.id === item.id)
      ? circuitTabs.canReplace
      : circuitTabs.canExport
  }
}

async function openCircuit(window: BrowserWindow): Promise<void> {
  const tab = circuitTabs.active
  if (!tab || !circuitTabs.canReplace) return
  const picked = await dialog.showOpenDialog(window, {
    filters: CIRCUIT_FILTERS,
    properties: ['openFile'],
  })
  const path = picked.filePaths[0]
  if (picked.canceled || path === undefined) return
  let file: OpenedCircuit
  try {
    file = await readProject(path)
  } catch (error) {
    dialog.showErrorBox('Could not open circuit', `Reading the file failed: ${String(error)}`)
    return
  }
  // Refuse invalid or oversized designs before changing the tab's save destination.
  if (tab !== circuitTabs.active) return
  const text = file.bytes.toString('utf8')
  const decision = decideCircuitOpen(text)
  if (!decision.ok) {
    dialog.showErrorBox('Could not open circuit', decision.reason)
    return
  }
  if (!allowReplacement(window)) return
  const replacement = circuitTabs.proposeReplacement(file)
  if (!replacement) {
    dialog.showErrorBox('Could not open circuit', circuitPathBusy)
    return
  }
  window.webContents.send('file:opened', { text, path, replacement })
}

async function importNetlist(window: BrowserWindow): Promise<void> {
  const tab = circuitTabs.active
  if (!tab || !circuitTabs.canReplace) return
  // Several files at once, because a real Verilog design IS several files — a CPU core in one, the system
  // that instantiates it in another. Picking only the system file made the core look like a module nobody
  // defined, and the whole design was refused for a definition sitting in the folder beside it.
  const picked = await dialog.showOpenDialog(window, {
    filters: NETLIST_FILTERS,
    properties: ['openFile', 'multiSelections'],
  })
  if (picked.canceled || picked.filePaths.length === 0) return
  const files = await readAllAsText(picked.filePaths)
  if (files === null) {
    dialog.showErrorBox(
      'Could not import netlist',
      'One of the files you chose could not be read. Nothing has been changed.',
    )
    return
  }
  // The renderer may refuse a netlist after parsing it. Only an accepted import detaches the old file.
  if (tab !== circuitTabs.active || !allowReplacement(window)) return
  const replacement = circuitTabs.proposeReplacement(null)
  if (replacement) window.webContents.send('file:netlist-opened', { files, replacement })
}

async function openBitstream(window: BrowserWindow): Promise<void> {
  const tab = circuitTabs.active
  if (!tab || !circuitTabs.canReplace) return
  const picked = await dialog.showOpenDialog(window, {
    filters: BITSTREAM_FILTERS,
    properties: ['openFile'],
  })
  const path = picked.filePaths[0]
  if (picked.canceled || path === undefined) return
  let bytes: Buffer
  try {
    bytes = await readFile(path)
  } catch (error) {
    dialog.showErrorBox('Could not open the chip file', `Reading the file failed: ${String(error)}`)
    return
  }
  // Bytes, not text: a bitstream is binary and utf8 decoding would corrupt it. The renderer decides what the
  // file IS — main deliberately does not validate here, because the renderer's refusal names the chip and says
  // which description file to go and find, which a native error box cannot.
  if (tab !== circuitTabs.active || !allowReplacement(window)) return
  const replacement = circuitTabs.proposeReplacement(null)
  if (!replacement) return
  window.webContents.send('file:bitstream-opened', {
    name: basename(path),
    bytes: new Uint8Array(bytes),
    replacement,
  })
}

/** Which of the three canvas-loading File items runs what. Keyed by the id the menu carries, so an item and
 *  the thing it does cannot drift apart. */
const openCanvasLoad: Record<CanvasLoadingItemId, (window: BrowserWindow) => Promise<void>> = {
  'open-circuit': openCircuit,
  'import-netlist': importNetlist,
  'read-fpga-chip-file': openBitstream,
}

// Which chip-description files the user has already pointed at, per chip, so they are asked once and not on
// every open. Beside the personal parts + templates libraries, in the same ~/.chipblocks folder.
const chipDescriptionStorePath = () =>
  join(app.getPath('home'), '.chipblocks', 'fpga-chip-descriptions.json')

async function readChipDescriptionStore(): Promise<Record<string, string[]>> {
  try {
    const parsed: unknown = JSON.parse(await readFile(chipDescriptionStorePath(), 'utf8'))
    if (parsed === null || typeof parsed !== 'object') return {}
    const store: Record<string, string[]> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>))
      if (Array.isArray(value) && value.every((p) => typeof p === 'string'))
        store[key] = value as string[]
    return store
  } catch {
    return {} // never pointed at any yet, or the file is unreadable → ask
  }
}

/** Read every path as text, or null if ANY of them cannot be read — a half-read chip description is useless. */
async function readAllAsText(
  paths: readonly string[],
): Promise<{ name: string; text: string }[] | null> {
  if (paths.length === 0) return null
  const files: { name: string; text: string }[] = []
  for (const path of paths) {
    try {
      files.push({ name: basename(path), text: await readFile(path, 'utf8') })
    } catch {
      return null
    }
  }
  return files
}

function registerChipDescriptionHandler(window: BrowserWindow): void {
  // The renderer knows which chip the file is for and what to say about it; this just remembers where the
  // description files are and hands their text back. `ask: false` is the silent first try on open — it answers
  // from what was remembered and never pops a dialog, so opening a chip file twice only ever asks once.
  ipcMain.removeHandler('fpga:chip-description')
  ipcMain.handle(
    'fpga:chip-description',
    async (
      _event,
      request: { family: string; device: string; ask: boolean },
    ): Promise<{ ok: boolean; files?: { name: string; text: string }[] }> => {
      const store = await readChipDescriptionStore()
      const key = `${request.family}/${request.device}`
      const plan = planChipDescriptionRequest(request.ask, store[key] ?? [])
      if (!plan.ask) {
        const remembered = await readAllAsText(plan.use)
        return remembered === null ? { ok: false } : { ok: true, files: remembered }
      }

      const picked = await dialog.showOpenDialog(window, {
        title: `Choose the description of the ${request.device} chip`,
        filters: CHIP_DESCRIPTION_FILTERS,
        properties: ['openFile', 'multiSelections'],
        // start where they looked last time, which is usually the right folder even when the pick was wrong
        ...(plan.startIn === null ? {} : { defaultPath: plan.startIn }),
      })
      if (picked.canceled || picked.filePaths.length === 0) return { ok: false }
      const files = await readAllAsText(picked.filePaths)
      if (files === null) {
        dialog.showErrorBox(
          'Could not read the chip description',
          'One of the files you chose could not be read. Nothing has been changed.',
        )
        return { ok: false }
      }
      store[key] = [...picked.filePaths]
      const path = chipDescriptionStorePath()
      try {
        await mkdir(dirname(path), { recursive: true })
        await writeFile(path, JSON.stringify(store, null, 2), 'utf8')
      } catch {
        // Remembering is a convenience; failing to remember must not fail the open the user asked for.
      }
      return { ok: true, files }
    },
  )
}

function registerSaveHandler(window: BrowserWindow): void {
  // The renderer answers a save request with the serialized circuit text.
  // removeHandler first so re-running createWindow (e.g. a macOS reactivate after all
  // windows have closed) can't throw "Attempted to register a second handler".
  ipcMain.removeHandler('file:save-data')
  ipcMain.handle(
    'file:save-data',
    async (_event, text: string, request: CircuitSaveRequest): Promise<SaveDialogOutcome> => {
      try {
        const saving = circuitTabs.save(request, text, async (defaultPath) => {
          const picked = await dialog.showSaveDialog(window, {
            filters: CIRCUIT_FILTERS,
            defaultPath,
          })
          return picked.canceled ? undefined : picked.filePath
        })
        updateCanvasMenu()
        const result = await saving
        if (result.ok) updateCircuitTitle(window)
        return result
      } catch (error) {
        const reason = `Writing the file failed: ${String(error)}`
        dialog.showErrorBox('Could not save circuit', reason)
        return { ok: false, reason }
      } finally {
        updateCanvasMenu()
      }
    },
  )
}

/**
 * Pick a file, write the renderer's bytes, and say which of the three things happened.
 * Cancel (`cancelled: true`) writes nothing. A throw while writing is a failure with a reason,
 * and the native error box stays so the failure is visible even if the canvas card is missed.
 */
function registerChosenExport(
  window: BrowserWindow,
  channel: string,
  filters: { name: string; extensions: string[] }[],
  defaultPath: string,
  failureTitle: string,
  binary: boolean,
): void {
  ipcMain.removeHandler(channel)
  ipcMain.handle(channel, async (_event, data: string | Uint8Array): Promise<SaveDialogOutcome> => {
    if (!circuitTabs.canExport) {
      return { ok: false, reason: 'Wait for the drawing to finish before exporting.' }
    }
    const picked = await dialog.showSaveDialog(window, { filters, defaultPath })
    if (picked.canceled || !picked.filePath) return { ok: false, cancelled: true }
    try {
      if (binary) await writeFile(picked.filePath, Buffer.from(data as Uint8Array))
      else await writeFile(picked.filePath, data as string, 'utf8')
      return { ok: true, path: picked.filePath }
    } catch (error) {
      const reason = `Writing the file failed: ${String(error)}`
      dialog.showErrorBox(failureTitle, reason)
      return { ok: false, reason }
    }
  })
}

function registerExportHandlers(window: BrowserWindow): void {
  registerChosenExport(
    window,
    'file:save-netlist',
    NETLIST_FILTERS,
    'circuit.cir',
    'Could not export netlist',
    false,
  )
  registerChosenExport(
    window,
    'file:save-verilog',
    VERILOG_FILTERS,
    'design.v',
    'Could not export Verilog',
    false,
  )
  registerChosenExport(
    window,
    'file:save-fab-zip',
    [{ name: 'Manufacturing ZIP', extensions: ['zip'] }],
    'manufacturing.zip',
    'Could not export manufacturing ZIP',
    true,
  )
  registerChosenExport(
    window,
    'file:save-gds',
    GDS_FILTERS,
    'layout.gds',
    'Could not export GDSII',
    true,
  )
  registerChosenExport(
    window,
    'file:save-oasis',
    OASIS_FILTERS,
    'layout.oas',
    'Could not export OASIS',
    true,
  )
  registerChosenExport(
    window,
    'file:save-lef',
    LEF_FILTERS,
    'design.lef',
    'Could not export LEF',
    false,
  )
  registerChosenExport(
    window,
    'file:save-def',
    DEF_FILTERS,
    'design.def',
    'Could not export DEF',
    false,
  )
  registerChosenExport(
    window,
    'file:save-lib',
    LIB_FILTERS,
    'design.lib',
    'Could not export Liberty',
    false,
  )
}

/** Read + validate a .chipblocks file at `path` (shared by the open-into-a-new-tab handlers below,
 *  which RETURN content to the renderer instead of pushing it onto the one canvas like the menu does).
 *  Same decision as the menu's, from the same function — a project too big to draw is refused before a
 *  tab is opened for it, and its `kind` tells the launcher to keep the entry rather than prune it. */
async function readCircuitAt(
  path: string,
): Promise<
  | { ok: true; path: string; text: string; tabId: string }
  | Extract<CircuitOpenDecision, { ok: false }>
> {
  let file: OpenedCircuit
  try {
    file = await readProject(path)
  } catch (error) {
    return {
      ok: false,
      kind: 'unreadable',
      missing: isMissingFile(error),
      reason: `Reading the file failed: ${String(error)}`,
    }
  }
  const read = decideCircuitOpen(file.bytes.toString('utf8'))
  if (!read.ok) return read
  const tabId = circuitTabs.open(file)
  if (!tabId) return { ok: false, kind: 'unreadable', reason: circuitPathBusy }
  return { ok: true, path, text: read.text, tabId }
}

/**
 * Auto-discover saved .chipblocks projects for the "My Projects" list — the user shouldn't have to
 * remember where they saved. Walks the usual save spots (Documents / Desktop / Downloads deep, home
 * shallow), bounded hard (skip system/build dirs, a depth + total-dir cap) so it stays fast and never
 * wanders the whole disk. Returns each file's path + name + modified time.
 */
async function scanForCircuits(): Promise<{ path: string; name: string; savedAt: number }[]> {
  const found: { path: string; name: string; savedAt: number }[] = []
  const seen = new Set<string>()
  const skip = new Set([
    'node_modules',
    'AppData',
    'Library',
    'System Volume Information',
    '$RECYCLE.BIN',
    '.git',
    '.cache',
    'out',
    'dist',
  ])
  let dirs = 0
  const MAX_DIRS = 4000
  async function walk(dir: string, depth: number, maxDepth: number): Promise<void> {
    if (depth > maxDepth || dirs > MAX_DIRS || seen.has(dir)) return
    seen.add(dir)
    dirs++
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => null)
    if (entries === null) return
    for (const e of entries) {
      const full = join(dir, e.name)
      if (e.isDirectory()) {
        if (e.name.startsWith('.') || skip.has(e.name)) continue
        await walk(full, depth + 1, maxDepth)
      } else if (e.isFile() && e.name.toLowerCase().endsWith('.chipblocks')) {
        try {
          const st = await stat(full)
          found.push({ path: full, name: basename(e.name, '.chipblocks'), savedAt: st.mtimeMs })
        } catch {
          // unreadable file — skip it
        }
      }
    }
  }
  const dir = (id: Parameters<typeof app.getPath>[0]) => {
    try {
      return app.getPath(id)
    } catch {
      return ''
    }
  }
  // the likely save spots, deep; then home shallow (the `seen` set stops re-walking the deep roots)
  for (const root of [dir('documents'), dir('desktop'), dir('downloads')]) {
    if (root) await walk(root, 0, 6)
  }
  const home = dir('home')
  if (home) await walk(home, 0, 2)
  return found
}

function registerCircuitOpenHandlers(window: BrowserWindow): void {
  // Auto-find saved projects across the usual folders (the My Projects list merges these in).
  ipcMain.removeHandler('circuit:scan')
  ipcMain.handle('circuit:scan', () => scanForCircuits())
  // Open a .chipblocks file into a NEW TAB: show the dialog, validate, and RETURN the text + path so
  // the renderer can spin up a fresh tab (the menu's file:opened, by contrast, replaces the canvas).
  ipcMain.removeHandler('circuit:open-dialog')
  ipcMain.handle('circuit:open-dialog', async () => {
    const picked = await dialog.showOpenDialog(window, {
      filters: CIRCUIT_FILTERS,
      properties: ['openFile'],
    })
    const path = picked.filePaths[0]
    if (picked.canceled || path === undefined) return { ok: false }
    const read = await readCircuitAt(path)
    if (!read.ok) {
      dialog.showErrorBox('Could not open project', read.reason)
      return { ok: false }
    }
    return read
  })
  // A new tab opened by the launcher has no previous design to restore.
  ipcMain.removeHandler('circuit:forget-path')
  ipcMain.handle('circuit:forget-path', (_event, tabId: string) => {
    circuitTabs.replace(tabId, null)
    updateCircuitTitle(window)
    return { ok: true }
  })
  ipcMain.removeAllListeners('circuit:close-tab')
  ipcMain.on('circuit:close-tab', (_event, tabId: string) => {
    circuitTabs.close(tabId)
    updateCircuitTitle(window)
    updateCanvasMenu()
  })
  ipcMain.removeHandler('circuit:read')
  ipcMain.handle('circuit:read', async (_event, path: string) => {
    if (
      typeof path !== 'string' ||
      !isAbsolute(path) ||
      !path.toLowerCase().endsWith('.chipblocks')
    ) {
      return { ok: false, kind: 'unreadable', reason: 'Choose a .chipblocks project file.' }
    }
    return readCircuitAt(path)
  })
}

// ---------------------------------------------------------------------------
// Keyboard shortcuts (S19-v3-62). The bindings live in ONE file in the app's
// data folder; the renderer's Shortcuts panel reads and edits them over IPC,
// and the menu accelerators below are built from the same map — change a
// shortcut and the menu re-installs with the new key. A broken or missing
// file degrades to the defaults (mergeKeybinds), never to broken input.
// ---------------------------------------------------------------------------

const keybindsPath = () => join(app.getPath('userData'), 'keybinds.json')
let keybinds: Keybinds = { ...DEFAULT_KEYBINDS }

async function loadKeybinds(): Promise<void> {
  try {
    keybinds = mergeKeybinds(JSON.parse(await readFile(keybindsPath(), 'utf8')))
  } catch {
    keybinds = { ...DEFAULT_KEYBINDS } // no file yet (or unreadable) → defaults
  }
}

function registerKeybindHandlers(window: BrowserWindow): void {
  // removeHandler first — see registerSaveHandler (re-registration must be idempotent).
  ipcMain.removeHandler('keybinds:get')
  ipcMain.removeHandler('keybinds:set')
  ipcMain.handle('keybinds:get', () => keybinds)
  ipcMain.handle('keybinds:set', async (_event, saved: unknown) => {
    keybinds = mergeKeybinds(saved)
    try {
      await writeFile(keybindsPath(), JSON.stringify(keybinds, null, 2), 'utf8')
    } catch (error) {
      dialog.showErrorBox('Could not save shortcuts', `Writing the file failed: ${String(error)}`)
    }
    installMenu(window) // the menu shows the new accelerators immediately
    return keybinds
  })
}

// The personal parts library (user-made parts, slice 3b): the parts you author live in
// ~/.chipblocks/user-parts.json so they follow you into every project. `~` is the OS home dir (the
// four-origin `user_local` location). Main does raw text I/O; the renderer (user-library.ts) owns the
// format + validation. Read returns the text (or null when there's no library yet).
const userLibraryPath = () => join(app.getPath('home'), '.chipblocks', 'user-parts.json')

function registerUserLibraryHandlers(): void {
  ipcMain.removeHandler('user-library:read')
  ipcMain.removeHandler('user-library:write')
  ipcMain.handle('user-library:read', async (): Promise<string | null> => {
    try {
      return await readFile(userLibraryPath(), 'utf8')
    } catch (error) {
      // Missing file → start empty. Any other failure must reject: treating it as empty makes the
      // next authoring save overwrite a library this process could not read.
      if (isMissingFile(error)) return null
      throw error
    }
  })
  ipcMain.handle(
    'user-library:write',
    async (_event, text: string): Promise<{ ok: boolean; path?: string }> => {
      const path = userLibraryPath()
      try {
        await mkdir(dirname(path), { recursive: true })
        await writeFileAtomic(path, text)
        return { ok: true, path }
      } catch (error) {
        dialog.showErrorBox('Could not save your parts library', `Writing failed: ${String(error)}`)
        return { ok: false }
      }
    },
  )
}

// The personal TEMPLATES library — the same file-I/O shape as the parts library, at
// ~/.chipblocks/user-templates.json. The renderer (user-templates.ts) owns the format.
const userTemplatesPath = () => join(app.getPath('home'), '.chipblocks', 'user-templates.json')

function registerUserTemplatesHandlers(): void {
  ipcMain.removeHandler('user-templates:read')
  ipcMain.removeHandler('user-templates:write')
  ipcMain.handle('user-templates:read', async (): Promise<string | null> => {
    try {
      return await readFile(userTemplatesPath(), 'utf8')
    } catch (error) {
      if (isMissingFile(error)) return null
      throw error
    }
  })
  ipcMain.handle(
    'user-templates:write',
    async (_event, text: string): Promise<SaveDialogOutcome> => {
      const path = userTemplatesPath()
      try {
        await mkdir(dirname(path), { recursive: true })
        await writeFile(path, text, 'utf8')
        return { ok: true, path }
      } catch (error) {
        dialog.showErrorBox(
          'Could not save your templates library',
          `Writing failed: ${String(error)}`,
        )
        return { ok: false, reason: `Writing failed: ${String(error)}` }
      }
    },
  )
}

// Plugin & Content Manager: community packs under ~/.chipblocks/libraries/<id>/pack.json
// plus index.json. Main does raw I/O + the local-file picker; the renderer owns format,
// license gate, enable/disable, and refuses remote installs.
const contentLibrariesDir = () => join(app.getPath('home'), '.chipblocks', 'libraries')
const contentIndexPath = () => join(contentLibrariesDir(), 'index.json')
const contentPackPath = (id: string) => join(contentLibrariesDir(), id, 'pack.json')
const trustedPublishersPath = () =>
  join(app.getPath('home'), '.chipblocks', 'trusted-publishers.json')
const contentRegistrySettingsPath = () =>
  join(app.getPath('home'), '.chipblocks', 'content-registry.json')
const chipblocksHome = () => join(app.getPath('home'), '.chipblocks')

// safeStorage keeps its key in the OS key store for this app profile (DPAPI on Windows, the
// Keychain on macOS, the Secret Service on Linux). Linux's 'basic_text' fallback is a fixed key,
// which protects nothing, so it counts as unavailable.
const sealCrypto: SealCrypto = {
  available: () => {
    if (!safeStorage.isEncryptionAvailable()) return false
    if (process.platform === 'linux') {
      const backend = safeStorage.getSelectedStorageBackend?.()
      if (backend === 'basic_text' || backend === 'unknown') return false
    }
    return true
  },
  encrypt: (plain) => safeStorage.encryptString(plain),
  decrypt: (blob) => safeStorage.decryptString(Buffer.from(blob)),
}

// One writer at a time across ChipBlocks processes (see home-lock.ts).
const contentLock = new ContentLock(() => join(chipblocksHome(), 'content.lock'), {
  timeoutMs: 5000,
  staleMs: 30_000,
  leaseMs: 60_000,
  heartbeatMs: 5000,
})
let contentWindow: BrowserWindow | null = null
const contentChanged = createChangeNotifier(() => {
  if (contentWindow !== null && !contentWindow.isDestroyed()) {
    contentWindow.webContents.send('content:changed')
  }
})
let contentWatcher: { close: () => void } | null = null
function ensureContentWatcher(): void {
  if (contentWatcher !== null) return
  contentWatcher = watchContentHome(chipblocksHome(), () => contentChanged.notify())
}
const contentStore: ContentStore = createContentStore({
  root: chipblocksHome,
  crypto: sealCrypto,
  lock: contentLock,
  onChanged: () => {
    ensureContentWatcher()
    contentChanged.notify()
  },
})

// Every pack path is built from an id that is also a safe folder name (no ../, no absolute
// path, no Windows device name), checked here as well as in the renderer.
const isPackId = (id: unknown): id is string => packIdProblem(id) === null

function registerContentManagerHandlers(window: BrowserWindow): void {
  ipcMain.removeHandler('content:index-read')
  ipcMain.removeHandler('content:index-write')
  ipcMain.removeHandler('content:pack-read')
  ipcMain.removeHandler('content:pack-write')
  ipcMain.removeHandler('content:pack-remove')
  ipcMain.removeHandler('content:pick-local')
  ipcMain.removeHandler('trusted-publishers:read')
  ipcMain.removeHandler('trusted-publishers:write')
  ipcMain.removeHandler('trusted-publishers:write-rotation')
  ipcMain.removeHandler('content-registry:settings-read')
  ipcMain.removeHandler('content-registry:settings-write')
  ipcMain.removeHandler('content-registry:download')
  ipcMain.removeHandler('content:lock-acquire')
  ipcMain.removeHandler('content:lock-release')
  ipcMain.removeHandler('trust-seal:read')

  contentWindow = window
  ensureContentWatcher()
  window.on('closed', () => {
    if (contentWindow === window) contentWindow = null
    void contentLock.releaseAll()
  })

  // A whole install / enable / uninstall / pin change holds the lock from its re-read of the
  // index to its last write, so a second ChipBlocks window cannot interleave its own change.
  ipcMain.handle('content:lock-acquire', () => contentLock.acquire())
  ipcMain.handle('content:lock-release', (_event, token: unknown) =>
    typeof token === 'string' ? contentLock.release(token) : false,
  )
  ipcMain.handle('trust-seal:read', () => contentStore.readTrustSeal())

  ipcMain.handle('content:index-read', async (): Promise<string | null> => {
    try {
      return await readFile(contentIndexPath(), 'utf8')
    } catch (error) {
      // A missing index is a first install. A locked or unreadable index must not look missing,
      // or the next install would write a new index over it.
      if (isMissingFile(error)) return null
      throw error
    }
  })

  ipcMain.handle(
    'content:index-write',
    async (_event, text: string): Promise<{ ok: boolean; path?: string }> => {
      if (typeof text !== 'string') return { ok: false }
      const written = await contentStore.writeIndex(text)
      if (written.ok) return { ok: true, path: written.path }
      dialog.showErrorBox('Could not save content-manager index', written.reason)
      return { ok: false }
    },
  )

  ipcMain.handle('content:pack-read', async (_event, id: string): Promise<string | null> => {
    if (!isPackId(id)) return null
    try {
      return await readFile(contentPackPath(id), 'utf8')
    } catch {
      return null
    }
  })

  ipcMain.handle(
    'content:pack-write',
    async (
      _event,
      id: string,
      text: string,
    ): Promise<{ ok: boolean; path?: string; reason?: string }> => {
      if (!isPackId(id)) {
        return { ok: false, reason: 'Invalid pack id.' }
      }
      if (typeof text !== 'string') return { ok: false, reason: 'Pack text must be a string.' }
      const written = await contentStore.writePack(id, text)
      return written.ok ? { ok: true, path: written.path } : { ok: false, reason: written.reason }
    },
  )

  ipcMain.handle(
    'content:pack-remove',
    async (_event, id: string): Promise<{ ok: boolean; reason?: string }> => {
      if (!isPackId(id)) {
        return { ok: false, reason: 'Invalid pack id.' }
      }
      // Only delete under ~/.chipblocks/libraries/<id> - never a path the renderer invents.
      const removed = await contentStore.removePack(id)
      return removed.ok ? { ok: true } : { ok: false, reason: removed.reason }
    },
  )

  ipcMain.handle(
    'content:pick-local',
    async (): Promise<{ ok: boolean; text?: string; reason?: string }> => {
      const picked = await dialog.showOpenDialog(window, {
        title: 'Install ChipBlocks content pack',
        filters: [
          { name: 'ChipBlocks content pack', extensions: ['json'] },
          { name: 'All files', extensions: ['*'] },
        ],
        properties: ['openFile'],
      })
      if (picked.canceled || picked.filePaths[0] === undefined) {
        return { ok: false, reason: 'Install cancelled.' }
      }
      try {
        const text = await readFile(picked.filePaths[0], 'utf8')
        return { ok: true, text }
      } catch (error) {
        return { ok: false, reason: `Could not read pack file: ${String(error)}` }
      }
    },
  )

  // ~/.chipblocks/trusted-publishers.json — same read/write shape as user-templates.json.
  // Missing file is an empty pin list. Any other read failure rejects so the renderer
  // will not write a new list over a file this process could not read.
  ipcMain.handle('trusted-publishers:read', async (): Promise<string | null> => {
    try {
      return await readFile(trustedPublishersPath(), 'utf8')
    } catch (error) {
      if (isMissingFile(error)) return null
      throw error
    }
  })
  ipcMain.handle(
    'trusted-publishers:write',
    async (_event, text: string): Promise<{ ok: boolean; path?: string }> => {
      if (typeof text !== 'string') return { ok: false }
      const written = await contentStore.writePins(text)
      if (written.ok) return { ok: true, path: written.path }
      dialog.showErrorBox('Could not save trusted publishers', written.reason)
      return { ok: false }
    },
  )

  // A confirmed publisher key rotation: the new pin list and the rotation state (retired keys,
  // accepted sequences) are sealed in one write. The renderer asks only after you confirm.
  ipcMain.handle(
    'trusted-publishers:write-rotation',
    async (_event, text: unknown, rotation: unknown): Promise<{ ok: boolean; path?: string }> => {
      if (typeof text !== 'string' || !isRotationState(rotation)) return { ok: false }
      const written = await contentStore.writePins(text, rotation)
      if (written.ok) return { ok: true, path: written.path }
      dialog.showErrorBox('Could not save trusted publishers', written.reason)
      return { ok: false }
    },
  )

  ipcMain.handle('content-registry:settings-read', async (): Promise<string | null> => {
    try {
      return await readFile(contentRegistrySettingsPath(), 'utf8')
    } catch (error) {
      if (isMissingFile(error)) return null
      throw error
    }
  })
  ipcMain.handle(
    'content-registry:settings-write',
    async (_event, text: string): Promise<{ ok: boolean; path?: string }> => {
      if (typeof text !== 'string') return { ok: false }
      const path = contentRegistrySettingsPath()
      try {
        await mkdir(dirname(path), { recursive: true })
        await writeFileAtomic(path, text)
        return { ok: true, path }
      } catch (error) {
        dialog.showErrorBox(
          'Could not save the content registry URL',
          `Writing failed: ${String(error)}`,
        )
        return { ok: false }
      }
    },
  )

  ipcMain.handle(
    'content-registry:download',
    async (
      _event,
      url: unknown,
      maxBytes: unknown,
      timeoutMs: unknown,
    ): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; reason: string }> => {
      if (typeof url !== 'string') {
        return { ok: false, reason: 'Registry download URL must be text. Nothing was downloaded.' }
      }
      if (typeof maxBytes !== 'number' || !Number.isInteger(maxBytes) || maxBytes < 1) {
        return {
          ok: false,
          reason: 'Registry download size limit is missing. Nothing was downloaded.',
        }
      }
      const limit = Math.min(maxBytes, REGISTRY_MAX_PACK_BYTES)
      const timeout =
        typeof timeoutMs === 'number' && Number.isInteger(timeoutMs) && timeoutMs > 0
          ? Math.min(timeoutMs, REGISTRY_DOWNLOAD_TIMEOUT_MS)
          : REGISTRY_DOWNLOAD_TIMEOUT_MS
      return downloadBounded(url, { maxBytes: limit, timeoutMs: timeout })
    },
  )
}

// Custom application menu — replaces Electron's default. Top level: File, Edit,
// View (with the old Window items folded in), Settings, Shortcuts. Every label
// says what the item actually does. Settings drives the renderer over IPC: a
// Light-mode toggle, grid-color presets, and a Custom… item that opens the
// in-canvas color picker. File/Shortcuts accelerators come from the editable
// keybinds map.
let menuThemes: { id: string; label: string }[] = [{ id: 'midnight', label: 'Midnight' }]
let menuThemeActive = 'midnight'
let hoverHelpMode: 'full' | 'brief' | 'off' = 'full'

function installMenu(window: BrowserWindow): void {
  const requestSave = (saveAs: boolean, closeAfterSave = false) => {
    const request = circuitTabs.requestSave(saveAs)
    if (request) window.webContents.send('file:save-request', { ...request, closeAfterSave })
  }
  const sendGrid = (color: string) => window.webContents.send('settings:grid-color', color)
  const chooseHoverHelp = (mode: 'full' | 'brief' | 'off') => {
    hoverHelpMode = mode
    window.webContents.send('settings:hover-help', mode)
    apply(menuThemes, menuThemeActive)
  }
  const buildTemplate = (
    themes: { id: string; label: string }[],
    active: string,
  ): MenuItemConstructorOptions[] => [
    {
      label: 'File',
      submenu: [
        ...canvasLoadingItems(circuitTabs.canReplace).map((item) => ({
          ...item,
          ...(item.id === 'open-circuit' ? { accelerator: keybinds.openCircuit } : {}),
          click: () => void openCanvasLoad[item.id](window),
        })),
        { type: 'separator' },
        {
          id: 'save-circuit',
          label: 'Save Circuit',
          accelerator: keybinds.saveCircuit,
          click: () => requestSave(false),
        },
        {
          id: 'save-circuit-as',
          label: 'Save Circuit As…',
          accelerator: keybinds.saveCircuitAs,
          click: () => requestSave(true),
        },
        {
          id: 'save-template',
          label: 'Save as Template…',
          click: () => window.webContents.send('file:save-template-request'),
        },
        {
          label: 'Export Netlist…',
          click: () => window.webContents.send('file:export-netlist-request'),
        },
        {
          label: 'Export Verilog…',
          click: () => window.webContents.send('file:export-verilog-request'),
        },
        {
          label: 'Export GDS…',
          click: () => window.webContents.send('file:export-gds-request'),
        },
        {
          label: 'Export OASIS…',
          click: () => window.webContents.send('file:export-oasis-request'),
        },
        {
          label: 'Export LEF…',
          click: () => window.webContents.send('file:export-lef-request'),
        },
        {
          label: 'Export DEF…',
          click: () => window.webContents.send('file:export-def-request'),
        },
        {
          label: 'Export Liberty…',
          click: () => window.webContents.send('file:export-lib-request'),
        },
        {
          // Report only. The renderer reuses fpga:chip-description and does not ask main to save a .bin.
          label: 'Compile to iCE40…',
          click: () => window.webContents.send('file:compile-ice40-request'),
        },
        { type: 'separator' },
        { role: 'quit', label: 'Exit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        // Canvas undo/redo (S19-v3-73) — same registerAccelerator:false
        // pattern as the clipboard items below: the shortcut is DISPLAYED but
        // not claimed, so Ctrl+Z/Ctrl+Y reach the page (text fields keep
        // Chromium's native text undo via the renderer's input guard).
        {
          label: 'Undo',
          accelerator: keybinds.undo,
          registerAccelerator: false,
          click: () => window.webContents.send('edit:undo'),
        },
        {
          label: 'Redo',
          accelerator: keybinds.redo,
          registerAccelerator: false,
          click: () => window.webContents.send('edit:redo'),
        },
        { type: 'separator' },
        // Canvas clipboard (S19-v3-69). registerAccelerator:false is the key:
        // the accelerator is DISPLAYED but not claimed, so Ctrl+C/X/V reach the
        // page — the renderer's keybind handler does canvas copy/cut/paste, and
        // text fields keep Chromium's native clipboard behavior (its input
        // guard steps aside). A registered accelerator (or the old role items)
        // would swallow the keys before the canvas ever saw them.
        {
          label: 'Cut Parts',
          accelerator: keybinds.cut,
          registerAccelerator: false,
          click: () => window.webContents.send('edit:cut'),
        },
        {
          label: 'Copy Parts',
          accelerator: keybinds.copy,
          registerAccelerator: false,
          click: () => window.webContents.send('edit:copy'),
        },
        {
          label: 'Paste Parts',
          accelerator: keybinds.paste,
          registerAccelerator: false,
          click: () => window.webContents.send('edit:paste'),
        },
        { type: 'separator' },
        {
          label: 'Select All',
          accelerator: keybinds.selectAll,
          registerAccelerator: false,
          click: () => window.webContents.send('edit:select-all'),
        },
      ],
    },
    {
      // Window's items (Minimize, Close) folded in here, as requested.
      label: 'View',
      submenu: [
        { role: 'reload', label: 'Reload' },
        { role: 'toggleDevTools', label: 'Developer Tools' },
        { type: 'separator' },
        { role: 'zoomIn', label: 'Zoom In' },
        { role: 'zoomOut', label: 'Zoom Out' },
        { role: 'resetZoom', label: 'Actual Size' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: 'Full Screen' },
        { type: 'separator' },
        { role: 'minimize', label: 'Minimize' },
        { role: 'close', label: 'Close Window' },
      ],
    },
    {
      label: 'Settings',
      submenu: [
        {
          label: 'Theme',
          submenu: themes.map((entry) => ({
            label: entry.label,
            type: 'radio' as const,
            checked: entry.id === active,
            click: () => window.webContents.send('settings:theme', entry.id),
          })),
        },
        {
          label: 'Symbol Style',
          submenu: [
            {
              label: 'US / IEEE-315 (default)',
              click: () => window.webContents.send('settings:symbol-style', 'ieee'),
            },
            {
              label: 'IEC (KiCad style)',
              click: () => window.webContents.send('settings:symbol-style', 'iec'),
            },
          ],
        },
        {
          label: 'Hover help',
          submenu: [
            {
              label: 'Full',
              type: 'radio' as const,
              checked: hoverHelpMode === 'full',
              click: () => chooseHoverHelp('full'),
            },
            {
              label: 'Brief — name and shortcut',
              type: 'radio' as const,
              checked: hoverHelpMode === 'brief',
              click: () => chooseHoverHelp('brief'),
            },
            {
              label: 'Off',
              type: 'radio' as const,
              checked: hoverHelpMode === 'off',
              click: () => chooseHoverHelp('off'),
            },
          ],
        },
        { type: 'separator' },
        {
          label: 'Grid color',
          submenu: [
            { label: 'Slate (default)', click: () => sendGrid('#31363f') },
            { label: 'Gray', click: () => sendGrid('#5a5f6a') },
            { label: 'Blue', click: () => sendGrid('#3b6ea5') },
            { label: 'Green', click: () => sendGrid('#3c7a4a') },
            { label: 'Amber', click: () => sendGrid('#9a7b3f') },
            { label: 'Rose', click: () => sendGrid('#a04a5a') },
            { type: 'separator' },
            {
              label: 'Custom…',
              click: () => window.webContents.send('settings:grid-color-custom'),
            },
          ],
        },
      ],
    },
    {
      label: 'Tools',
      submenu: [
        {
          label: 'Plugin & Content Manager.',
          click: () => window.webContents.send('content-manager:open'),
        },
      ],
    },
    {
      label: 'Shortcuts',
      submenu: [
        {
          label: 'View / Change Shortcuts…',
          accelerator: keybinds.shortcutsPanel,
          click: () => window.webContents.send('shortcuts:open'),
        },
      ],
    },
  ]
  const apply = (themes: { id: string; label: string }[], active: string): void => {
    menuThemes = themes
    menuThemeActive = active
    Menu.setApplicationMenu(Menu.buildFromTemplate(buildTemplate(themes, active)))
    updateCanvasMenu()
  }
  // Build now with whatever the renderer last registered (a placeholder until then). The renderer
  // registers the real theme list and the saved hover-help choice on start-up.
  apply(menuThemes, menuThemeActive)
  ipcMain.removeAllListeners('settings:register-themes')
  ipcMain.on(
    'settings:register-themes',
    (_event, payload: { themes: { id: string; label: string }[]; active: string }) =>
      apply(payload.themes, payload.active),
  )
  ipcMain.removeAllListeners('settings:register-hover-help')
  ipcMain.on('settings:register-hover-help', (_event, mode: unknown) => {
    if (mode === 'full' || mode === 'brief' || mode === 'off') {
      hoverHelpMode = mode
      apply(menuThemes, menuThemeActive)
    }
  })
  ipcMain.removeAllListeners('file:request-save')
  ipcMain.on('file:request-save', (event, tabId: string, closeAfterSave: boolean) => {
    if (event.sender === window.webContents && circuitTabs.active?.id === tabId)
      requestSave(false, closeAfterSave === true)
  })
  ipcMain.removeAllListeners('window:select-circuit-tab')
  ipcMain.on(
    'window:select-circuit-tab',
    (_event, tabId: unknown, edited: boolean, system: boolean) => {
      activeSystem = system === true
      activeEdited = edited === true
      circuitTabs.select(typeof tabId === 'string' && tabId ? tabId : null)
      updateCircuitTitle(window)
      updateCanvasMenu()
    },
  )
  ipcMain.removeAllListeners('circuit:drawing')
  ipcMain.on('circuit:drawing', (event, tabId: string, drawing: boolean) => {
    if (event.sender !== window.webContents || typeof tabId !== 'string') return
    circuitTabs.setDrawing(tabId, drawing === true)
    updateCanvasMenu()
  })
  // A synchronous, in-memory handoff leaves no gap for an edit, tab switch or Save
  // between accepting the destination in main and installing the design in the renderer.
  ipcMain.removeAllListeners('circuit:accept-replacement')
  ipcMain.on('circuit:accept-replacement', (event, request: CircuitReplacement) => {
    const accepted =
      event.sender === window.webContents && !!request && circuitTabs.acceptReplacement(request)
    event.returnValue = accepted
    if (accepted) {
      updateCircuitTitle(window)
      updateCanvasMenu()
    }
  })
  ipcMain.removeAllListeners('circuit:finish-open')
  ipcMain.on('circuit:finish-open', (event, request: CircuitReplacement, stopped: boolean) => {
    if (event.sender !== window.webContents || !request || typeof stopped !== 'boolean') return
    circuitTabs.finishOpen(request, stopped)
    updateCircuitTitle(window)
    updateCanvasMenu()
  })
}

// ---------------------------------------------------------------------------
// Security hardening (defense-in-depth). contextIsolation + nodeIntegration are
// already safe (Electron 42 defaults + the contextBridge preload); these close
// the rest of the project's intended baseline (TOOLING-RESEARCH-2026-05.md):
// lock down navigation + window.open, and apply a Content-Security-Policy.
//
// The CSP is delivered two ways because Electron CANNOT set a response header on
// a file:// document — and the packaged app loads its renderer with loadFile().
// So the shipped build carries its (strict) policy as a <meta> tag injected at
// build time (electron.vite.config.ts). Here we cover the OTHER load path, the
// dev server, whose http origin DOES accept a header — loosened only enough for
// Vite's inline HMR preamble + websocket, while keeping the same inline-style
// allowance the shipped policy relies on.
const DEV_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval'", // Vite's dev preamble is inline + HMR uses eval
  "style-src 'self' 'unsafe-inline'", // the renderer is inline-styled throughout
  "img-src 'self' data:",
  "connect-src 'self' ws: wss:", // Vite HMR websocket
].join('; ')

function installDevContentSecurityPolicy(): void {
  // Dev only: the packaged file:// app gets its CSP from the build-injected
  // <meta> tag instead (a header can't reach a file:// document).
  if (process.env.ELECTRON_RENDERER_URL === undefined) return
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [DEV_CONTENT_SECURITY_POLICY],
      },
    })
  })
}

function hardenNavigation(window: BrowserWindow, devUrl: string | undefined): void {
  // Nothing in the app opens a second window or an external URL — the menu
  // drives everything over IPC. Deny window.open outright, and block any
  // navigation away from our own renderer so a stray or injected link can't
  // move the window to a remote origin that could then reach the `chipblocks`
  // IPC bridge. isInternalNavigation compares ORIGINS (not string prefixes, which
  // a userinfo @ trick or a UNC file path would slip past — see navigation.ts).
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  // Guard BOTH events with the same origin check: will-navigate fires for a link or
  // location change, but a SERVER-side redirect (a 302) fires will-redirect INSTEAD —
  // so a navigation to an allowed origin that then redirects out would slip past a
  // will-navigate-only guard. preventDefault on will-redirect cancels the navigation.
  window.webContents.on('will-navigate', (event, navigationUrl) => {
    if (!isInternalNavigation(navigationUrl, devUrl)) event.preventDefault()
  })
  window.webContents.on('will-redirect', (event, navigationUrl) => {
    if (!isInternalNavigation(navigationUrl, devUrl)) event.preventDefault()
  })
}

function createWindow(): void {
  circuitTabs = new CircuitTabs()
  activeEdited = false
  const window = new BrowserWindow({
    width: 1280,
    height: 860,
    title: 'ChipBlocks',
    // The ChipBlocks mark — the window frame + (with setAppUserModelId below) the Windows taskbar button.
    // resources/ lives beside package.json, which is app.getAppPath() in dev; a packaged build would ship it
    // via extraResources (no packager configured yet).
    icon: join(app.getAppPath(), 'resources', 'icon.ico'),
    backgroundColor: '#1e1e1e',
    webPreferences: {
      preload: join(moduleDir, '../preload/preload.cjs'),
      // Sandboxed renderer (OS-level process isolation). The preload is built as
      // CommonJS (preload.cjs — see electron.vite.config.ts) because a sandboxed
      // renderer loads its preload through a CommonJS-only shim; an ESM (.mjs)
      // preload silently fails to run, leaving window.chipblocks undefined. Keep
      // these in lockstep: preload output 'cjs' ⇄ this .cjs path ⇄ sandbox: true.
      sandbox: true,
      // Set explicitly, not left to Electron's secure defaults, so a future default
      // change or a stray edit can't silently weaken the renderer's isolation.
      contextIsolation: true,
      nodeIntegration: false,
      // Dev-only, with the CDP endpoint: keep rendering + ResizeObserver alive while the window is
      // minimized/occluded, so CDP verification can drive it. A hidden throttled window never delivers
      // ResizeObserver ticks → React Flow never measures new nodes → they stay visibility:hidden and
      // unclickable. Production keeps Electron's default throttling (the env var is never set there).
      backgroundThrottling: !process.env.CHIP_DEBUG_PORT,
    },
  })

  // electron-vite sets ELECTRON_RENDERER_URL in dev (the Vite dev server);
  // in a build, load the bundled renderer index.html.
  const devUrl = process.env.ELECTRON_RENDERER_URL
  if (devUrl !== undefined) {
    window.loadURL(devUrl)
  } else {
    window.loadFile(join(moduleDir, '../renderer/index.html'))
  }

  window.webContents.on('will-prevent-unload', (event) => {
    if (circuitTabs.saving) {
      dialog.showMessageBoxSync(window, {
        type: 'info',
        title: 'Saving project',
        message: 'Wait for the project to finish saving before closing this window.',
        buttons: ['Keep editing'],
      })
      return
    }
    const choice = dialog.showMessageBoxSync(window, {
      type: 'warning',
      title: 'Unsaved changes',
      message: 'Discard unsaved changes in all open projects?',
      detail: 'Choose Keep editing to return and save your work.',
      buttons: ['Discard changes', 'Keep editing'],
      defaultId: 1,
      cancelId: 1,
    })
    // For will-prevent-unload, preventing the event permits the window to close.
    if (choice === 0) event.preventDefault()
  })
  hardenNavigation(window, devUrl)
  installMenu(window)
  registerSaveHandler(window)
  registerExportHandlers(window)
  registerCircuitOpenHandlers(window)
  registerChipDescriptionHandler(window)
  registerKeybindHandlers(window)
  registerUserLibraryHandlers()
  registerUserTemplatesHandlers()
  registerContentManagerHandlers(window)
}

app.whenReady().then(async () => {
  // Give Windows an explicit app id so the taskbar button + Task Manager identify this as ChipBlocks
  // (its own icon + name) rather than grouping it under the generic Electron process. No-op off Windows.
  app.setAppUserModelId('com.chipblocks.app')
  await loadKeybinds()
  installDevContentSecurityPolicy()
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('will-quit', () => {
  contentWatcher?.close()
  contentChanged.cancel()
  void contentLock.releaseAll()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
