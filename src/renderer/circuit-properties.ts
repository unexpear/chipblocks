import { networkName } from './network-names.ts'

/** Instance choices and import warnings travel with the part through edits and files.
 * Select the persisted fields explicitly. Live canvas data also holds derived readings. */
export type PartProperties = {
  networkGroup?: string
  footprintId?: string
  fidelity?: 'transistor' | 'logic' | 'behaviour'
  caveat?: string
}

export type WireProperties = {
  netName?: string
  /** The gauge and conductor set the wire's resistance for its drawn length. */
  gaugeAwg?: number
  material?: string
}

type Raw<T> = Partial<Record<keyof T, unknown>>

export function partProperties(raw: Raw<PartProperties>): PartProperties {
  const { footprintId, fidelity, caveat } = raw
  const networkGroup = networkName(raw.networkGroup)
  return {
    ...(networkGroup ? { networkGroup } : {}),
    ...(typeof footprintId === 'string' && footprintId ? { footprintId } : {}),
    ...(fidelity === 'transistor' || fidelity === 'logic' || fidelity === 'behaviour'
      ? { fidelity }
      : {}),
    ...(typeof caveat === 'string' && caveat ? { caveat } : {}),
  }
}

export function wireProperties(raw?: Raw<WireProperties>): WireProperties {
  const netName = networkName(raw?.netName)
  return {
    ...(netName ? { netName } : {}),
    ...(typeof raw?.gaugeAwg === 'number' ? { gaugeAwg: raw.gaugeAwg } : {}),
    ...(typeof raw?.material === 'string' ? { material: raw.material } : {}),
  }
}
