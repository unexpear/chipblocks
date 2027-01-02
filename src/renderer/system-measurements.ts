import { endpointKey, type SystemDesign } from './system-model.ts'
import type { Channel } from './system-scenario-data.ts'
import { type SystemFrame, type SystemRun, systemPartKey } from './system-simulation.ts'

export const units = {
  pin: 'V',
  current: 'A',
  drop: 'V',
  heat: '°C',
  loss: 'W',
  supply: 'W',
  board: 'W',
  amps: 'A',
  watts: 'W',
  rpm: 'rpm',
  state: '',
  total: 'W',
} satisfies Record<Channel[0], string>

export function systemChannels(design: SystemDesign, frame?: SystemFrame) {
  const list: { key: Channel; label: string }[] = []
  const add = (key: Channel, label: string) => list.push({ key, label })
  for (const b of design.boards)
    for (const c of b.connectors)
      for (const [index, p] of c.pins.entries()) {
        add(['pin', b.id, c.id, p.id], `${b.name} / ${c.name} · ${index + 1} · ${p.label}`)
      }
  for (const c of design.cables) {
    add(['current', c.id], `${c.name} · clamp`)
    add(['drop', c.id], `${c.name} · drop`)
    add(['loss', c.id], `${c.name} · loss`)
    if (c.thermalCPerW !== undefined) add(['heat', c.id], `${c.name} · steady rise`)
  }
  add(['total'], 'All supplies · delivered')
  for (const b of design.boards) {
    if (frame?.supplyWatts.has(b.id)) add(['supply', b.id], `${b.name} · delivered`)
    add(['board', b.id], `${b.name} · consumption`)
    for (const node of b.circuit.nodes) {
      const state = frame?.parts.get(systemPartKey(b.id, node.id))
      if (!state) continue
      const part = `${b.name} / ${node.id}`
      if (state.currentA !== undefined) add(['amps', b.id, node.id], `${part} · current`)
      if (state.powerW !== undefined) add(['watts', b.id, node.id], `${part} · power`)
      if (state.rpm !== undefined) add(['rpm', b.id, node.id], `${part} · speed`)
      if (state.on !== undefined) add(['state', b.id, node.id], `${part} · state`)
    }
  }
  return list
}
export type Channels = ReturnType<typeof systemChannels>
export function readChannel(frame: SystemFrame, key: Channel): number | undefined {
  switch (key[0]) {
    case 'pin':
      return frame.pinVolts.get(
        endpointKey({ boardId: key[1], connectorId: key[2], pinId: key[3] }),
      )
    case 'current':
      return frame.cables.get(key[1])?.currentA
    case 'drop':
      return frame.cables.get(key[1])?.dropV
    case 'loss':
      return frame.cables.get(key[1])?.lossW
    case 'heat':
      return frame.cables.get(key[1])?.riseC
    case 'supply':
      return frame.supplyWatts.get(key[1])
    case 'board':
      return frame.boardWatts.get(key[1])
    case 'total':
      return frame.supplyWatts.size
        ? [...frame.supplyWatts.values()].reduce((s, v) => s + v, 0)
        : undefined
    default: {
      const state = frame.parts.get(systemPartKey(key[1], key[2]))
      if (!state) return
      if (key[0] === 'amps') return state.currentA
      if (key[0] === 'watts') return state.powerW
      if (key[0] === 'rpm') return state.rpm
      return state.on === undefined ? undefined : Number(state.on)
    }
  }
}

export function pinDifference(frame: SystemFrame, a: string, b: string) {
  const red = frame.pinVolts.get(a),
    black = frame.pinVolts.get(b)
  if (red !== undefined && black !== undefined) return red - black
  const first = frame.isolatedPins?.get(a),
    second = frame.isolatedPins?.get(b)
  if (first && second && first.group === second.group) return first.volts - second.volts
}

export function differential(run: SystemRun, frame: SystemFrame, a: Channel, b: Channel) {
  if (a[0] !== 'pin' || b[0] !== 'pin') return
  const domain = run.domains.get(a[1])
  if (domain === undefined || domain !== run.domains.get(b[1])) return
  return pinDifference(
    frame,
    endpointKey({ boardId: a[1], connectorId: a[2], pinId: a[3] }),
    endpointKey({ boardId: b[1], connectorId: b[2], pinId: b[3] }),
  )
}

export function channelName(channels: Channels, key: Channel) {
  return (
    channels.find((c) => JSON.stringify(c.key) === JSON.stringify(key))?.label ??
    `Unavailable · ${key.join(' / ')}`
  )
}

export function scopeCsv(run: SystemRun, channels: Channels, keys: Channel[], threshold?: number) {
  const quote = (text: string) => `"${text.replace(/[\r\n]/g, ' ').replaceAll('"', '""')}"`
  const headers = keys.flatMap((key, i) => {
    const label = `${String.fromCharCode(65 + i)} ${channelName(channels, key)}`
    return [
      quote(`${label} (${units[key[0]]})`),
      ...(threshold !== undefined && key[0] === 'pin' ? [quote(`${label} ≥ ${threshold} V`)] : []),
    ]
  })
  const [a, b] = keys
  const diff = a?.[0] === 'pin' && b?.[0] === 'pin'
  const number = (n: number | undefined) => (Number.isFinite(n) ? String(n) : '')
  return `${[
    ['Time (ms)', ...headers, ...(diff ? ['A minus B (V)'] : [])].join(','),
    ...run.frames.map((frame) => {
      const readings = keys.flatMap((key) => {
        const value = readChannel(frame, key)
        return [
          number(value),
          ...(threshold !== undefined && key[0] === 'pin'
            ? [value === undefined ? '' : String(Number(value >= threshold))]
            : []),
        ]
      })
      return [
        number(frame.timeMs),
        ...readings,
        ...(diff ? [number(differential(run, frame, a, b))] : []),
      ].join(',')
    }),
  ].join('\r\n')}\r\n`
}
