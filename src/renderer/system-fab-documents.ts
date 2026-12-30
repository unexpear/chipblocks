import type { ZipEntry } from '../zip-store.ts'
import { type BomRow, buildBomCsv } from './pcb-fab.ts'
import type { AssemblyBoard } from './system-fab.ts'
import {
  type Endpoint,
  endpointKey,
  resolveEndpoint,
  type SystemAnalysis,
  type SystemCable,
  type SystemDesign,
} from './system-model.ts'
import { formatEng } from './units.ts'

// A board's silkscreen is authoritative, even when two instances use the
// same part IDs, connector labels or board names.
function endOfWire(
  design: SystemDesign,
  boards: AssemblyBoard[],
  analysis: SystemAnalysis,
  end: Endpoint,
) {
  const target = resolveEndpoint(design, end)
  const board = boards.find((b) => b.source.id === end.boardId)
  const placement = board?.inputs.board.placements.find((p) => p.partId === target?.pin.partId)
  if (
    !target ||
    !board ||
    !placement ||
    target.pin.footprintId !== placement.footprintId ||
    placement.padMap?.get(target.pin.terminal) !== target.pin.pad
  ) {
    throw new Error('A connector no longer matches a physical pad. Check its pin assignments.')
  }
  const volts = analysis.pinVolts.get(endpointKey(end))
  if (volts === undefined || !Number.isFinite(volts))
    throw new Error(`${board.ref} has an unmeasured connector voltage.`)
  const { connector, pin } = target
  const part = placement.designator ?? placement.partId
  return {
    board: `${board.ref} · ${board.source.name}`,
    connector: `${connector.name} / ${pin.label} (${pin.role})`,
    pad: `${board.ref}.${part} pad ${pin.pad}`,
    fields: [
      board.ref,
      board.source.name,
      connector.name,
      connector.kind,
      pin.label,
      pin.role,
      part,
      pin.pad,
      pin.partId,
      pin.terminal,
      pin.voltageV ?? '',
      pin.maxCurrentA ?? '',
      volts,
    ],
  }
}

export function wireSchedule(
  design: SystemDesign,
  boards: AssemblyBoard[],
  analysis: SystemAnalysis,
) {
  return design.cables.map((cable, i) => {
    const { resistanceOhm, currentA, dropV } = analysis.cables.get(cable.id) ?? {}
    if (
      resistanceOhm === undefined ||
      currentA === undefined ||
      dropV === undefined ||
      ![resistanceOhm, currentA, dropV].every(Number.isFinite)
    )
      throw new Error(`${cable.name} has incomplete cable readings.`)
    return {
      ref: `W${i + 1}`,
      cable,
      reading: { resistanceOhm, currentA, dropV },
      from: endOfWire(design, boards, analysis, cable.from),
      to: endOfWire(design, boards, analysis, cable.to),
    }
  })
}
export type Schedule = ReturnType<typeof wireSchedule>
function spec(c: SystemCable) {
  return `${c.kind} · ${c.gaugeAwg} AWG · ${c.lengthM} m`
}

const singleLine = (s: string) => s.replace(/[\p{Cc}\p{Cs}\uFFFE\uFFFF]/gu, ' ')
function cell(s: string) {
  const line = singleLine(s)
  return /^\s*[=+@-]/.test(line) ? `'${line}` : line
}
function csv(value: number | string) {
  return typeof value === 'string' ? `"${cell(value).replace(/"/g, '""')}"` : String(value)
}

function combinedBom(boards: AssemblyBoard[], wires: Schedule) {
  const parts: BomRow[] = boards.flatMap(({ ref, inputs }) =>
    inputs.bomRows.map((row) => ({
      reference: `${ref}.${singleLine(row.reference)}`,
      definition: cell(row.definition),
      value: cell(row.value),
      footprintId: cell(row.footprintId),
    })),
  )
  for (const { ref, cable } of wires)
    parts.push({ reference: ref, definition: 'Conductor', value: spec(cable), footprintId: '—' })
  return buildBomCsv(parts)
}

function wiringCsv(wires: Schedule) {
  const columns = (side: string) =>
    [
      'Board',
      'Name',
      'Connector',
      'Kind',
      'Pin',
      'Role',
      'Designator',
      'Pad',
      'Part ID',
      'Terminal',
      'Nominal (V)',
      'Pin limit (A)',
      'Measured (V)',
    ].map((k) => `${side} ${k}`)
  const header = [
    'Ref',
    'Cable',
    'Type',
    'AWG',
    'Length (m)',
    ...columns('From'),
    ...columns('To'),
    'Resistance (ohm)',
    'Current (A)',
    'Drop (V)',
  ]
  const rows = wires.map(({ ref, cable, from, to, reading }) =>
    [
      ref,
      cable.name,
      cable.kind,
      cable.gaugeAwg,
      cable.lengthM,
      ...from.fields,
      ...to.fields,
      reading.resistanceOhm,
      reading.currentA,
      reading.dropV,
    ]
      .map(csv)
      .join(','),
  )
  return [header.join(','), ...rows, ''].join('\n')
}

function xml(text: string) {
  return singleLine(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

/** One row per conductor makes every termination unambiguous, even for
 * reversed ribbons or several boards stacked at the same canvas position. */
function wiringSvg(wires: Schedule) {
  const conductor = (wire: Schedule[number]) => `${wire.ref} · ${wire.cable.name}`
  const widthFor = (s: string) => 38 + Array.from(s).length * 11
  let width = 295
  let span = 275
  for (const wire of wires) {
    for (const end of [wire.from, wire.to])
      width = Math.max(width, widthFor(end.board), widthFor(end.connector), widthFor(end.pad))
    span = Math.max(span, widthFor(conductor(wire)), widthFor(spec(wire.cable)))
  }
  const pageWidth = 2 * width + span + 48
  const height = 76 + 94 * wires.length
  const card = (x: number, end: Schedule[number]['from']) => `<g transform="translate(${x} 0)">
 <rect width="${width}" height="76" rx="7" fill="#edf4f6" stroke="#b5cbd1"/>
 <text x="14" y="21" font-weight="bold">${xml(end.board)}</text>
 <text x="14" y="42">${xml(end.connector)}</text>
 <text x="14" y="63" font-family="monospace" fill="#005367">${xml(end.pad)}</text>
 </g>`
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${pageWidth}" height="${height}" viewBox="0 0 ${pageWidth} ${height}" font-family="sans-serif" font-size="14" fill="#132e40">
 <title>ChipBlocks · System wiring</title>
 <rect width="100%" height="100%" fill="white"/>
 <text x="24" y="37" font-size="21" font-weight="bold">System wiring</text>
 <text x="${pageWidth - 24}" y="37" text-anchor="end">From → To · ${wires.length} conductors · logical diagram</text>
 ${wires
   .map(
     (w, i) => `<g transform="translate(24 ${62 + i * 94})">
 ${card(0, w.from)}${card(width + span, w.to)}
 <g transform="translate(${width} 38)" fill="#006f78">
 <path d="M0 0H${span}" stroke="#006f78" stroke-width="3"/><circle r="5"/><circle cx="${span}" r="5"/>
 <text x="${span / 2}" y="-10" text-anchor="middle" font-weight="bold">${xml(conductor(w))}</text>
 <text x="${span / 2}" y="23" text-anchor="middle">${xml(spec(w.cable))}</text>
 </g></g>`,
   )
   .join('\n')}
</svg>\n`
}

export function assemblyDocuments(
  wires: Schedule,
  analysis: SystemAnalysis,
  boards: AssemblyBoard[],
  spiceNotes: string[],
  when: Date,
): ZipEntry[] {
  const ratings = boards.flatMap(({ source }) =>
    source.connectors.flatMap((connector) =>
      connector.pins.filter((pin) =>
        analysis.pinVolts.has(
          endpointKey({ boardId: source.id, connectorId: connector.id, pinId: pin.id }),
        ),
      ),
    ),
  )
  const instructions = [
    'ChipBlocks system assembly',
    '',
    '1. Review validation-report.txt, then open each board ZIP separately.',
    '   Use its own BOM, placement and stack-up for that board. The combined',
    '   bom.csv uses board prefixes and counts each cable conductor once.',
    ...boards.map(
      ({ source, ref }) =>
        `   ${ref}  ${singleLine(source.name)}  rev ${source.revision}  boards/${ref}.zip`,
    ),
    '',
    '2. With power disconnected, label each conductor and connect the listed pads.',
    '   Match the physical pad numbers to wiring.csv and wiring.svg. Check pin 1',
    '   from the mating face. Cable lengths are per conductor.',
    ...wires.map(
      ({ ref, cable, from, to }) =>
        `   ${ref}  ${singleLine(cable.name)}  ${spec(cable)}  ${singleLine(from.pad)} → ${singleLine(to.pad)}`,
    ),
    '',
    '3. Check continuity, isolation and polarity against wiring.csv.',
    '   A load header modeled as a power source in a standalone circuit is',
    '   an input here. Do not connect a second supply to that header.',
    '   Review actual component, cable and contact ratings before applying power.',
    '',
  ]
  const reports = [
    'ChipBlocks system validation report',
    `Generated ${when.toISOString()}`,
    'STATUS: PASS',
    '',
    'Manufacturing checks using assembled DC currents and voltages',
    ...boards.map(({ ref, source, inputs }) => {
      const watts = analysis.supplyWatts.get(source.id)
      const power =
        watts === undefined ? '' : ` · net source power ${formatEng(watts, 'W', { signed: true })}`
      const count = inputs.bomRows.length
      return `${ref}  ${singleLine(source.name)}  rev ${source.revision} · ${count} placement${count === 1 ? '' : 's'} · PASS${power}`
    }),
    '',
    'Declared pin limits',
    `${ratings.filter((p) => p.maxCurrentA !== undefined).length} of ${ratings.length} wired pins have a current limit.`,
    `${ratings.filter((p) => p.voltageV !== undefined).length} of ${ratings.length} wired pins have a nominal voltage.`,
    'Blank ratings in wiring.csv were not checked.',
    '',
    'DC cable readings',
    'Signs follow the From → To direction in wiring.csv. Drop equals V(from) − V(to).',
    ...wires.map(
      ({ ref, cable, reading }) =>
        `${ref}  ${singleLine(cable.name)}  ${formatEng(reading.resistanceOhm, 'Ω')}  ${formatEng(reading.currentA, 'A', { signed: true })}  ${formatEng(reading.dropV, 'V', { signed: true })}`,
    ),
    '',
    `System warnings (${analysis.diagnostics.length})`,
    ...analysis.diagnostics.map((d) => `  [${singleLine(d.code)}] ${singleLine(d.message)}`),
    '',
    ...(spiceNotes.length ? [...spiceNotes.map(singleLine), ''] : []),
    'Scope',
    'This DC operating point does not check transient behavior, cable heating,',
    'contact resistance, mechanical fit or real connector ratings.',
    'Check each board report for package caveats and SPICE omissions.',
    'A board netlist describes its standalone schematic. The system analysis',
    'treats externally supplied power headers as loads.',
    '',
  ]
  const encoder = new TextEncoder()
  return [
    { name: 'assembly.txt', data: encoder.encode(instructions.join('\n')) },
    { name: 'bom.csv', data: encoder.encode(combinedBom(boards, wires)) },
    { name: 'wiring.csv', data: encoder.encode(wiringCsv(wires)) },
    { name: 'wiring.svg', data: encoder.encode(wiringSvg(wires)) },
    { name: 'validation-report.txt', data: encoder.encode(reports.join('\n')) },
  ]
}
