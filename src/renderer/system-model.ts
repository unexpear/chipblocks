import type { CircuitFile } from './circuit-file.ts'

export type PinRole = 'supply' | 'load' | 'return' | 'input' | 'output' | 'passive'
export type ConnectorKind = 'header' | 'socket' | 'plug' | 'terminal'
export type PinTarget = { partId: string; terminal: string; pad: string; footprintId: string }
export type SystemPin = PinTarget & {
  id: string
  label: string
  role: PinRole
  required: boolean
  voltageV?: number
  maxCurrentA?: number
}
export type SystemConnector = { id: string; name: string; kind: ConnectorKind; pins: SystemPin[] }
export type SystemBoard = {
  id: string
  name: string
  x: number
  y: number
  revision: number
  circuit: CircuitFile
  connectors: SystemConnector[]
}
export type Endpoint = { boardId: string; connectorId: string; pinId: string }
export type SystemCable = {
  id: string
  name: string
  kind: 'wire' | 'ribbon' | 'harness'
  from: Endpoint
  to: Endpoint
  lengthM: number
  gaugeAwg: number
}
export type SystemDesign = { boards: SystemBoard[]; cables: SystemCable[] }
export type SystemDiagnostic = {
  code: string
  severity: 'error' | 'warning'
  message: string
  boardId?: string
  cableId?: string
  endpoint?: Endpoint
}
export type CableReading = { resistanceOhm: number; currentA?: number; dropV?: number }
export type SystemAnalysis = {
  status: 'solved' | 'incomplete' | 'invalid'
  diagnostics: SystemDiagnostic[]
  cables: Map<string, CableReading>
  pinVolts: Map<string, number>
  supplyWatts: Map<string, number>
}
export function endpointKey(e: Endpoint): string {
  return JSON.stringify([e.boardId, e.connectorId, e.pinId])
}
export function resolveEndpoint(design: SystemDesign, e: Endpoint) {
  const board = design.boards.find((b) => b.id === e.boardId)
  const connector = board?.connectors.find((c) => c.id === e.connectorId)
  const pin = connector?.pins.find((p) => p.id === e.pinId)
  return board && connector && pin ? { board, connector, pin } : undefined
}
