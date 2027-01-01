import {
  type Endpoint,
  endpointKey,
  resolveEndpoint,
  type SystemCable,
  type SystemDesign,
} from './system-model.ts'
import { formatEng } from './units.ts'

export function reading(value: number | undefined, unit: string) {
  return value === undefined || !Number.isFinite(value)
    ? '—'
    : formatEng(value, unit, { signed: true })
}

export function endpointTitle(design: SystemDesign, end: Endpoint) {
  const target = resolveEndpoint(design, end)
  return target
    ? `${target.board.name} / ${target.connector.name} · ${target.pin.label}`
    : 'Missing pin'
}

export function cableAt(design: SystemDesign, end: Endpoint) {
  // A terminal block is a junction. Other pin types take one lead.
  if (resolveEndpoint(design, end)?.connector.kind === 'terminal') return
  const key = endpointKey(end)
  return design.cables.find((c) => endpointKey(c.from) === key || endpointKey(c.to) === key)
}

// Flip one plug at a time. Orient each conductor relative to the selected board pair,
// since a return lead might have been drawn from the opposite end.
export function reversePlug(design: SystemDesign, selected: SystemCable): SystemDesign | undefined {
  const atPlug = (end: Endpoint, target: Endpoint) =>
    end.boardId === target.boardId && end.connectorId === target.connectorId
  const leads = design.cables.flatMap<{ c: SystemCable; side: 'from' | 'to' }>((c) => {
    if (c.kind !== selected.kind || (selected.kind !== 'wire' && c.name !== selected.name))
      return []
    if (atPlug(c.from, selected.from) && atPlug(c.to, selected.to))
      return [{ c, side: 'to' as const }]
    if (atPlug(c.to, selected.from) && atPlug(c.from, selected.to))
      return [{ c, side: 'from' as const }]
    return []
  })
  if (leads.length < 2 || (selected.kind === 'wire' && leads.length !== 2)) return
  const connector = resolveEndpoint(design, selected.to)?.connector
  if (!connector) return
  const ends = connector.pins
    .map((p) => ({ ...selected.to, pinId: p.id }))
    .filter((e) => leads.some(({ c, side }) => c[side].pinId === e.pinId))
  if (ends.length !== leads.length) return
  const opposite = new Map(ends.map((e, i) => [e.pinId, ends[ends.length - 1 - i]]))
  return {
    ...design,
    cables: design.cables.map((c) => {
      const lead = leads.find((l) => l.c === c)
      if (!lead) return c
      return { ...c, [lead.side]: opposite.get(c[lead.side].pinId) }
    }),
  }
}

export function download(data: BlobPart, name: string) {
  const url = URL.createObjectURL(new Blob([data]))
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
