// Preload script. Bridges the native Settings menu (electron/main.ts) to the
// renderer: the menu sends appearance events over IPC, the renderer subscribes.
// removeAllListeners-before-on keeps exactly one handler per channel, so a React
// re-subscribe (or StrictMode double-mount) can't stack duplicate listeners.
import { contextBridge, ipcRenderer } from 'electron'
import type { RotationState } from '../src/renderer/rotation-state.ts'
import type { SaveDialogOutcome } from '../src/renderer/save-outcome.ts'
import type { TrustSealView } from '../src/renderer/trust-seal-view.ts'
import type { CircuitReplacement, CircuitSaveRequest } from './circuit-tabs.ts'
import { subscribeOnly } from './ipc-subscribe.ts'

const subscribe = <T>(channel: string, callback: (value: T) => void): (() => void) =>
  subscribeOnly<T>(ipcRenderer, channel, callback)

contextBridge.exposeInMainWorld('chipblocks', {
  onTheme: (callback: (theme: string) => void) => subscribe('settings:theme', callback),
  // Symbol-style switcher: the native Settings ▸ Symbol Style menu sends 'ieee' / 'iec'.
  onSymbolStyle: (callback: (style: string) => void) =>
    subscribe('settings:symbol-style', callback),
  // Theme switcher: the renderer registers the theme list (from theme.ts) so the native
  // Settings ▸ Theme menu builds itself, and the menu sends back the chosen theme id.
  registerThemes: (themes: { id: string; label: string }[], active: string) =>
    ipcRenderer.send('settings:register-themes', { themes, active }),
  onHoverHelp: (callback: (mode: string) => void) => subscribe('settings:hover-help', callback),
  registerHoverHelp: (mode: string) => ipcRenderer.send('settings:register-hover-help', mode),
  onGridColor: (callback: (color: string) => void) => subscribe('settings:grid-color', callback),
  onGridColorCustom: (callback: () => void) => subscribe('settings:grid-color-custom', callback),
  // Save / Load (S19-v3-52): the File menu asks for the circuit, the renderer
  // answers with the serialized text; an opened file's (main-validated) text
  // arrives ready to load.
  onSaveRequest: (callback: (request: CircuitSaveRequest) => void) =>
    subscribe('file:save-request', callback),
  saveCircuitData: (text: string, request: CircuitSaveRequest): Promise<SaveDialogOutcome> =>
    ipcRenderer.invoke('file:save-data', text, request),
  onCircuitOpened: (
    callback: (opened: { text: string; path: string; replacement: CircuitReplacement }) => void,
  ) => subscribe('file:opened', callback),
  // Only the final, in-memory ticket check is synchronous. Dialogs, decoding and file I/O
  // have finished before the renderer asks to commit the replacement.
  acceptCircuitReplacement: (replacement: CircuitReplacement): boolean =>
    ipcRenderer.sendSync('circuit:accept-replacement', replacement),
  finishCircuitOpen: (replacement: CircuitReplacement, stopped: boolean) =>
    ipcRenderer.send('circuit:finish-open', replacement, stopped),
  setCircuitDrawing: (tabId: string, drawing: boolean) =>
    ipcRenderer.send('circuit:drawing', tabId, drawing),
  // A refused or stopped load in a fresh launcher tab restores an empty canvas.
  forgetCircuitPath: (tabId: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('circuit:forget-path', tabId),
  // Open a .chipblocks project into a NEW TAB (tabbed shell): a request/response round-trip that
  // returns the file's text + path, so the launcher can spin up a tab instead of replacing a canvas.
  openCircuitDialog: (): Promise<{ ok: boolean; path?: string; text?: string; tabId?: string }> =>
    ipcRenderer.invoke('circuit:open-dialog'),
  // Reopen a recent project by its known path (the My Projects list); ok:false + reason if it moved or
  // is too big to draw. `kind` tells those apart — a file that moved is pruned from the list, a file
  // that was refused is still the user's project and stays on it.
  readCircuitFile: (
    path: string,
  ): Promise<{
    ok: boolean
    path?: string
    text?: string
    tabId?: string
    missing?: boolean
    kind?: 'unreadable' | 'too-big'
    reason?: string
  }> => ipcRenderer.invoke('circuit:read', path),
  // Auto-discover saved .chipblocks projects in the usual folders (so My Projects finds them itself).
  scanProjects: (): Promise<{ path: string; name: string; savedAt: number }[]> =>
    ipcRenderer.invoke('circuit:scan'),
  // Import Netlist (rung 1b): the chosen files' raw text arrives; the renderer parses them. A Verilog design
  // may span several files, so this is always a list — SPICE and KiCad read the first one.
  onNetlistOpened: (
    callback: (opened: {
      files: { name: string; text: string }[]
      replacement: CircuitReplacement
    }) => void,
  ) => subscribe('file:netlist-opened', callback),
  // Read an FPGA Chip File: a programmed chip's BYTES arrive (binary — utf8 would corrupt it) and the
  // renderer decodes them back into a circuit. Decoding also needs the open-source description of the chip
  // itself, which is megabytes and is not shipped, so the renderer asks for it by chip; main remembers where
  // it is. `ask: false` answers only from what was remembered and never pops a dialog.
  onBitstreamOpened: (
    callback: (file: { name: string; bytes: Uint8Array; replacement: CircuitReplacement }) => void,
  ) => subscribe('file:bitstream-opened', callback),
  // Whether a project's circuit canvas is on screen at all. The three File items that REPLACE that canvas
  // (Open Circuit, Import Netlist, Read an FPGA Chip File) do nothing without one, so the menu greys them out
  // rather than reading a file and dropping it.
  selectCircuitTab: (tabId: string | null, edited: boolean, system: boolean) =>
    ipcRenderer.send('window:select-circuit-tab', tabId, edited, system),
  requestCircuitSave: (tabId: string, closeAfterSave: boolean) =>
    ipcRenderer.send('file:request-save', tabId, closeAfterSave),
  closeCircuitTab: (tabId: string) => ipcRenderer.send('circuit:close-tab', tabId),
  requestChipDescription: (
    family: string,
    device: string,
    ask: boolean,
  ): Promise<{ ok: boolean; files?: { name: string; text: string }[] }> =>
    ipcRenderer.invoke('fpga:chip-description', { family, device, ask }),
  // Export Netlist (rung 2): the File menu asks; the renderer answers with the SPICE text.
  onExportNetlistRequest: (callback: () => void) =>
    subscribe('file:export-netlist-request', callback),
  saveNetlistData: (text: string): Promise<SaveDialogOutcome> =>
    ipcRenderer.invoke('file:save-netlist', text),
  // Export Verilog: the File menu asks; the renderer answers with the structural Verilog text.
  onExportVerilogRequest: (callback: () => void) =>
    subscribe('file:export-verilog-request', callback),
  saveVerilogData: (text: string): Promise<SaveDialogOutcome> =>
    ipcRenderer.invoke('file:save-verilog', text),
  // Manufacturing ZIP (board road): the renderer builds the engine-owned archive bytes;
  // the main process picks a destination and writes them verbatim.
  saveFabZip: (data: Uint8Array): Promise<SaveDialogOutcome> =>
    ipcRenderer.invoke('file:save-fab-zip', data),
  // Export GDS (chip-physical chapter): the File menu asks; the renderer builds the placed
  // floorplan's GDSII bytes (gds.ts) and hands them over; main picks a file and writes them verbatim.
  onExportGdsRequest: (callback: () => void) => subscribe('file:export-gds-request', callback),
  // Compile to iCE40: the File menu asks; the renderer compiles and shows a report. No save dialog.
  onCompileIce40Request: (callback: () => void) =>
    subscribe('file:compile-ice40-request', callback),
  saveGdsData: (data: Uint8Array): Promise<SaveDialogOutcome> =>
    ipcRenderer.invoke('file:save-gds', data),
  // Export OASIS (compact binary layout): the renderer builds the bytes; main writes them verbatim.
  onExportOasisRequest: (callback: () => void) => subscribe('file:export-oasis-request', callback),
  saveOasisData: (data: Uint8Array): Promise<SaveDialogOutcome> =>
    ipcRenderer.invoke('file:save-oasis', data),
  // Export LEF/DEF (OpenROAD interop): the File menu asks; the renderer builds the text and hands it over.
  onExportLefRequest: (callback: () => void) => subscribe('file:export-lef-request', callback),
  saveLefData: (text: string): Promise<SaveDialogOutcome> =>
    ipcRenderer.invoke('file:save-lef', text),
  onExportDefRequest: (callback: () => void) => subscribe('file:export-def-request', callback),
  saveDefData: (text: string): Promise<SaveDialogOutcome> =>
    ipcRenderer.invoke('file:save-def', text),
  // Export Liberty (the .lib timing library that completes the OpenROAD signoff round-trip).
  onExportLibRequest: (callback: () => void) => subscribe('file:export-lib-request', callback),
  saveLibData: (text: string): Promise<SaveDialogOutcome> =>
    ipcRenderer.invoke('file:save-lib', text),
  // Personal parts library (user-made parts, slice 3b): the parts you author persist to
  // ~/.chipblocks/user-parts.json so they follow you across projects. Main does the raw file I/O;
  // the renderer owns the format. Read returns the file text (or null when there's no library yet).
  readUserLibrary: (): Promise<string | null> => ipcRenderer.invoke('user-library:read'),
  writeUserLibrary: (text: string): Promise<{ ok: boolean; path?: string }> =>
    ipcRenderer.invoke('user-library:write', text),
  // Personal TEMPLATES library (user-made starter circuits): the circuits you "Save as Template" persist
  // to ~/.chipblocks/user-templates.json so they follow you across projects, right beside your parts.
  readUserTemplates: (): Promise<string | null> => ipcRenderer.invoke('user-templates:read'),
  writeUserTemplates: (text: string): Promise<SaveDialogOutcome> =>
    ipcRenderer.invoke('user-templates:write', text),
  onSaveTemplateRequest: (callback: () => void) =>
    subscribe('file:save-template-request', callback),
  // Shortcuts (S19-v3-62): the renderer panel reads + edits the keybinds the
  // main process persists; the Shortcuts menu opens the panel over IPC.
  getKeybinds: (): Promise<Record<string, string>> => ipcRenderer.invoke('keybinds:get'),
  setKeybinds: (binds: Record<string, string>): Promise<Record<string, string>> =>
    ipcRenderer.invoke('keybinds:set', binds),

  // Plugin & Content Manager: community packs under ~/.chipblocks/libraries/.
  // Main does raw I/O + local file picker; renderer owns format + license gate.
  readContentIndex: (): Promise<string | null> => ipcRenderer.invoke('content:index-read'),
  writeContentIndex: (text: string): Promise<{ ok: boolean; path?: string }> =>
    ipcRenderer.invoke('content:index-write', text),
  readContentPack: (id: string): Promise<string | null> =>
    ipcRenderer.invoke('content:pack-read', id),
  writeContentPack: (
    id: string,
    text: string,
  ): Promise<{ ok: boolean; path?: string; reason?: string }> =>
    ipcRenderer.invoke('content:pack-write', id, text),
  removeContentPack: (id: string): Promise<{ ok: boolean; reason?: string }> =>
    ipcRenderer.invoke('content:pack-remove', id),
  pickLocalContentPack: (): Promise<{ ok: boolean; text?: string; reason?: string }> =>
    ipcRenderer.invoke('content:pick-local'),
  readTrustedPublishers: (): Promise<string | null> =>
    ipcRenderer.invoke('trusted-publishers:read'),
  writeTrustedPublishers: (text: string): Promise<{ ok: boolean; path?: string }> =>
    ipcRenderer.invoke('trusted-publishers:write', text),
  writeTrustedPublishersRotation: (
    text: string,
    rotation: RotationState,
  ): Promise<{ ok: boolean; path?: string }> =>
    ipcRenderer.invoke('trusted-publishers:write-rotation', text, rotation),
  readContentRegistrySettings: (): Promise<string | null> =>
    ipcRenderer.invoke('content-registry:settings-read'),
  writeContentRegistrySettings: (text: string): Promise<{ ok: boolean; path?: string }> =>
    ipcRenderer.invoke('content-registry:settings-write', text),
  downloadRegistryResource: (
    url: string,
    maxBytes: number,
    timeoutMs: number,
  ): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; reason: string }> =>
    ipcRenderer.invoke('content-registry:download', url, maxBytes, timeoutMs),
  onContentManagerOpen: (callback: () => void) => subscribe('content-manager:open', callback),
  // One writer at a time across ChipBlocks windows (processes) for packs + pins.
  acquireContentLock: (): Promise<{ ok: true; token: string } | { ok: false; reason: string }> =>
    ipcRenderer.invoke('content:lock-acquire'),
  releaseContentLock: (token: string): Promise<boolean> =>
    ipcRenderer.invoke('content:lock-release', token),
  // The pin list together with what the trust seal says about it, plus the rollback floors.
  readTrustSeal: (): Promise<TrustSealView> => ipcRenderer.invoke('trust-seal:read'),
  // Installed packs or pins changed on disk (this window, another window, or by hand).
  onContentChanged: (callback: () => void) => subscribe('content:changed', callback),

  onShortcutsOpen: (callback: () => void) => subscribe('shortcuts:open', callback),
  // Clipboard (S19-v3-69): the Edit menu's Cut/Copy/Paste Parts items — the
  // renderer owns the clipboard, the menu just asks.
  onEditCopy: (callback: () => void) => subscribe('edit:copy', callback),
  onEditCut: (callback: () => void) => subscribe('edit:cut', callback),
  onEditPaste: (callback: () => void) => subscribe('edit:paste', callback),
  // Undo / redo (S19-v3-73): same shape — the renderer owns the history.
  onEditUndo: (callback: () => void) => subscribe('edit:undo', callback),
  onEditRedo: (callback: () => void) => subscribe('edit:redo', callback),
  onEditSelectAll: (callback: () => void) => subscribe('edit:select-all', callback),
})
