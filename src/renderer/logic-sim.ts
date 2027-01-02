import type { World } from '../cross-fk-validator.ts'
import { terminalKey } from '../runtime-contracts.ts'
import { declaredPortDirection, resolvedBlockPort } from './block-contracts.ts'
import {
  type BlockData,
  type BlockPort,
  type CanvasEdgeLike,
  type CanvasNodeLike,
  flattenBlocks,
} from './blocks.ts'
import {
  AND_BLOCK,
  BUFFER_BLOCK,
  INVERTER_BLOCK,
  NAND2_BLOCK,
  NOR2_BLOCK,
  OR_BLOCK,
  XNOR_BLOCK,
  XOR_BLOCK,
} from './builtin-blocks.ts'
import type { Parameters } from './part-defaults.ts'

/**
 * Logic-level simulator — the FAST path for digital blocks. The DC solver is honest but slow at
 * scale: a 7-segment decoder is ~650 transistors → ~60 s. This sidesteps that by flattening a design
 * only down to its logic GATES (whose boolean functions are known) and evaluating them as 0s and 1s;
 * the same decoder resolves in well under a millisecond. The transistor solver still owns analog parts
 * and the silicon you see when you DESCEND into a gate — this owns "what does this pile of gates
 * compute". It is the enabler for chip-scale digital (decoders, counters, eventually CPUs / MCUs).
 *
 * Today: combinational logic (gates feeding gates, driven by HIGH/LOW sources + ground). Sequential
 * state (clocked flip-flops, registers) is the next layer; a feedback loop that never settles is
 * reported via `settled: false` rather than looping forever.
 */

type LogicSpec = { inputs: string[]; outputs: string[]; fn: (inputs: boolean[]) => boolean[] }

/**
 * Boolean rules keyed by the canonical gate circuit. Everything richer (adders, the
 * calculator, the decoder) is BUILT from these, so the flatten stops here and the network stays
 * small — a calculator is ~24 gates, a decoder ~108, both instant to evaluate.
 */
export const LOGIC_PRIMITIVES: Record<string, LogicSpec> = {
  NOT: { inputs: ['in'], outputs: ['out'], fn: ([a]) => [a !== true] },
  Buffer: { inputs: ['in'], outputs: ['out'], fn: ([a]) => [a === true] },
  AND: { inputs: ['a', 'b'], outputs: ['out'], fn: ([a, b]) => [a === true && b === true] },
  OR: { inputs: ['a', 'b'], outputs: ['out'], fn: ([a, b]) => [a === true || b === true] },
  NAND: { inputs: ['a', 'b'], outputs: ['out'], fn: ([a, b]) => [!(a === true && b === true)] },
  NOR: { inputs: ['a', 'b'], outputs: ['out'], fn: ([a, b]) => [!(a === true || b === true)] },
  XOR: { inputs: ['a', 'b'], outputs: ['out'], fn: ([a, b]) => [(a === true) !== (b === true)] },
  XNOR: { inputs: ['a', 'b'], outputs: ['out'], fn: ([a, b]) => [(a === true) === (b === true)] },
}

const primitives = [
  INVERTER_BLOCK,
  BUFFER_BLOCK,
  AND_BLOCK,
  OR_BLOCK,
  NAND2_BLOCK,
  NOR2_BLOCK,
  XOR_BLOCK,
  XNOR_BLOCK,
]

// Editing the name, layout or order of the external pins does not change what circuit they expose.
// Validate the connections too, including the contents of composed cells such as AND (NAND + NOT).
function sameGate(block: BlockData, gate: BlockData): boolean {
  if (block === gate) return true
  if (
    block.nodes.length !== gate.nodes.length ||
    block.edges.length !== gate.edges.length ||
    block.ports.length !== gate.ports.length
  )
    return false
  // Cloning namespaces the internal IDs. Compare every connection using the
  // correspondence between the template nodes and this instance's nodes.
  const localId = new Map<string, string>()
  return (
    block.nodes.every((node, i) => {
      const ref = gate.nodes[i]
      if (!ref) return false
      localId.set(ref.id, node.id)
      return (
        node.definition === ref.definition &&
        (ref.block ? node.block && sameGate(node.block, ref.block) : !node.block)
      )
    }) &&
    block.edges.every((wire, i) => {
      const ref = gate.edges[i]
      return (
        ref &&
        wire.source === localId.get(ref.source) &&
        wire.sourceHandle === ref.sourceHandle &&
        wire.target === localId.get(ref.target) &&
        wire.targetHandle === ref.targetHandle
      )
    }) &&
    gate.ports.every((pin) =>
      block.ports.some(
        (p) =>
          p.id === pin.id &&
          p.inner.nodeId === localId.get(pin.inner.nodeId) &&
          p.inner.handleId === pin.inner.handleId,
      ),
    )
  )
}

export function logicGateName(block: BlockData): string | undefined {
  return primitives.find((gate) => sameGate(block, gate))?.name
}

export function isLogicGate(block: BlockData): boolean {
  return logicGateName(block) !== undefined
}

const LOGIC_PASSIVE_DEFS = new Set([
  'ground',
  'power_source',
  'junction',
  'switch_spst_toggle',
  'switch_spst_momentary',
  'switch_spdt',
])

/** Check the current hierarchy, including transistor choices inside an otherwise digital cell.
 * Limit memoization to this traversal so editing a block cannot leave a stale decision. */
export function blockIsLogicCompatible(block: BlockData): boolean {
  const visited = new Set<BlockData>()
  let sawGate = false
  function visit(current: BlockData, inGate: boolean): boolean {
    if (visited.has(current)) return true
    visited.add(current)
    const gate = inGate || isLogicGate(current)
    if (gate) sawGate = true
    return current.nodes.every((node) => {
      if (node.fidelity === 'transistor') return false
      if (node.block) return visit(node.block, gate)
      return gate || LOGIC_PASSIVE_DEFS.has(node.definition)
    })
  }
  return visit(block, false) && sawGate
}

export type LogicResult = {
  /** The boolean a node's terminal (or a top-level block port) settled to — undefined if undriven. */
  value: (nodeId: string, handle: string) => boolean | undefined
  /** False if a feedback loop never reached a steady state (an oscillator / ring). */
  settled: boolean
  /** How many gate-sweeps this settle took. With topo-ordered gates, pure combinational logic settles in 1;
   *  a higher count means deeper feedback / a longer logic path was exercised — the run-trace's slow-cycle
   *  signal. Diagnostic only; nothing about the settled result depends on it. */
  sweeps: number
}

/** A power source reads as logic HIGH if it sits at least at the CMOS half-rail (2.5 V of a 5 V part). */
function sourceIsHigh(params: Parameters | undefined): boolean {
  const nv = (params as { nominal_voltage?: { value?: { amount?: number } } } | undefined)
    ?.nominal_voltage
  return (nv?.value?.amount ?? 0) >= 2.5
}

/**
 * A canvas compiled to a reusable logic circuit — the expensive part (flattenBlocks over the whole
 * block hierarchy + the union-find net resolution + the resolved gate list) done ONCE. stepLogic then
 * re-runs only the cheap sweep with fresh source levels, so a clocked block driven over many cycles
 * (the calculator's ×/÷ sequencer) doesn't re-flatten ~9000 gates every clock.
 */
export type CompiledLogic = {
  gates: { fn: LogicSpec['fn']; ins: string[]; out: string }[]
  /** Fixed-net seeds in node order. `nodeId` present ⇒ an overridable power-source positive net
   *  (`high` is its compile-time level); absent ⇒ a hard-fixed net (ground ref / source negative). */
  seeds: { net: string; high: boolean; nodeId?: string }[]
  /** Resolve a top-level (nodeId, handle) to its net — for reading outputs back. */
  portNet: (nodeId: string, handle: string) => string
  /** One output net per feedback cycle (a latch's cut point) — the nets to kick to a start value at cold
   *  power-up. One per independent cycle, so kicking them together matches kicking one flip-flop at a time. */
  cutNets: string[]
  /** Open inputs have neither a fixed driver nor a gate. A prior step cannot drive them. */
  floatingInputs?: ReadonlySet<string>
}

/** Flatten + net-resolve a canvas once (see CompiledLogic). The heavy work; pair with stepLogic. */
export function compileLogic(nodes: CanvasNodeLike[], edges: CanvasEdgeLike[]): CompiledLogic {
  const flat = flattenBlocks(nodes, edges, isLogicGate)

  // Union-find over terminals → nets (which terminals are wired together).
  const parent = new Map<string, string>()
  const key = (n: string, h: string) => `${n}${String.fromCharCode(0)}${h}`
  const find = (x: string): string => {
    let root = x
    for (;;) {
      const p = parent.get(root)
      if (p === undefined || p === root) break
      root = p
    }
    let cur = x
    while (cur !== root) {
      const p = parent.get(cur) ?? cur
      parent.set(cur, root)
      cur = p
    }
    return root
  }
  const ensure = (k: string) => {
    if (!parent.has(k)) parent.set(k, k)
    return k
  }
  const union = (a: string, b: string) => parent.set(find(ensure(a)), find(ensure(b)))
  for (const e of flat.edges) {
    union(key(e.source, e.sourceHandle ?? ''), key(e.target, e.targetHandle ?? ''))
  }
  // A CLOSED switch CONDUCTS — union its two terminals so a logic level passes across it (an OPEN switch
  // leaves them on separate nets, an open circuit). Same closed-state rule as dc-solver's switchIsClosed
  // (`state` !== 'open'). This is what lets a real-switch keypad drive logic inputs.
  for (const node of flat.nodes) {
    const def = node.data.definition
    // An SPDT selects which throw its common pole conducts to (throw_a default, throw_b when flipped) —
    // same rule as dc-solver's stampSpdt. Wire throw_a→V+ and throw_b→GND and the common carries a
    // DEFINED 1 or 0, never a floating input (what an open SPST would leave). This is the clean logic
    // input: flip the switch to pick the level.
    if (def === 'switch_spdt') {
      const position = (node.data.parameters as Record<string, { value?: unknown }> | undefined)
        ?.position?.value
      union(key(node.id, 'common'), key(node.id, position === 'throw_b' ? 'throw_b' : 'throw_a'))
      continue
    }
    if (def !== 'switch_spst_toggle' && def !== 'switch_spst_momentary') continue
    const stateVal = (node.data.parameters as Record<string, { value?: unknown }> | undefined)
      ?.state?.value
    if (stateVal !== 'open') union(key(node.id, 'terminal_in'), key(node.id, 'terminal_out'))
  }
  const netOf = (n: string, h: string) => find(ensure(key(n, h)))

  // Driven-net seeds (sources / ground) + the gate list — built in node order so a step re-seeds them
  // in exactly the order the original single-shot solve did.
  const seeds: CompiledLogic['seeds'] = []
  const gates: CompiledLogic['gates'] = []
  for (const node of flat.nodes) {
    const block = node.data.block
    const name = block && logicGateName(block)
    if (name) {
      const spec = LOGIC_PRIMITIVES[name]
      const outPort = spec?.outputs[0]
      if (!spec || outPort === undefined) continue
      gates.push({
        fn: spec.fn,
        ins: spec.inputs.map((p) => netOf(node.id, p)),
        out: netOf(node.id, outPort),
      })
      continue
    }
    if (node.data.definition === 'ground') {
      seeds.push({ net: netOf(node.id, 'reference_terminal'), high: false })
    } else if (node.data.definition === 'power_source') {
      seeds.push({
        net: netOf(node.id, 'terminal_positive'),
        high: sourceIsHigh(node.data.parameters),
        nodeId: node.id,
      })
      seeds.push({ net: netOf(node.id, 'terminal_negative'), high: false })
    }
  }
  const portNet = (nodeId: string, handle: string): string => {
    const target = flat.portTarget.get(terminalKey(nodeId, handle))
    return target ? netOf(target.nodeId, target.handleId) : netOf(nodeId, handle)
  }

  // Order the gates topologically — each placed AFTER the gates that drive its inputs — so stepLogic's sweep
  // settles the combinational logic in a single pass. The old node-order list needed one sweep per logic
  // level (a deep adder/multiplier tree = tens of sweeps over every gate). Feedback-cycle gates (a latch's
  // cross-coupled pair) can't be ordered, so they're appended and left to the residual sweeps. This is purely
  // a re-ordering: stepLogic still iterates to the same fixed point, so every result is bit-for-bit unchanged.
  const producer = new Map<string, number>()
  gates.forEach((g, i) => {
    producer.set(g.out, i)
  })
  const driven = new Set(seeds.map((seed) => seed.net))
  const floatingInputs = new Set<string>()
  const indeg = new Array<number>(gates.length).fill(0)
  const consumers: number[][] = gates.map(() => [])
  gates.forEach((g, i) => {
    for (const net of g.ins) {
      const p = producer.get(net)
      if (p === undefined && !driven.has(net)) floatingInputs.add(net)
      if (p !== undefined) {
        indeg[i] = (indeg[i] as number) + 1
        ;(consumers[p] as number[]).push(i)
      }
    }
  })
  const ordered: CompiledLogic['gates'] = []
  const cutNets: string[] = []
  const placed = new Array<boolean>(gates.length).fill(false)
  const queue: number[] = []
  for (let i = 0; i < gates.length; i++) if (indeg[i] === 0) queue.push(i)
  let head = 0
  while (ordered.length < gates.length) {
    if (head >= queue.length) {
      // A feedback cycle stalled Kahn's. Almost all logic reads flip-flop outputs, and a flop is a small
      // cross-coupled cycle, so leaving cycles for last would strand everything downstream of a flop. Instead
      // CUT one feedback edge: force-place the unplaced gate with the fewest still-unresolved inputs (its
      // feedback input reads last cycle's value from `state`, so its consumers can safely order after it).
      // That gate is this cycle's cut point — record its output as a cold-start kick target.
      let best = -1
      for (let i = 0; i < gates.length; i++)
        if (!placed[i] && (best < 0 || (indeg[i] as number) < (indeg[best] as number))) best = i
      if (best < 0) break
      indeg[best] = 0
      queue.push(best)
      cutNets.push((gates[best] as CompiledLogic['gates'][number]).out)
    }
    const i = queue[head++] as number
    if (placed[i]) continue
    placed[i] = true
    ordered.push(gates[i] as CompiledLogic['gates'][number])
    for (const c of consumers[i] as number[]) {
      indeg[c] = (indeg[c] as number) - 1
      if (indeg[c] === 0) queue.push(c)
    }
  }

  return { gates: ordered, seeds, portNet, cutNets, floatingInputs }
}

/**
 * Run one settle of a compiled circuit. `sourceOverrides` (nodeId → level) overrides specific power
 * sources for THIS step (e.g. the clock + the pressed key); omitted sources keep their compile-time
 * level. `state` is the persistent flip-flop memory (seeded, then written back). Identical semantics to
 * simulateLogic — which is exactly compileLogic + one stepLogic with no overrides.
 */
export function stepLogic(
  compiled: CompiledLogic,
  sourceOverrides?: Map<string, boolean>,
  state?: Map<string, boolean>,
): LogicResult {
  // Re-seed the driven nets FRESH each step (a released key reads 0, never its old held value); a
  // source-driven net always wins over stored state.
  const fixed = new Map<string, boolean>()
  for (const s of compiled.seeds) {
    fixed.set(s.net, s.nodeId !== undefined ? (sourceOverrides?.get(s.nodeId) ?? s.high) : s.high)
  }

  // Sweep the gates until nothing changes: combinational logic settles in ≤ depth sweeps; a feedback
  // loop either settles or trips the cap (→ settled=false) instead of spinning forever.
  const value = new Map(fixed)
  // Sequential seed: give feedback nets their held bit (a latch can't start without one); a source-driven
  // (fixed) net always wins, so real inputs still override the stored state.
  const unknown = new Set(compiled.floatingInputs)
  if (state) {
    for (const [net, bit] of state) if (!value.has(net) && !unknown.has(net)) value.set(net, bit)
  }
  let settled = true
  let sweeps = 0
  const gates = compiled.gates
  const maxSweeps = gates.length * 2 + 2
  for (let sweep = 0; ; sweep++) {
    let changed = false
    for (const g of gates) {
      const missing = g.ins.some((net) => !value.has(net))
      if (missing && !g.ins.some((net) => unknown.has(net))) continue
      const bits = g.ins.map((net) => value.get(net) === true)
      const out = g.fn(bits)[0] === true
      if (missing) {
        // An open gate input can still give a definite result, e.g. NAND(0, X) is high.
        // Require the same answer for both possible levels of the single missing input.
        const absent = g.ins.filter((net) => !value.has(net))
        if (absent.length !== 1 || g.fn(g.ins.map((net) => value.get(net) ?? true))[0] !== out) {
          if (value.delete(g.out) || !unknown.has(g.out)) changed = true
          unknown.add(g.out)
          continue
        }
      }
      unknown.delete(g.out)
      if (value.get(g.out) !== out) {
        value.set(g.out, out)
        changed = true
      }
    }
    if (!changed) {
      // Settled — unless a feedback loop never started (its output is still undriven, with no held state to
      // seed it). Kick each cycle's cut net to 0 (a real latch powers up to SOME state); they're one per
      // independent cycle, so kicking them together settles to the same state as kicking one flip-flop at a
      // time. Open input paths must remain unknown, even when they feed a feedback cycle.
      let anyStuck = false
      for (const net of compiled.cutNets)
        if (!value.has(net) && !unknown.has(net)) {
          value.set(net, false)
          anyStuck = true
        }
      if (!anyStuck) {
        sweeps = sweep
        break
      }
    }
    if (sweep >= maxSweeps) {
      sweeps = sweep
      settled = false
      break
    }
  }

  // Persist the settled bits so the next solve holds this state (the memory in a latch / flip-flop).
  if (state) {
    for (const net of unknown) state.delete(net)
    for (const [net, bit] of value) state.set(net, bit)
  }

  return {
    settled,
    sweeps,
    value: (nodeId, handle) => value.get(compiled.portNet(nodeId, handle)),
  }
}

/**
 * A VALUE snapshot of every field compileLogic reads — the change-detector behind simulateLogic's reuse of
 * a compiled netlist. `shape` is everything the NETLIST depends on: each node's id and definition, each
 * block's inner nodes/wires/ports (a matched gate is a leaf represented by its canonical circuit), and each switch's position, which decides whether its two terminals are one net.
 *
 * Source LEVELS are deliberately not in `shape`. A clocked run toggles a source's voltage every half-clock
 * and changes nothing about the netlist, so baking the level into the key would miss the cache on the exact
 * workload the cache exists for; they are collected separately, keyed by the flattened node id the seed will
 * carry, and re-applied to the reused netlist.
 *
 * Every entry is a STRING, copied out of the canvas at the moment of the call — never a reference into it.
 * That is what makes staleness impossible: a caller that mutates its nodes, edges, or block contents in
 * place changes nothing in the snapshot already taken, so the next call's snapshot differs and recompiles.
 * The one obligation is that this function and compileLogic read the same fields; anything compileLogic
 * starts reading has to be added here in the same commit.
 */
type CanvasSnapshot = { shape: (string | undefined)[]; sourceHigh: Map<string, boolean> }

function snapshotCanvas(nodes: CanvasNodeLike[], edges: CanvasEdgeLike[]): CanvasSnapshot {
  const shape: (string | undefined)[] = []
  const sourceHigh = new Map<string, boolean>()
  const addEdges = (
    list: {
      source: string
      sourceHandle?: string | null
      target: string
      targetHandle?: string | null
    }[],
  ): void => {
    for (const e of list)
      shape.push(e.source, e.sourceHandle ?? undefined, e.target, e.targetHandle ?? undefined)
  }
  const addNode = (
    id: string,
    definition: string,
    parameters: Parameters | undefined,
    block: BlockData | undefined,
    prefix: string,
  ): void => {
    shape.push(id, definition)
    if (block !== undefined) {
      const gate = logicGateName(block)
      if (gate) {
        shape.push(gate)
        return
      }
      // The braces keep two differently-nested designs from flattening to the same token run.
      shape.push('{')
      const inner = `${prefix}${id}.`
      for (const n of block.nodes) addNode(n.id, n.definition, n.parameters, n.block, inner)
      addEdges(block.edges)
      for (const p of block.ports) shape.push(p.id, p.inner.nodeId, p.inner.handleId)
      shape.push('}')
      return
    }
    if (definition === 'power_source') {
      sourceHigh.set(`${prefix}${id}`, sourceIsHigh(parameters))
      return
    }
    const values = parameters as Record<string, { value?: unknown }> | undefined
    if (definition === 'switch_spdt') shape.push(String(values?.position?.value))
    else if (definition === 'switch_spst_toggle' || definition === 'switch_spst_momentary')
      shape.push(String(values?.state?.value))
  }
  for (const node of nodes)
    addNode(node.id, node.data.definition, node.data.parameters, node.data.block, '')
  addEdges(edges)
  return { shape, sourceHigh }
}

function shapesMatch(a: (string | undefined)[], b: (string | undefined)[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

/** The reused netlist with each power source's CURRENT level — the netlist is shared, the seeds are not. */
function withSourceLevels(
  compiled: CompiledLogic,
  sourceHigh: Map<string, boolean>,
): CompiledLogic {
  return {
    ...compiled,
    seeds: compiled.seeds.map((seed) =>
      seed.nodeId === undefined
        ? seed
        : { ...seed, high: sourceHigh.get(seed.nodeId) ?? seed.high },
    ),
  }
}

let lastCompiled: { shape: (string | undefined)[]; compiled: CompiledLogic } | undefined

/**
 * Evaluate a canvas of digital blocks as 0/1 logic. Flattens to gates (not transistors), discovers the
 * nets, seeds the ones driven by sources/ground, then sweeps the gates until everything settles —
 * compileLogic + one stepLogic. `state` makes it sequential (a held net→bit map the caller persists).
 *
 * The netlist is COMPILED ONCE per distinct design. Clocking a circuit means calling this once per
 * half-clock with nothing changed but a source level, and re-flattening the whole design every one of those
 * calls used to dominate the run. Measured on a die-derived Intel 8080 with its ROM and RAM — 14,171 gates
 * after flattening — running 300 clocks of its test program, both paths timed in one process:
 *
 *     before   simulateLogic 547.47 ms/clock   compileLogic-once + stepLogic 26.59 ms/clock   (20.6x)
 *     after    simulateLogic  42.56 ms/clock   compileLogic-once + stepLogic 31.41 ms/clock   (1.4x)
 *
 * The remaining gap is the snapshot itself, which is far cheaper than the compile it replaces. The 600
 * half-clock bus samples hash identically across all four of those runs, so nothing about the answers moved.
 */
export function simulateLogic(
  nodes: CanvasNodeLike[],
  edges: CanvasEdgeLike[],
  state?: Map<string, boolean>,
): LogicResult {
  const snapshot = snapshotCanvas(nodes, edges)
  const cached = lastCompiled
  if (cached !== undefined && shapesMatch(cached.shape, snapshot.shape))
    return stepLogic(withSourceLevels(cached.compiled, snapshot.sourceHigh), undefined, state)
  const compiled = compileLogic(nodes, edges)
  lastCompiled = { shape: snapshot.shape, compiled }
  return stepLogic(compiled, undefined, state)
}

/**
 * A node-voltage seed for the DC solver, computed from the fast logic-sim — the lever that lets
 * digital circuits solve at full real-transistor fidelity AND fast. Each logic gate's pins (inputs,
 * output, supply rails) are pinned to their digital level (0 or Vdd), so the Newton solver starts AT
 * the operating point and converges in a few steps instead of grinding through the gmin / source-
 * stepping retries that dominate at scale (a cold ~650-MOSFET decoder is thousands of solves; the same
 * circuit cost 14 s to subtract vs 3 s to add purely from cold-start convergence).
 *
 * The net mapping: flatten the canvas to gates (the logic-sim's view), then ONE more level to
 * transistors (the solver's view). That second flatten's portTarget maps every gate PORT to the real
 * transistor terminal — and so the world net — the solver knows it by. Returns undefined when the
 * canvas has no gates (nothing digital to seed).
 */
export function digitalSeed(
  nodes: CanvasNodeLike[],
  edges: CanvasEdgeLike[],
  world: World,
  state?: Map<string, boolean>,
): Map<string, number> | undefined {
  const gateFlat = flattenBlocks(nodes, edges, isLogicGate)
  const gates = gateFlat.nodes.filter(
    (node) => node.data.block !== undefined && isLogicGate(node.data.block),
  )
  if (gates.length === 0) return undefined

  const logic = simulateLogic(nodes, edges, state)
  // Vdd: the strongest supply on the canvas (digital logic swings 0..Vdd); default the CMOS-ish 5 V.
  let vdd = 5
  for (const node of nodes) {
    if (node.data.definition !== 'power_source') continue
    const amount = (
      node.data.parameters as { nominal_voltage?: { value?: { amount?: number } } } | undefined
    )?.nominal_voltage?.value?.amount
    if (typeof amount === 'number' && amount > vdd) vdd = amount
  }

  // Flatten the gates one level further (to transistors) so their PORTS land in portTarget, mapping
  // each gate pin to the real terminal — and world net — the solver knows it by.
  const fullFlat = flattenBlocks(gateFlat.nodes, gateFlat.edges)
  const netOf = (nodeId: string, handle: string): string | undefined =>
    world.instances.get(nodeId)?.connects?.find((c) => c.terminal === handle)?.net

  const seed = new Map<string, number>()
  for (const gate of gates) {
    const block = gate.data.block
    if (block === undefined) continue
    for (const port of block.ports) {
      const high = logic.value(gate.id, port.id)
      if (high === undefined) continue
      const target = fullFlat.portTarget.get(terminalKey(gate.id, port.id)) ?? {
        nodeId: gate.id,
        handleId: port.id,
      }
      const net = netOf(target.nodeId, target.handleId)
      if (net !== undefined) seed.set(net, high ? vdd : 0)
    }
  }
  return seed.size > 0 ? seed : undefined
}

/** A block's input→output truth table, GENERATED by running its real circuit — the block's "behaviour",
 *  fully simulated, not hand-written. `rows` is every input combination and the outputs it produced. */
export type TruthTable = {
  inputs: string[]
  outputs: string[]
  rows: { in: boolean[]; out: boolean[] }[]
}

export const POWER_PORT_IDS = new Set(['v_dd', 'vdd', 'vcc', 'gnd', 'vss', 'vee'])
const OUTPUT_PORT_IDS = new Set([
  'out',
  'q',
  'qbar',
  'q_bar',
  'sum',
  's',
  'carry',
  'cout',
  'c_out',
  'carry_out',
  'borrow',
])
export function isOutputPort(port: Pick<BlockPort, 'id' | 'drive' | 'direction'>): boolean {
  const direction = declaredPortDirection(port)
  if (direction === 'input' || port.drive === 'input') return false
  if (direction === 'output' || port.drive) return true
  return OUTPUT_PORT_IDS.has(port.id.toLowerCase())
}

export function logicSignalPorts(block: BlockData): BlockPort[] {
  return block.ports
    .filter((p) => !POWER_PORT_IDS.has(p.id.toLowerCase()))
    .map((p) => resolvedBlockPort(block, p))
}

/**
 * Characterize a COMBINATIONAL block: drive every input combination through the block's REAL circuit
 * (the logic engine, which expands it to its actual gates) and record the outputs. The resulting truth
 * table IS the block's behaviour — exact, because it came from the sim, not a guess. Returns null for a
 * block with no clear inputs/outputs, too many inputs to enumerate (2^n), or logic that never settles
 * (i.e. it has state — sequential blocks can't be a plain input→output table).
 */
export function characterizeBlock(block: BlockData, maxInputs = 12): TruthTable | null {
  if (!blockIsLogicCompatible(block)) return null
  const nonPower = logicSignalPorts(block)
  const outputs = nonPower.filter(isOutputPort).map((p) => p.id)
  const inputs = nonPower.filter((p) => !isOutputPort(p)).map((p) => p.id)
  if (inputs.length === 0 || outputs.length === 0 || inputs.length > maxInputs) return null
  const vddPort = block.ports.find((p) => ['v_dd', 'vdd', 'vcc'].includes(p.id.toLowerCase()))
  const gndPort = block.ports.find((p) => ['gnd', 'vss', 'vee'].includes(p.id.toLowerCase()))
  const supply = (volts: number): Parameters =>
    ({ nominal_voltage: { value: { kind: 'scalar', amount: volts, unit: 'volt' } } }) as Parameters
  const rows: { in: boolean[]; out: boolean[] }[] = []
  for (let combo = 0; combo < 1 << inputs.length; combo++) {
    const inBits = inputs.map((_, i) => ((combo >> i) & 1) === 1)
    const nodes: CanvasNodeLike[] = [
      { id: 'b', position: { x: 0, y: 0 }, data: { definition: 'block', block } },
      { id: 'g', position: { x: 0, y: 0 }, data: { definition: 'ground' } },
      ...inputs.map((_, i) => ({
        id: `s${i}`,
        position: { x: 0, y: 0 },
        data: { definition: 'power_source', parameters: supply(inBits[i] ? 5 : 0) },
      })),
      ...(vddPort
        ? [
            {
              id: 'vd',
              position: { x: 0, y: 0 },
              data: { definition: 'power_source', parameters: supply(5) },
            },
          ]
        : []),
    ]
    const edges: CanvasEdgeLike[] = [
      ...inputs.flatMap((port, i) => [
        {
          id: `e${i}p`,
          source: `s${i}`,
          sourceHandle: 'terminal_positive',
          target: 'b',
          targetHandle: port,
        },
        {
          id: `e${i}n`,
          source: `s${i}`,
          sourceHandle: 'terminal_negative',
          target: 'g',
          targetHandle: 'reference_terminal',
        },
      ]),
      ...(vddPort
        ? [
            {
              id: 'evd',
              source: 'vd',
              sourceHandle: 'terminal_positive',
              target: 'b',
              targetHandle: vddPort.id,
            },
          ]
        : []),
      ...(gndPort
        ? [
            {
              id: 'egn',
              source: 'b',
              sourceHandle: gndPort.id,
              target: 'g',
              targetHandle: 'reference_terminal',
            },
          ]
        : []),
    ]
    const result = simulateLogic(nodes, edges)
    if (!result.settled) return null
    const out: boolean[] = []
    for (const id of outputs) {
      const bit = result.value('b', id)
      if (bit === undefined) return null
      out.push(bit)
    }
    rows.push({ in: inBits, out })
  }
  return { inputs, outputs, rows }
}
