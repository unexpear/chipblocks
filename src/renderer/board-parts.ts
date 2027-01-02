import type { Node } from '@xyflow/react'
import type { BlockData } from './blocks.ts'
import { chipPinsFromBlock } from './chip-footprint.ts'
import { BOM_VALUE_PARAMS } from './footprint-assignment.ts'
import { sourceTerminalCount, sourceTerminalIds } from './part-defaults.ts'
import type { Board, BoardPart } from './pcb-board.ts'
import type { BomRow } from './pcb-fab.ts'
import type { DeviceNodeData } from './symbols.tsx'
import { formatNominal } from './units.ts'

export function boardPartOfNode(n: { id: string; data: unknown }): BoardPart {
  const data = n.data as DeviceNodeData & {
    block?: { ports: { id: string; label: string; name?: string }[] }
  }
  const block = data.block
  const leads = data.definition === 'power_source' ? sourceTerminalCount(data.parameters) : 0
  const chipPins =
    data.definition === 'block' && block !== undefined && block.ports.length > 0
      ? chipPinsFromBlock(block)
      : leads > 2
        ? sourceTerminalIds(leads).map((id) => ({ id, name: id }))
        : undefined
  return {
    id: n.id,
    definition: data.definition,
    ...(leads === 1 ? { needsGroundReturn: true } : {}),
    ...(data.footprintId ? { footprintId: data.footprintId } : {}),
    ...(chipPins !== undefined ? { chipPins } : {}),
  }
}

export function boardBomRows(board: Board, nodes: readonly Node[]): BomRow[] {
  // BOM rows come FROM the board's placements, so the reference is the same deduped short
  // designator (R1, C2) the silkscreen prints and placement.csv keys on — one naming, three files.
  const dataById = new Map(nodes.map((n) => [n.id, n.data as DeviceNodeData]))
  return board.placements.flatMap((pl) => {
    const data = dataById.get(pl.partId)
    if (data === undefined) return []
    const valueSpec = BOM_VALUE_PARAMS[data.definition]
    const raw = valueSpec === undefined ? undefined : data.parameters?.[valueSpec.param]?.value
    const v = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : undefined
    const amount = v?.kind === 'scalar' && typeof v.amount === 'number' ? v.amount : undefined
    return [
      {
        reference: pl.designator ?? pl.partId,
        definition: data.definition,
        value:
          amount !== undefined && valueSpec !== undefined
            ? formatNominal(amount, valueSpec.unit)
            : data.definition === 'block'
              ? ((data as { block?: BlockData }).block?.name ?? data.definition)
              : data.definition,
        footprintId: pl.footprintId,
      },
    ]
  })
}
