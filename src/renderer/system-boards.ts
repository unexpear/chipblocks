import { boardPartOfNode } from './board-parts.ts'
import type { CircuitFile } from './circuit-file.ts'
import { sourceTerminalCount } from './part-defaults.ts'
import { boardPackage } from './pcb-board.ts'
import {
  type ConnectorKind,
  type Endpoint,
  endpointKey,
  type PinTarget,
  resolveEndpoint,
  type SystemBoard,
  type SystemDesign,
  type SystemDiagnostic,
} from './system-model.ts'
import { getUserFootprint } from './user-footprints.ts'
import { getUserPart } from './user-parts.ts'

/** Capture both ends of the schematic → pad assignment so a revision can't silently retarget a cable. */
export function availablePins(board: SystemBoard): PinTarget[] {
  return board.circuit.nodes.flatMap((n) => {
    // The system input model can replace only a two-terminal source.
    if (n.definition === 'power_source' && sourceTerminalCount(n.parameters) !== 2) return []
    const pkg = boardPackage(boardPartOfNode({ id: n.id, data: n }))
    if (!pkg) return []
    return Array.from(pkg.padMap, ([terminal, pad]) => ({
      partId: n.id,
      terminal,
      pad,
      footprintId: pkg.footprint.id,
    }))
  })
}

export function newSystemBoard(
  circuit: CircuitFile,
  name: string,
  design: SystemDesign,
  id: string = crypto.randomUUID(),
): SystemBoard {
  const i = design.boards.length
  const base = name.trim().slice(0, 128) || 'Board'
  let unique = base
  for (let n = 2; design.boards.some((b) => b.name === unique); n++)
    unique = `${base.slice(0, 120)} (${n})`
  const board: SystemBoard = {
    id,
    name: unique,
    x: 40 + 450 * (i % 3),
    y: 40 + 360 * Math.floor(i / 3),
    revision: 1,
    circuit,
    connectors: [],
  }
  const ports = availablePins(board)
  const hasSupply = design.boards.some((b) =>
    b.connectors.some((c) => c.pins.some((p) => p.role === 'supply')),
  )
  // A single two-pin DC source is the board editor's power header. Leave ambiguous rails for explicit mapping.
  const sources = circuit.nodes.filter((n) => n.definition === 'power_source')
  const source = sources[0]
  if (sources.length === 1 && source && sourceTerminalCount(source.parameters) === 2) {
    const nominal = source.parameters?.nominal_voltage?.value as
      | { kind?: string; amount?: number }
      | undefined
    const voltageV = nominal?.kind === 'scalar' ? nominal.amount : undefined
    const power = ports.find((p) => p.partId === source.id && p.terminal === 'terminal_positive')
    const ground = ports.find((p) => p.partId === source.id && p.terminal === 'terminal_negative')
    if (power && ground && voltageV !== undefined && Number.isFinite(voltageV) && voltageV >= 0) {
      board.connectors.push({
        id: 'J1',
        name: 'J1',
        kind: 'header',
        pins: [
          {
            ...power,
            id: '1',
            label: `+${voltageV} V`,
            role: hasSupply ? 'load' : 'supply',
            required: true,
            voltageV,
          },
          { ...ground, id: '2', label: 'GND', role: 'return', required: true, voltageV: 0 },
        ],
      })
    }
  }
  return board
}

function mates(a: ConnectorKind, b: ConnectorKind) {
  // Header jumpers carry a socket at each end. Terminal blocks take bare leads.
  if (a === 'terminal' || b === 'terminal' || (a === 'header' && b === 'header')) return true
  return (a === 'socket') !== (b === 'socket')
}

export function systemConnections(design: SystemDesign): SystemDiagnostic[] {
  const diagnostics: SystemDiagnostic[] = []
  const counts = new Map<string, number>()
  if (design.boards.length < 2)
    diagnostics.push({
      code: 'missing-board',
      severity: 'error',
      message: 'Add at least two boards to make a system.',
    })
  for (const c of design.cables) {
    const a = resolveEndpoint(design, c.from),
      b = resolveEndpoint(design, c.to)
    const problem = (code: string, message: string) =>
      diagnostics.push({
        code,
        message: `${c.name} — ${message}`,
        severity: 'error',
        cableId: c.id,
      })
    if (!a || !b)
      problem('missing-endpoint', 'A cable end is missing. Reconnect or remove this wire.')
    else if (a.board.id === b.board.id) problem('same-board', 'Connect two different boards.')
    else if (!mates(a.connector.kind, b.connector.kind))
      problem('connector-mismatch', `${a.connector.kind} and ${b.connector.kind} do not mate.`)
    else if (a.connector.kind !== 'terminal' && b.connector.kind !== 'terminal') {
      const left = a.connector,
        right = b.connector
      if (left.family && right.family && left.family !== right.family)
        problem(
          'connector-family',
          `Connector families ${left.family} and ${right.family} differ. Use a matching pair.`,
        )
      if (
        left.pitchMm !== undefined &&
        right.pitchMm !== undefined &&
        left.pitchMm !== right.pitchMm
      )
        problem(
          'connector-pitch',
          `Pin pitches ${left.pitchMm} mm and ${right.pitchMm} mm differ. Check both connectors.`,
        )
    }
    for (const e of [c.from, c.to]) {
      const key = endpointKey(e)
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
  }
  for (const board of design.boards) {
    const available = availablePins(board)
    const claimed = new Set<string>()
    let connected = false
    const problem = (code: string, message: string, endpoint?: Endpoint) =>
      diagnostics.push({
        code,
        message: `${board.name} — ${message}`,
        severity: 'error',
        boardId: board.id,
        ...(endpoint ? { endpoint } : {}),
      })
    // The session registry is shared. Edits made from another tab must never
    // silently change a saved system's operating point or its manufactured copper.
    if (
      board.circuit.userParts?.some(
        (p) => JSON.stringify(p) !== JSON.stringify(getUserPart(p.id)),
      ) ||
      board.circuit.userFootprints?.some(
        (p) => JSON.stringify(p) !== JSON.stringify(getUserFootprint(p.id)),
      )
    ) {
      problem(
        'changed-library',
        'A local part or package changed. Reopen the saved system or refresh the board from its tab.',
      )
    }
    if (!board.connectors.length) problem('missing-connector', 'Assign a connector to board pads.')
    for (const connector of board.connectors) {
      if (!connector.pins.length)
        problem('empty-connector', `${connector.name} needs at least one pin.`)
      for (const pin of connector.pins) {
        const e = { boardId: board.id, connectorId: connector.id, pinId: pin.id }
        const label = `${connector.name} / ${pin.label}`
        const count = counts.get(endpointKey(e)) ?? 0
        if (count) connected = true
        if (
          !available.some(
            (p) =>
              p.partId === pin.partId &&
              p.terminal === pin.terminal &&
              p.pad === pin.pad &&
              p.footprintId === pin.footprintId,
          )
        )
          problem(
            'stale-pin',
            label +
              ' no longer matches ' +
              pin.partId +
              ' / ' +
              pin.terminal +
              ' on pad ' +
              pin.pad +
              '. Reassign the pin.',
            e,
          )
        const pad = JSON.stringify([pin.partId, pin.pad])
        if (claimed.has(pad))
          problem('duplicate-pad', `${label} shares a pad with another connector pin.`, e)
        claimed.add(pad)
        if (!count && pin.required) problem('unconnected-pin', `${label} requires a wire.`, e)
        if (count > 1 && connector.kind !== 'terminal')
          problem(
            'occupied-pin',
            `${label} has more than one wire. Use a terminal for a junction.`,
            e,
          )
      }
    }
    if (!connected) problem('disconnected-board', 'No cables connect this board.')
  }
  return diagnostics
}
