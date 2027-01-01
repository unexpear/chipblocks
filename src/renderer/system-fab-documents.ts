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
    const { resistanceOhm, currentA, dropV, lossW, riseC } = analysis.cables.get(cable.id) ?? {}
    if (
      resistanceOhm === undefined ||
      currentA === undefined ||
      dropV === undefined ||
      lossW === undefined ||
      ![resistanceOhm, currentA, dropV, lossW].every(Number.isFinite) ||
      (cable.thermalCPerW !== undefined && !Number.isFinite(riseC))
    )
      throw new Error(`${cable.name} has incomplete cable readings.`)
    return {
      ref: `W${i + 1}`,
      cable,
      reading: { resistanceOhm, currentA, dropV, lossW, riseC },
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

function cutList(wires: Schedule) {
  const header = [
    'Ref',
    'Cable',
    'Type',
    'Copper AWG',
    'Cut length per lead (m)',
    'From',
    'To',
    'Contacts total (ohm)',
    'Limit (A)',
    'Series L (H)',
    'To-end C (F)',
    'Return for C',
    'Thermal resistance (deg C/W)',
    'DC loss (W)',
    'DC rise (deg C)',
  ]
  const names = new Map(wires.map((w) => [w.cable.id, w.ref]))
  const rows = wires.map(({ ref, cable, from, to, reading }) =>
    [
      ref,
      cable.name,
      cable.kind,
      cable.gaugeAwg,
      cable.lengthM,
      from.pad,
      to.pad,
      cable.contactOhm ?? '',
      cable.maxCurrentA ?? '',
      cable.inductanceH ?? '',
      cable.capacitanceF ?? '',
      cable.capacitanceF && cable.capacitanceReturnId
        ? (names.get(cable.capacitanceReturnId) ?? '')
        : '',
      cable.thermalCPerW ?? '',
      reading.lossW,
      reading.riseC ?? '',
    ]
      .map(csv)
      .join(','),
  )
  return [header.join(','), ...rows, ''].join('\n')
}

function connectorPins(boards: AssemblyBoard[], wires: Schedule, analysis: SystemAnalysis) {
  const header = [
    'Board',
    'Revision',
    'Connector',
    'Kind',
    'Family',
    'Pitch (mm)',
    'Pin order',
    'Label',
    'Role',
    'Required',
    'Domain',
    'Designator',
    'Pad',
    'Terminal',
    'Conductors',
    'Nominal (V)',
    'Limit (A)',
    'DC reference board',
    'DC reading (V)',
  ]
  const rows: string[] = []
  const leads = new Map<string, string[]>()
  for (const { ref, cable } of wires)
    for (const end of [cable.from, cable.to]) {
      const key = endpointKey(end)
      leads.set(key, [...(leads.get(key) ?? []), ref])
    }
  for (const { ref, source, inputs } of boards) {
    const reference = boards.find((b) => b.source.id === analysis.domains?.get(source.id))
    const placements = new Map(
      inputs.board.placements.map((p) => [p.partId, p.designator ?? p.partId]),
    )
    for (const connector of source.connectors)
      for (const [i, pin] of connector.pins.entries()) {
        const key = endpointKey({ boardId: source.id, connectorId: connector.id, pinId: pin.id })
        rows.push(
          [
            ref,
            source.revision,
            connector.name,
            connector.kind,
            connector.family ?? '',
            connector.pitchMm ?? '',
            i + 1,
            pin.label,
            pin.role,
            pin.required ? 'Yes' : 'No',
            pin.domain ?? '',
            placements.get(pin.partId) ?? pin.partId,
            pin.pad,
            pin.terminal,
            leads.get(key)?.join(' ') ?? '',
            pin.voltageV ?? '',
            pin.maxCurrentA ?? '',
            reference?.ref ?? '',
            analysis.pinVolts.get(key) ?? '',
          ]
            .map(csv)
            .join(','),
        )
      }
  }
  return [header.join(','), ...rows, ''].join('\n')
}

function externalDevices(boards: AssemblyBoard[]) {
  return boards.flatMap(({ ref, inputs }) =>
    inputs.bomRows.flatMap((row) => {
      if (row.footprintId !== 'PinHeader_1x02_P2.54mm_Vertical') return []
      const name = `${ref}.${singleLine(row.reference)}`
      if (row.definition === 'dc_motor')
        return [`   ${name}  Wire the external DC motor to the two-pin header. Pin 1 is motor +.`]
      if (row.definition === 'switch_spst_toggle')
        return [
          `   ${name}  Wire the external toggle switch to the two-pin header. Pin 1 is the switch input.`,
        ]
      return []
    }),
  )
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
  design: SystemDesign,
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
  const connectors = boards.flatMap((b) => b.source.connectors)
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
    ...externalDevices(boards),
    '',
    '2. Check assembly-fit.txt before mounting boards. Verify actual cable paths,',
    '   service slack and termination allowances against cut-list.csv before cutting.',
    '   Each row is one conductor. No extra length is added for stripping or slack.',
    '',
    '3. With power disconnected, label each conductor and connect the listed pads.',
    '   Match physical pad numbers to wiring.csv and wiring.svg. Check pin 1',
    '   from the mating face. Pin order in connector-pins.csv follows the editor.',
    '   Use the Pad column for the actual footprint contact.',
    ...wires.map(
      ({ ref, cable, from, to }) =>
        `   ${ref}  ${singleLine(cable.name)}  ${spec(cable)}  ${singleLine(from.pad)} → ${singleLine(to.pad)}`,
    ),
    '',
    '4. Check continuity, isolation and polarity against wiring.csv.',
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
    `${connectors.filter((c) => c.family).length} of ${connectors.length} connectors declare a family.`,
    `${connectors.filter((c) => c.pitchMm).length} of ${connectors.length} connectors declare a pitch.`,
    'Family and pitch checks require declarations at both ends and exclude bare terminals.',
    'Connector names describe pad groups. Verify mating parts and actual header orientation.',
    'Use the DC reference board column in connector-pins.csv for each voltage.',
    'Only compare voltages within the same reference group.',
    '',
    'DC cable readings',
    'Signs follow the From → To direction in wiring.csv. Drop equals V(from) − V(to).',
    ...wires.map(
      ({ ref, cable, reading }) =>
        `${ref}  ${singleLine(cable.name)}  ${formatEng(reading.resistanceOhm, 'Ω')}  ${formatEng(reading.currentA, 'A', { signed: true })}  ${formatEng(reading.dropV, 'V', { signed: true })}`,
    ),
    '',
    'Cable model coverage',
    `${wires.filter((w) => w.cable.maxCurrentA !== undefined).length} of ${wires.length} conductors have a current limit.`,
    `${wires.filter((w) => w.cable.contactOhm !== undefined).length} of ${wires.length} include declared contact resistance.`,
    `${wires.filter((w) => w.cable.thermalCPerW !== undefined).length} of ${wires.length} include estimated DC temperature rise.`,
    'See cut-list.csv for losses including declared contacts. Copper uses 20 °C resistivity.',
    'Rise uses the supplied thermal resistance for the whole lead. No thermal feedback.',
    'Blank cable values omit the corresponding effect or limit check.',
    '',
    `System warnings (${analysis.diagnostics.length})`,
    ...analysis.diagnostics.map((d) => `  [${singleLine(d.code)}] ${singleLine(d.message)}`),
    '',
    ...(spiceNotes.length ? [...spiceNotes.map(singleLine), ''] : []),
    'Scope',
    'The DC operating point alone does not verify transient behavior or real ratings.',
    design.assembly
      ? 'See assembly-fit.txt for layout checks and their limits.'
      : 'No saved enclosure layout. Mechanical fit remains unverified.',
    design.scenarios?.length
      ? 'See system-tests.txt for simulated scenarios, checks and omissions.'
      : 'No system scenarios saved. Transient behavior remains unverified.',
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
    { name: 'cut-list.csv', data: encoder.encode(cutList(wires)) },
    { name: 'connector-pins.csv', data: encoder.encode(connectorPins(boards, wires, analysis)) },
    { name: 'validation-report.txt', data: encoder.encode(reports.join('\n')) },
  ]
}
