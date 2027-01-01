import {
  CIRCUIT_FILE_FORMAT,
  CIRCUIT_WITH_BLOCK_CHECKS_VERSION,
  CIRCUIT_WITH_BOARD_VERSION,
  CIRCUIT_WITH_SYSTEM_LAB_VERSION,
  CIRCUIT_WITH_SYSTEM_VERSION,
  type CircuitFile,
  deserializeCircuit,
} from './circuit-file.ts'
import type { WorkspaceMode } from './workspace.ts'

/**
 * The personal TEMPLATES library (user-made starter circuits) — the sibling of the user-parts library
 * ([[user-library.ts]]). A template you save from a working canvas lives in a small JSON file at
 * ~/.chipblocks/user-templates.json so it follows you into every project: it shows up in the project
 * browser's "My templates" as a starting point you spin fresh projects from, right next to the built-in
 * starters. Because a saved circuit embeds the user-made parts it references (serializeCircuit), a custom
 * template made from your own blocks carries them along — it isn't silently broken elsewhere.
 *
 * The main process does the raw file I/O (it owns ~/.chipblocks); this module owns the FORMAT. A template
 * whose circuit this build can't validate is hidden on load and blocks rewrites. Any
 * breaking change to the circuit shape rides CIRCUIT_FILE_VERSION; a change to the TEMPLATE wrapper shape
 * must bump USER_TEMPLATES_VERSION, or older builds would quietly discard the new-shaped templates.
 */

export const USER_TEMPLATES_FORMAT = 'chipblocks-user-templates'
export const USER_TEMPLATES_VERSION = 1
const TEMPLATES_WITH_BLOCK_CHECKS_VERSION = 2
const TEMPLATES_WITH_BOARD_VERSION = 3
const TEMPLATES_WITH_SYSTEM_VERSION = 4
const TEMPLATES_WITH_SYSTEM_LAB_VERSION = 5

export type UserTemplate = {
  id: string
  name: string
  /** The level this template opens on (Circuit ▸ Board ▸ Chip) — a saved board starts on the board. */
  workspace: WorkspaceMode
  /** The saved wired circuit (with its referenced user parts embedded). */
  circuit: CircuitFile
  /** When it was saved (ms epoch) — newest first in the browser. */
  createdAt: number
}

export type UserTemplatesFile = {
  format: typeof USER_TEMPLATES_FORMAT
  version:
    | typeof USER_TEMPLATES_VERSION
    | typeof TEMPLATES_WITH_BLOCK_CHECKS_VERSION
    | typeof TEMPLATES_WITH_BOARD_VERSION
    | typeof TEMPLATES_WITH_SYSTEM_VERSION
    | typeof TEMPLATES_WITH_SYSTEM_LAB_VERSION
  templates: UserTemplate[]
}

/** The templates → the versioned file text written to ~/.chipblocks/user-templates.json. */
export function serializeUserTemplates(templates: readonly UserTemplate[]): string {
  const file: UserTemplatesFile = {
    format: USER_TEMPLATES_FORMAT,
    version: templates.some((t) => t.circuit.version === CIRCUIT_WITH_SYSTEM_LAB_VERSION)
      ? TEMPLATES_WITH_SYSTEM_LAB_VERSION
      : templates.some((t) => t.circuit.version === CIRCUIT_WITH_SYSTEM_VERSION)
        ? TEMPLATES_WITH_SYSTEM_VERSION
        : templates.some((t) => t.circuit.version === CIRCUIT_WITH_BOARD_VERSION)
          ? TEMPLATES_WITH_BOARD_VERSION
          : templates.some((t) => t.circuit.version === CIRCUIT_WITH_BLOCK_CHECKS_VERSION)
            ? TEMPLATES_WITH_BLOCK_CHECKS_VERSION
            : USER_TEMPLATES_VERSION,
    templates: [...templates],
  }
  return JSON.stringify(file, null, 2)
}

export type TemplatesResult =
  | { ok: true; templates: UserTemplate[] }
  | { ok: false; reason: string }

const WORKSPACES: readonly WorkspaceMode[] = ['schematic', 'board', 'chip']

/** Skip unrelated junk. An unreadable ChipBlocks circuit must survive a later save or delete. */
function validateTemplate(raw: unknown): UserTemplate | { reason: string } | null {
  if (typeof raw !== 'object' || raw === null) return null
  const t = raw as Record<string, unknown>
  if (typeof t.id !== 'string' || typeof t.name !== 'string') return null
  if (
    !t.circuit ||
    typeof t.circuit !== 'object' ||
    !('format' in t.circuit) ||
    t.circuit.format !== CIRCUIT_FILE_FORMAT
  )
    return null
  const workspace: WorkspaceMode = WORKSPACES.includes(t.workspace as WorkspaceMode)
    ? (t.workspace as WorkspaceMode)
    : 'schematic'
  const parsed = deserializeCircuit(JSON.stringify(t.circuit))
  if (!parsed.ok) return { reason: `Cannot read template “${t.name}”. ${parsed.reason}` }
  const createdAt = typeof t.createdAt === 'number' ? t.createdAt : 0
  return {
    id: t.id,
    name: t.name,
    workspace: parsed.file.system ? 'system' : workspace,
    circuit: parsed.file,
    createdAt,
  }
}

/** Parse + validate the templates file. Honest rejections (not JSON / wrong format / future version); a
 *  template with an unreadable circuit is dropped, so a mostly-good library still loads its good ones. */
export function deserializeUserTemplates(
  text: string,
  intent: 'read' | 'rewrite' = 'read',
): TemplatesResult {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { ok: false, reason: 'The templates library is not valid JSON.' }
  }
  if (typeof raw !== 'object' || raw === null) {
    return { ok: false, reason: 'The templates library is not a JSON object.' }
  }
  const file = raw as Record<string, unknown>
  if (file.format !== USER_TEMPLATES_FORMAT) {
    return { ok: false, reason: 'Not a ChipBlocks templates library (wrong or missing format).' }
  }
  if (
    file.version !== USER_TEMPLATES_VERSION &&
    file.version !== TEMPLATES_WITH_BLOCK_CHECKS_VERSION &&
    file.version !== TEMPLATES_WITH_BOARD_VERSION &&
    file.version !== TEMPLATES_WITH_SYSTEM_VERSION &&
    file.version !== TEMPLATES_WITH_SYSTEM_LAB_VERSION
  ) {
    return {
      ok: false,
      reason: `Unsupported templates-library version ${String(file.version)} (this build reads versions 1 through 5).`,
    }
  }
  const protectBoards = file.version >= TEMPLATES_WITH_BOARD_VERSION && intent === 'rewrite'
  if (protectBoards && !Array.isArray(file.templates))
    return { ok: false, reason: 'The templates library is missing its list of templates.' }
  const list = Array.isArray(file.templates) ? file.templates : []
  const templates: UserTemplate[] = []
  const ids = new Set<string>()
  for (const entry of list) {
    const template = validateTemplate(entry)
    if (!template) {
      if (protectBoards)
        return { ok: false, reason: 'The templates library contains a damaged entry.' }
      continue
    }
    if ('reason' in template) {
      if (intent === 'rewrite') return { ok: false, reason: template.reason }
      continue
    }
    if (protectBoards && ids.has(template.id))
      return { ok: false, reason: 'The templates library contains duplicate template IDs.' }
    ids.add(template.id)
    templates.push(template)
  }
  templates.sort((a, b) => b.createdAt - a.createdAt)
  return { ok: true, templates }
}

/** Add (or replace by id) a template in a list; newest wins its id, list stays newest-first. */
export function withTemplate(
  templates: readonly UserTemplate[],
  template: UserTemplate,
): UserTemplate[] {
  return [template, ...templates.filter((t) => t.id !== template.id)].sort(
    (a, b) => b.createdAt - a.createdAt,
  )
}

export type TemplateWrite =
  | { ok: true; text: string; templates: UserTemplate[] }
  | { ok: false; reason: string }

/**
 * Fold one newly saved template into the file text. `null` means the file is not there yet, so the
 * library starts with this template. Text that does not parse is refused — the caller must not write
 * a replacement, or a future-version or broken file would be replaced by the one new template.
 */
export function templatesAfterSave(
  existingText: string | null,
  template: UserTemplate,
): TemplateWrite {
  if (existingText === null) {
    const templates = [template]
    return { ok: true, text: serializeUserTemplates(templates), templates }
  }
  const parsed = deserializeUserTemplates(existingText, 'rewrite')
  if (!parsed.ok) {
    return {
      ok: false,
      reason: `${parsed.reason} Nothing was written, so the templates file was left as it is.`,
    }
  }
  const templates = withTemplate(parsed.templates, template)
  return { ok: true, text: serializeUserTemplates(templates), templates }
}

/**
 * Remove one template from the file text. The result is the file's own list minus that id, so a
 * template saved since the on-screen list was loaded is kept. A missing or unreadable file is
 * refused — deleting must not write a shorter list over a file it could not read.
 */
export function templatesAfterDelete(existingText: string | null, id: string): TemplateWrite {
  if (existingText === null) {
    return {
      ok: false,
      reason: 'There is no templates file to update. Nothing was written.',
    }
  }
  const parsed = deserializeUserTemplates(existingText, 'rewrite')
  if (!parsed.ok) {
    return {
      ok: false,
      reason: `${parsed.reason} Nothing was written, so the templates file was left as it is.`,
    }
  }
  const templates = parsed.templates.filter((t) => t.id !== id)
  return { ok: true, text: serializeUserTemplates(templates), templates }
}

let templateWriteChain: Promise<void> = Promise.resolve()

/** Save and delete both rewrite the whole templates file, so they take turns. */
export function enqueueTemplateWrite(task: () => Promise<void>): void {
  templateWriteChain = templateWriteChain.then(task, task)
}
