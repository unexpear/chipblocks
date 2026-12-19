export type SheetOrientation = 'landscape' | 'portrait'
export type SheetSettings = {
  size: SheetSize
  orientation: SheetOrientation
  title: string
  company: string
  rev: string
  date: string
  comment: string
}

export const DEFAULT_SHEET: SheetSettings = {
  size: 'A4',
  orientation: 'landscape',
  title: '',
  company: '',
  rev: '',
  date: '',
  comment: '',
}

/**
 * Paper sizes in millimetres as [long edge, short edge] — the common engineering sheet sizes:
 * the ISO 216 A-series (each size is half the one above it) and the US sizes per ANSI/ASME Y14.1
 * (Letter = ANSI A, Ledger/Tabloid = ANSI B, then C/D/E) plus US Legal.
 */
export const SHEET_MM = {
  A0: [1189, 841],
  A1: [841, 594],
  A2: [594, 420],
  A3: [420, 297],
  A4: [297, 210],
  A5: [210, 148],
  Letter: [279.4, 215.9],
  Legal: [355.6, 215.9],
  Ledger: [431.8, 279.4],
  'ANSI C': [558.8, 431.8],
  'ANSI D': [863.6, 558.8],
  'ANSI E': [1117.6, 863.6],
} as const

export type SheetSize = keyof typeof SHEET_MM
export const SHEET_SIZES = Object.keys(SHEET_MM) as SheetSize[]

// An older file can have a partial sheet. Validate its fields before replacing an
// open project, since rendering an unsupported size would unmount every tab.
export function readSheetSettings(value: object): SheetSettings | null {
  if (Array.isArray(value)) return null
  const sheet = { ...DEFAULT_SHEET, ...value }
  if (typeof sheet.size !== 'string' || !Object.hasOwn(SHEET_MM, sheet.size)) return null
  if (sheet.orientation !== 'portrait' && sheet.orientation !== 'landscape') return null
  for (const key of ['title', 'company', 'rev', 'date', 'comment'] as const) {
    if (typeof sheet[key] !== 'string') return null
  }
  return sheet
}
