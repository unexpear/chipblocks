import type { World } from '../cross-fk-validator.ts'
import type { Solution } from '../dc-solver.ts'
import { simulationPreflight } from '../simulation-preflight.ts'
import { boardCopper } from './board-copper.ts'
import { boardFabStateFromFile, placementsFromSaved } from './board-fab-seed.ts'
import { boardBomRows, boardPartOfNode } from './board-parts.ts'
import { boardReadings } from './board-readings.ts'
import { circuitFileToFlow } from './circuit-flow.ts'
import { terminalVoltages } from './meter.tsx'
import { detectOutputContention } from './output-contention.ts'
import {
  computeRatsnest,
  deriveBoard,
  offBoardPins,
  profileBBox,
  unplacedParts,
} from './pcb-board.ts'
import { runDrc } from './pcb-drc.ts'
import type { FabReadinessInputs } from './pcb-fab.ts'
import { DEFAULT_ROUTE_CLASS, routeBoard } from './pcb-route.ts'
import { buildStackup } from './pcb-stackup.ts'
import { attachInternalCircuits, canvasWorld } from './pipeline/canvas-world.ts'
import { logicThreshold } from './pipeline/solve-canvas.ts'
import type { SystemBoard } from './system-model.ts'

export type BoardOperatingPoint = { world: World; solution: Solution }
export type AssemblyBoard = { ref: string; source: SystemBoard; inputs: FabReadinessInputs }

/**
 * Copper belongs to the original board schematic. A wire in the harness must
 * never become a trace or change the net identities of saved manual copper.
 * Electrical limits, however, use the assembled system's DC operating point,
 * including loads on other boards and voltage lost in the cables.
 */
export function systemBoardFab(
  file: SystemBoard['circuit'],
  point: BoardOperatingPoint,
): FabReadinessInputs {
  const flow = circuitFileToFlow(file)
  if (!flow.ok) throw new Error(flow.reason)
  const { nodes, edges } = flow
  const parts = nodes.map(boardPartOfNode)
  const board = deriveBoard(parts, placementsFromSaved(file.placements))
  const { world } = canvasWorld(nodes, edges)
  const ratsnest = computeRatsnest(world, board)
  const state = boardFabStateFromFile(file, () => ratsnest.padBoxes)
  if (state.vScoredSides.length) board.vScoredSides = state.vScoredSides
  if (state.boardProfile) {
    board.profile = state.boardProfile
    board.outline = profileBBox(state.boardProfile)
  }
  const stackup = buildStackup(state.stackup)
  const manual = boardCopper(ratsnest.padBoxes, state.traces, state.vias, stackup.copperLayers)
  const routing = routeBoard(ratsnest, DEFAULT_ROUTE_CLASS, stackup.copperLayers, manual)
  const volts = terminalVoltages(point.world, point.solution)
  const threshold = logicThreshold(point.world)
  const live = threshold === undefined ? undefined : { terminalVoltages: volts, threshold }
  const readings = boardReadings(ratsnest.padBoxes, point.solution, volts, false, undefined)
  const drc = runDrc(board, ratsnest, routing, DEFAULT_ROUTE_CLASS, {
    netCurrents: readings.netCurrents,
    netVolts: readings.netVolts,
    padCurrents: readings.padCurrents,
    copperWeight: stackup.copperWeight,
    boardThicknessMm: stackup.thicknessMm,
  })
  const connectionProblems = [
    ...manual.problems,
    ...simulationPreflight(world)
      .filter((f) => f.code === 'source-shorted')
      .map((f) => f.message),
    ...detectOutputContention(attachInternalCircuits(nodes), edges, live).map((f) => f.message),
  ]
  if (readings.missingCurrent.size || readings.missingVoltage.size)
    connectionProblems.push(
      'The system solve did not cover every wired pad for voltage and current checks.',
    )
  return {
    board,
    parts,
    ratsnest,
    routing,
    drc,
    stackup,
    offBoardPins: offBoardPins(parts, edges, board),
    unplacedParts: unplacedParts(parts, edges, board),
    bomRows: boardBomRows(board, nodes),
    recesses: state.recesses,
    connectionProblems,
    overCurrentEvaluated: readings.missingCurrent.size === 0,
    voltageEvaluated: readings.missingVoltage.size === 0,
  }
}
