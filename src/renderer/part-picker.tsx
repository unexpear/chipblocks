import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { partHelpId, pickerSectionHelpId, resolveHelp } from './help-text.ts'
import { PARTS } from './palette.tsx'
import { categoryLabelOf, categoryOf, keywordsFor, orderedCategories } from './part-categories.ts'
import { type SearchItem, searchParts } from './part-search.ts'
import { DeviceGlyph } from './symbols.tsx'
import { HelpTip } from './tooltip.tsx'
import { getUserPartsSnapshot, subscribeUserParts } from './user-parts.ts'
import type { WorkspaceMode } from './workspace.ts'
import './part-picker.css'

/**
 * Choose-a-Part pop-up (KiCad's "Choose Symbol" dialog, our version). A toolbar tool opens it; type
 * to filter, arrow-key or click through the list, and Place / Enter / double-click drops the part at
 * the centre of the view (then drag it where you like). Esc or the backdrop closes it.
 *
 * What it shows and in what order:
 *  - Every placeable part — the built-in PARTS plus the catalog commercial devices and any user-authored
 *    part, merged from the same live registry the palette reads.
 *  - When you're just browsing (empty box) they're grouped under section headers ("Transistors",
 *    "ICs & modules", …) ordered so the sections you reach for at the CURRENT level float to the top.
 *  - When you type, it switches to a flat, best-first ranked list with the matched letters bolded — a
 *    real fuzzy match (subsequence + scoring), so "hadd" finds "Half Adder" and "mosfet" finds "NMOS".
 */
type Entry = { definition: string; label: string; category: string; keywords: string }

/** A rendered row: a section header (skipped by the arrow keys) or a placeable part (selectable). */
type Row =
  | { kind: 'header'; id: string; label: string }
  | { kind: 'part'; definition: string; label: string; highlight: number[] }

/** Bold the matched characters of a label (positions come from the same match that ranked it). */
function Highlighted({ text, positions }: { text: string; positions: number[] }) {
  if (positions.length === 0) return <>{text}</>
  const marked = new Set(positions)
  return (
    <>
      {Array.from(text).map((ch, i) =>
        marked.has(i) ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: character index is the stable identity here
          <b key={i}>{ch}</b>
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: character index is the stable identity here
          <span key={i}>{ch}</span>
        ),
      )}
    </>
  )
}

export function PartPicker({
  onPick,
  onClose,
  level,
  light = false,
}: {
  onPick: (definition: string) => void
  onClose: () => void
  level: WorkspaceMode
  light?: boolean
}) {
  const [query, setQuery] = useState('')
  const [sel, setSel] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const rowsRef = useRef<HTMLDivElement>(null)
  const listId = useId()
  useEffect(() => {
    const previous = document.activeElement
    inputRef.current?.focus()
    return () => {
      if (previous instanceof HTMLElement) previous.focus()
    }
  }, [])

  // Every placeable part, once: the built-ins plus catalog + user-authored parts from the live registry.
  const userParts = useSyncExternalStore(
    subscribeUserParts,
    getUserPartsSnapshot,
    getUserPartsSnapshot, // server snapshot === client snapshot (the registry is the same in both)
  )
  const entries: Entry[] = useMemo(() => {
    const map = new Map<string, Entry>()
    for (const part of PARTS) {
      map.set(part.definition, {
        definition: part.definition,
        label: part.label,
        category: categoryOf(part.definition),
        keywords: keywordsFor(part.definition),
      })
    }
    for (const part of userParts) {
      if (map.has(part.id)) continue // a built-in of the same id wins
      map.set(part.id, {
        definition: part.id,
        label: part.name,
        category: categoryOf(part.id),
        keywords: keywordsFor(part.id),
      })
    }
    return [...map.values()]
  }, [userParts])

  // Browse (empty query) → grouped, level-ordered. Typed query → flat, best-first ranked with highlights.
  const rows: Row[] = useMemo(() => {
    const q = query.trim()
    if (q) {
      const items: SearchItem[] = entries.map((e) => ({
        definition: e.definition,
        label: e.label,
        haystack: `${e.definition} ${e.keywords} ${categoryLabelOf(e.category)}`,
      }))
      const byId = new Map(entries.map((e) => [e.definition, e]))
      return searchParts(q, items).map((r) => ({
        kind: 'part',
        definition: r.definition,
        label: byId.get(r.definition)?.label ?? r.definition,
        highlight: r.highlight,
      }))
    }
    const byCat = new Map<string, Entry[]>()
    for (const e of entries) {
      const list = byCat.get(e.category)
      if (list) list.push(e)
      else byCat.set(e.category, [e])
    }
    const out: Row[] = []
    for (const cat of orderedCategories(level)) {
      const list = byCat.get(cat.id)
      if (!list || list.length === 0) continue
      out.push({ kind: 'header', id: cat.id, label: cat.label })
      for (const e of list)
        out.push({ kind: 'part', definition: e.definition, label: e.label, highlight: [] })
    }
    return out
  }, [query, entries, level])

  // The row indices the arrows may land on (headers are skipped) — selection is a position within this.
  const selectableRowIndices = useMemo(() => {
    const indices: number[] = []
    rows.forEach((row, i) => {
      if (row.kind === 'part') indices.push(i)
    })
    return indices
  }, [rows])
  const count = selectableRowIndices.length
  const selPos = count === 0 ? 0 : Math.min(sel, count - 1)
  const activeRowIndex = selectableRowIndices[selPos] ?? -1
  const activeRow = rows[activeRowIndex]
  const selectedDefinition = activeRow?.kind === 'part' ? activeRow.definition : undefined
  // A new search can replace every result without changing the selected index.
  // biome-ignore lint/correctness/useExhaustiveDependencies: scrolling follows the active result
  useEffect(() => {
    const list = rowsRef.current
    if (!list) return
    if (selPos === 0) list.scrollTop = 0
    else list.querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [selPos, rows])

  const place = (definition?: string) => {
    if (definition === undefined) return
    onPick(definition)
    onClose()
  }
  const clearSearch = () => {
    setQuery('')
    setSel(0)
    inputRef.current?.focus()
  }
  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    event.stopPropagation()
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Tab') {
      const controls = Array.from(
        event.currentTarget.querySelectorAll<HTMLElement>('input, button:enabled'),
      )
      const index = controls.indexOf(event.target as HTMLElement)
      const next = index + (event.shiftKey ? -1 : 1)
      event.preventDefault()
      controls[(next + controls.length) % controls.length]?.focus()
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      if (query) clearSearch()
      else onClose()
      return
    }
    // Let Enter activate Clear, Cancel, Close and Place when a button has focus.
    if (event.target !== inputRef.current) return
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      if (count > 0) setSel((selPos + 1) % count) // wrap around, like a launcher
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      if (count > 0) setSel((selPos - 1 + count) % count)
    } else if (event.key === 'Home' && !query) {
      // browse-mode only; with a query present, leave Home/End to move the text caret
      event.preventDefault()
      setSel(0)
    } else if (event.key === 'End' && !query) {
      event.preventDefault()
      setSel(Math.max(0, count - 1))
    } else if (event.key === 'Enter') {
      event.preventDefault()
      place(selectedDefinition)
    }
  }

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: click outside the dialog to dismiss it
    // biome-ignore lint/a11y/useKeyWithClickEvents: the dialog handles Escape
    <div className="cb-picker-backdrop" onClick={onClose}>
      <div
        className="cb-picker"
        data-light={light}
        role="dialog"
        aria-label="Choose a part"
        aria-modal="true"
        data-modal="part-picker"
        onClick={(event) => {
          event.stopPropagation()
          if (document.activeElement === document.body) inputRef.current?.focus()
        }}
        onKeyDown={onKeyDown}
      >
        <header>
          <h2>Choose a part</h2>
          <span aria-live="polite">
            {query.trim() ? `${count} of ${entries.length}` : `${entries.length} parts`}
          </span>
          <HelpTip helpId="picker.cancel">
            <button type="button" onClick={onClose} aria-label="Close">
              ×
            </button>
          </HelpTip>
        </header>

        <div className="picker-search">
          <svg
            aria-hidden="true"
            width="16"
            height="16"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
          >
            <circle cx="6.5" cy="6.5" r="5" />
            <path d="m10 10 4.5 4.5" />
          </svg>
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value)
              setSel(0)
            }}
            placeholder="Search parts by name or keyword"
            aria-label="Search parts"
            role="combobox"
            aria-expanded
            aria-autocomplete="list"
            aria-controls={listId}
            aria-describedby={`${listId}-keys`}
            aria-activedescendant={
              selectedDefinition ? `${listId}-row-${activeRowIndex}` : undefined
            }
          />
          {query && (
            <HelpTip helpId="picker.clear">
              <button type="button" aria-label="Clear search" onClick={clearSearch}>
                ×
              </button>
            </HelpTip>
          )}
        </div>

        <div className="picker-body">
          <div ref={rowsRef} id={listId} role="listbox" aria-label="Parts">
            {count === 0 && (
              <div className="picker-empty">
                <strong>No part matches “{query}”.</strong>
                Try a shorter name or clear the search to browse all parts.
              </div>
            )}
            {rows.map((row, i) => {
              if (row.kind === 'header') {
                return (
                  <HelpTip
                    key={`header-${row.id}`}
                    helpId={pickerSectionHelpId(row.id)}
                    name={row.label}
                  >
                    <div className="picker-group" data-testid="part-picker-section">
                      {row.label}
                    </div>
                  </HelpTip>
                )
              }
              const active = i === activeRowIndex
              return (
                <HelpTip key={row.definition} helpId={partHelpId(row.definition)} name={row.label}>
                  {/* biome-ignore lint/a11y/useKeyWithClickEvents: combobox controls the active option */}
                  <div
                    id={`${listId}-row-${i}`}
                    role="option"
                    aria-selected={active}
                    aria-label={row.label}
                    tabIndex={-1}
                    data-active={active}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                      setSel(selectableRowIndices.indexOf(i))
                      inputRef.current?.focus()
                    }}
                    onDoubleClick={() => place(row.definition)}
                  >
                    <span className="picker-symbol" aria-hidden>
                      <span>
                        <DeviceGlyph definition={row.definition} />
                      </span>
                    </span>
                    <span className="picker-label">
                      <Highlighted text={row.label} positions={row.highlight} />
                    </span>
                    <span className="picker-id">{row.definition}</span>
                  </div>
                </HelpTip>
              )
            })}
          </div>
          {activeRow?.kind === 'part' && (
            <div className="picker-preview">
              <div className="picker-symbol" aria-hidden>
                <span>
                  <DeviceGlyph definition={activeRow.definition} />
                </span>
              </div>
              <div>
                <span className="picker-group">
                  {categoryLabelOf(categoryOf(activeRow.definition))}
                </span>
                <h3>{activeRow.label}</h3>
                <span className="picker-id">{activeRow.definition}</span>
              </div>
              <p>{resolveHelp(partHelpId(activeRow.definition))?.summary}</p>
            </div>
          )}
        </div>

        <footer>
          <span id={`${listId}-keys`}>
            <kbd>↑</kbd> <kbd>↓</kbd> Move
            <kbd>Enter</kbd> Place
            <kbd>Esc</kbd> {query ? 'Clear' : 'Close'}
          </span>
          <HelpTip helpId="picker.cancel">
            <button type="button" onClick={onClose}>
              Cancel
            </button>
          </HelpTip>
          <HelpTip
            helpId="picker.place"
            detail={selectedDefinition === undefined ? 'Pick a part in the list first.' : undefined}
          >
            <button
              type="button"
              className="picker-place"
              onClick={() => place(selectedDefinition)}
              disabled={selectedDefinition === undefined}
            >
              Place
            </button>
          </HelpTip>
        </footer>
      </div>
    </div>
  )
}
