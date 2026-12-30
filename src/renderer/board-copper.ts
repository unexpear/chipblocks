import type { PadBox } from './pcb-board.ts'
import { type CopperTrace, routableCopperLayers, type Via } from './pcb-route.ts'

export function boardNetPads(pads: readonly PadBox[]) {
  const byNet = new Map<string, string[]>()
  for (const pad of pads) {
    if (pad.net.startsWith('unconnected:')) continue
    const ids = byNet.get(pad.net) ?? []
    ids.push(pad.pad)
    byNet.set(pad.net, ids)
  }
  for (const ids of byNet.values()) ids.sort()
  return byNet
}

/** Net numbers may change after rewiring. Keep each hand route attached to the
 * physical pads it was made for and require review if their membership changes. */
export function boardCopper(
  pads: readonly PadBox[],
  traces: readonly CopperTrace[],
  vias: readonly Via[],
  copperLayers: number,
) {
  const byNet = boardNetPads(pads)
  const netByPads = new Map<string, string>()
  for (const [net, ids] of byNet) netByPads.set(JSON.stringify(ids), net)
  const layers = new Set(routableCopperLayers(copperLayers))
  const problems: string[] = []
  function bind<T extends CopperTrace | Via>(item: T, description: string): T {
    const net = item.netPads ? netByPads.get(JSON.stringify([...item.netPads].sort())) : item.net
    if (!net || !byNet.has(net)) {
      problems.push(
        item.netPads?.length === 0
          ? `${description} has no identifiable original pads. Remove it and redraw the connection.`
          : `${description} no longer matches its original pads. Remove it or restore the schematic connection.`,
      )
      return { ...item, net: `unassigned:${description}` }
    }
    return item.net === net ? item : { ...item, net }
  }
  const assignedTraces = traces.map((trace, i) => {
    if (!layers.has(trace.layer))
      problems.push(
        `Trace ${i + 1} uses missing layer ${trace.layer}. Restore the layer or remove the trace.`,
      )
    return bind(trace, `Trace ${i + 1}`)
  })
  const assignedVias = vias.map((via, i) => bind(via, `Via ${i + 1}`))
  return { traces: assignedTraces, vias: assignedVias, byNet, problems }
}
