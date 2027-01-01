import { useCallback, useEffect, useRef, useState } from 'react'
import { tooBigFileToDrawReason } from './canvas-capacity.ts'
import { type CircuitFile, deserializeCircuit, systemFile } from './circuit-file.ts'
import {
  listRecentProjects,
  projectNameFromPath,
  type RecentProject,
  recordRecentProject,
  removeRecentProject,
} from './recent-projects.ts'
import { DeviceGlyph } from './symbols.tsx'
import { demoSystem } from './system-demo.ts'
import { motorSystem } from './system-motor-demo.ts'
import { isLight, loadTheme, type ThemeName } from './theme.ts'
import { HelpTip } from './tooltip.tsx'
import { useContentManager } from './use-content-manager.tsx'
import { useShortcuts } from './use-shortcuts.tsx'
import {
  deserializeUserTemplates,
  enqueueTemplateWrite,
  templatesAfterDelete,
  type UserTemplate,
} from './user-templates.ts'
import type { WorkspaceMode } from './workspace.ts'
import './project-browser.css'

/**
 * Project browser (the startup screen) — the front door, modeled on Unreal's project
 * browser. You pick a PURPOSE (the left rail), a TEMPLATE (the middle grid), and for a
 * designable component a DESIGN DEPTH — use it as a black box, or design it from its
 * materials. Create opens the editor seeded for that goal.
 *
 * The "design depth" is recorded now and becomes functional when a part's design view
 * lands (the motor's stator/winding internals are the first); today it sets the intent.
 */

export type ProjectChoice = {
  template: string
  templateName: string
  name: string
  depth: 'block' | 'design'
  /** When set, the tab opens from a SAVED project (this loaded circuit) instead of a template. */
  loaded?: CircuitFile
  /** The .chipblocks file this project was opened from. Only main owns the save destination. */
  path?: string
  tabId?: string
  parentSystem?: string
  /** Which workspace level the editor opens ON (Circuit ▸ Board ▸ Chip). Absent ⇒ Circuit (schematic). */
  initialWorkspace?: WorkspaceMode
}

type Template = {
  id: string
  name: string
  desc: string
  /** A representative part whose symbol is the card thumbnail (none = a blank start). */
  glyph?: string
  /** Designable parts show the use-as-a-block / design-it depth switch (a materials-first preview). */
  designable?: boolean
  /** Component starters offer a Working-demo / Just-the-part switch; create() picks the -demo or -bare flow. */
  variants?: boolean
  includes: string[]
  /** Suggested project name when this template is picked, before the user types their own. */
  defaultName?: string
  /** The workspace level the editor opens ON (Board / Chip start there instead of the schematic). */
  initialWorkspace?: WorkspaceMode
}

const GENERIC_DESIGN: [string, string][] = [
  ['Material', 'from the catalog'],
  ['Geometry', 'your dimensions'],
  ['Terminals', 'derived behaviour'],
]
const GENERIC_BLOCK: [string, string][] = [
  ['Headline values', 'typed'],
  ['Terminals', 'named'],
  ['Behaviour', 'black-box'],
]

type Category = {
  id: string
  label: string
  sub: string
  templates: Template[]
}

const CATEGORIES: Category[] = [
  { id: 'recent', label: 'My Projects', sub: 'Open recent or saved work', templates: [] },
  { id: 'my-templates', label: 'My templates', sub: 'Your saved starters', templates: [] },
  {
    id: 'circuit',
    label: 'Circuit',
    sub: 'Schematic + live sim',
    templates: [
      {
        id: 'blank-circ',
        name: 'Blank circuit',
        desc: 'A clean canvas — drop parts from the palette and wire them up. DC + transient sim live.',
        includes: ['Empty schematic', 'Full parts palette', 'DC + transient sim'],
        defaultName: 'MyCircuit',
      },
      {
        id: 'led-resistor',
        name: 'LED + resistor',
        desc: 'The hello-world: a 5 V source lights an LED through a 150 Ω current-limiting resistor. Wired and lit.',
        glyph: 'led',
        includes: ['5 V source', '150 Ω limit resistor', 'LED (≈ 20 mA)'],
        defaultName: 'MyLED',
      },
      {
        id: 'voltage-divider',
        name: 'Voltage divider',
        desc: 'Two equal 10 kΩ resistors halve a 10 V rail — probe the tap and read 5 V. The most-used building block.',
        glyph: 'resistor',
        includes: ['10 V source', 'R1 = R2 = 10 kΩ', 'Tap at 5 V'],
        defaultName: 'MyDivider',
      },
      {
        id: 'rc-lowpass',
        name: 'RC low-pass filter',
        desc: 'A 1.6 kΩ / 100 nF low-pass — open the Bode panel and read the roll-off at the ≈ 1 kHz corner.',
        glyph: 'capacitor',
        includes: ['AC source', 'R = 1.6 kΩ, C = 100 nF', 'Corner ≈ 1 kHz'],
        defaultName: 'MyFilter',
      },
      {
        id: 'noninv-opamp',
        name: 'Non-inverting amp',
        desc: 'A non-inverting op-amp stage on ±15 V rails, gain = 1 + Rf/Rg = 2 — drive it and scope the output.',
        glyph: 'op_amp',
        includes: ['Op-amp on ±15 V', 'Rf = Rg = 10 kΩ (gain 2)', '1 kHz input tone'],
        defaultName: 'MyAmp',
      },
      {
        id: 'ce-amp',
        name: 'Common-emitter amp',
        desc: 'The classic single-transistor gain stage — divider bias, collector load, bypassed emitter. Biased in the active region (Vc ≈ 5.4 V); drive it and watch it amplify, then clip.',
        glyph: 'transistor_bjt_npn',
        includes: ['NPN + divider bias', 'Rc = 4.7 kΩ, Re = 1 kΩ', 'Bypass + coupling caps'],
        defaultName: 'MyBJTamp',
      },
      {
        id: 'bridge-rectifier',
        name: 'Bridge rectifier',
        desc: 'A full-wave bridge — four diodes + a 470 µF smoothing cap turn 12 V AC into a ≈ 10.6 V DC rail. Run the scope to watch the AC become DC.',
        glyph: 'diode_silicon_rectifier',
        includes: ['4-diode bridge', '470 µF filter cap', '1 kΩ load'],
        defaultName: 'MyPSU',
      },
    ],
  },
  {
    id: 'component',
    label: 'Component',
    sub: 'Design a real part',
    templates: [
      {
        id: 'blank-comp',
        name: 'Blank component',
        desc: 'Start from raw materials and build a part up — or drop a ready part (motor, transformer, relay…) from the palette and open it to design its internals.',
        designable: true,
        includes: ['Empty assembly', 'Materials catalog', 'Derived terminal behaviour'],
        defaultName: 'MyPart',
      },
      {
        id: 'comp-dc-motor',
        name: 'DC motor',
        desc: 'A brushed DC motor — as a demo it runs off a 12 V battery through a switch (watch the current and speed); as a bare part, drop it in to wire and design.',
        glyph: 'dc_motor',
        variants: true,
        includes: [
          'Demo: 12 V + switch → it spins',
          'Bare: the motor alone',
          'Descend to the windings',
        ],
        defaultName: 'MyMotor',
      },
      {
        id: 'comp-ac-motor-3ph',
        name: '3-phase AC motor',
        desc: 'A three-phase induction motor. The demo drives it from a spun three-phase alternator — a generator turning a motor; the bare part drops the motor alone.',
        glyph: 'induction_motor_three_phase',
        variants: true,
        includes: ['Demo: alternator → 3φ motor', 'Bare: the motor alone', 'Rotor / stator model'],
        defaultName: 'My3PhMotor',
      },
      {
        id: 'comp-ac-motor-1ph',
        name: '1-phase AC motor',
        desc: 'A single-phase induction motor. The demo runs it off a 230 V mains AC source; the bare part is the motor on its own.',
        glyph: 'induction_motor_single_phase',
        variants: true,
        includes: ['Demo: 230 V mains → spins', 'Bare: the motor alone', 'Single-phase model'],
        defaultName: 'My1PhMotor',
      },
      {
        id: 'comp-ac-motor-shaded',
        name: 'Shaded-pole motor',
        desc: 'The little self-starting shaded-pole motor (fans, small pumps). The demo runs it on 230 V mains; the bare part is the motor alone.',
        glyph: 'induction_motor_shaded_pole',
        variants: true,
        includes: ['Demo: 230 V mains → spins', 'Bare: the motor alone', 'Shaded-pole starting'],
        defaultName: 'MyShadedMotor',
      },
      {
        id: 'comp-transformer',
        name: 'Transformer',
        desc: 'An iron-core transformer. The demo feeds 12 V AC into the primary and steps it up to a load on the secondary (scope both windings); the bare part is the transformer alone.',
        glyph: 'transformer',
        variants: true,
        includes: [
          'Demo: 12 V AC → stepped up',
          'Bare: the transformer alone',
          'Turns ratio + core',
        ],
        defaultName: 'MyTransformer',
      },
      {
        id: 'comp-relay',
        name: 'Relay',
        desc: 'An electromechanical relay. The demo energizes its 5 V coil through a switch to click a separate 12 V lamp circuit on — the little side controls the big side; the bare part is the relay alone.',
        glyph: 'relay',
        variants: true,
        includes: ['Demo: coil switches a lamp', 'Bare: the relay alone', 'Coil + contacts'],
        defaultName: 'MyRelay',
      },
      {
        id: 'comp-inductor',
        name: 'Inductor',
        desc: 'A coil. The demo closes a switch onto it and the current ramps up on the L/R time constant (scope the ramp); the bare part is the inductor alone.',
        glyph: 'inductor',
        variants: true,
        includes: ['Demo: switch → current ramps', 'Bare: the inductor alone', 'Turns + core'],
        defaultName: 'MyInductor',
      },
      {
        id: 'comp-potentiometer',
        name: 'Potentiometer',
        desc: 'A variable divider. The demo runs its wiper into an LED on a 5 V rail — turn the pot to dim it; the bare part is the potentiometer alone.',
        glyph: 'potentiometer',
        variants: true,
        includes: ['Demo: wiper dims an LED', 'Bare: the pot alone', 'Track + wiper'],
        defaultName: 'MyPot',
      },
      {
        id: 'comp-alternator',
        name: 'Alternator',
        desc: 'A spinning AC generator. The demo turns it at 1800 rpm into a load and generates AC (scope the output); the bare part is the alternator alone.',
        glyph: 'alternator',
        variants: true,
        includes: ['Demo: spun → AC out', 'Bare: the alternator alone', 'Rotor speed → voltage'],
        defaultName: 'MyAlternator',
      },
    ],
  },
  {
    id: 'digital',
    label: 'Digital / logic',
    sub: 'Gates to registers',
    templates: [
      {
        id: 'blank-log',
        name: 'Blank logic',
        desc: 'Build from real transistor gates up — drop gates, flip-flops and registers from the palette. Live truth tables.',
        includes: ['Logic palette', 'Live truth tables', 'From-transistors view'],
        defaultName: 'MyLogic',
      },
      {
        id: 'logic-gates',
        name: 'Logic gates',
        desc: 'AND, OR and XOR of the same two inputs, side by side — flip switch A and B and watch which LEDs light. A gate is just a function of its inputs.',
        glyph: 'logic_and',
        includes: ['Two switch inputs', 'AND · OR · XOR', 'One LED per gate'],
        defaultName: 'MyGates',
      },
      {
        id: 'full-adder',
        name: 'Full adder',
        desc: 'Sum and Carry of A + B + Cin, from two half-adders. Flip the three switches to walk the whole binary carry table — 1 + 1 + 0 lights the Carry LED.',
        glyph: 'logic_full_adder',
        includes: ['Three switch inputs', 'Real gates inside', 'Sum + Carry LEDs'],
        defaultName: 'MyAdder',
      },
      {
        id: 'adder-4bit',
        name: '4-bit adder → display',
        desc: 'Dial two 4-bit numbers on the switches; the sum shows as a hex digit on a 7-segment display and the Carry LED lights past 15. Starts at 3 + 5 = 8.',
        glyph: 'logic_adder_4bit',
        includes: ['Eight switch inputs', 'Ripple-carry adder', '7-segment sum + carry'],
        defaultName: 'MyAdder4',
      },
      {
        id: 'sr-latch',
        name: 'SR latch',
        desc: 'The first memory — two cross-coupled NOR gates. Tap SET and Q latches on and stays on; tap RESET to clear. No clock. It remembers one bit.',
        glyph: 'logic_sr_latch',
        includes: ['Set / Reset switches', 'Cross-coupled NORs', 'Q + Q̄ LEDs'],
        defaultName: 'MyLatch',
      },
      {
        id: 'd-flipflop',
        name: 'D flip-flop',
        desc: 'Edge-triggered memory — Q copies D only on the clock’s rising edge, then holds. Set D, flip the clock switch 0→1 to capture. The primitive every register is built from.',
        glyph: 'logic_d_flipflop',
        includes: ['Data + clock switches', 'Master–slave inside', 'Q + Q̄ LEDs'],
        defaultName: 'MyFlipFlop',
      },
      {
        id: 'register-4bit',
        name: '4-bit register → display',
        desc: 'Four flip-flops on one clock. Set a nibble on the switches, flip the clock and the whole word latches at once as a hex digit — change the inputs and it holds until the next edge.',
        glyph: 'logic_register_4bit',
        includes: ['Data + clock switches', 'Four D flip-flops', '7-segment stored value'],
        defaultName: 'MyRegister',
      },
      {
        id: 'decoder-2-4',
        name: '2-to-4 decoder',
        desc: 'Two address switches light exactly one of four outputs (one-hot): 00→Y0, 01→Y1, 10→Y2, 11→Y3. The selection front-end of memory, multiplexers and instruction decode.',
        glyph: 'logic_and',
        includes: ['Two address switches', 'One-hot decode', 'Four output LEDs'],
        defaultName: 'MyDecoder',
      },
      {
        id: 'mux-2-1',
        name: '2:1 multiplexer',
        desc: 'A select switch routes input A or B to the output — built from a NOT, two ANDs and an OR: out = (A and not SEL) or (B and SEL). Flip SEL to switch which input reaches the LED.',
        glyph: 'logic_or',
        includes: ['A · B · SEL switches', 'NOT + 2×AND + OR', 'Routed output LED'],
        defaultName: 'MyMux',
      },
      {
        id: 'd-latch',
        name: 'Gated D latch',
        desc: 'Level-sensitive memory — the rung between the SR latch and the flip-flop. While ENABLE is high Q follows D; drop ENABLE and Q freezes at its last value.',
        glyph: 'logic_d_latch',
        includes: ['Data + enable switches', 'Transparent when enabled', 'Q + Q̄ LEDs'],
        defaultName: 'MyLatch',
      },
      {
        id: 'up-counter',
        name: '4-bit up-counter → display',
        desc: 'A register feeds a +1 adder whose sum loops back in, so every clock it stores the next number and the 7-segment display counts 0, 1, 2, … up to F. Flip the clock to step it.',
        glyph: 'logic_adder_4bit',
        includes: ['One clock switch', 'Register + 1 feedback', '7-segment count'],
        defaultName: 'MyCounter',
      },
      {
        id: 'ripple-counter',
        name: '4-bit ripple counter',
        desc: 'Four toggle flip-flops chained: each flips every clock and clocks the next, so bit 0 toggles every clock, bit 1 every two, bit 2 every four — a binary count that ripples up the chain. Flip the clock and watch the LEDs.',
        glyph: 'logic_d_flipflop',
        includes: ['One clock switch', 'Toggle-FF chain', 'Four bit LEDs'],
        defaultName: 'MyRipple',
      },
      {
        id: 'decoder-3-8',
        name: '3-to-8 decoder',
        desc: 'Three address switches light exactly one of eight outputs (one-hot): 000→Y0 … 111→Y7. One more address line than the 2-to-4 decoder.',
        glyph: 'logic_and',
        includes: ['Three address switches', 'One-hot decode', 'Eight output LEDs'],
        defaultName: 'MyDecoder8',
      },
      {
        id: 'encoder-4-2',
        name: '4-to-2 priority encoder',
        desc: 'The reverse of a decoder — raise one of four inputs and read its 2-bit number; the GS “valid” LED lights when any input is active, and if several are on the highest wins.',
        glyph: 'logic_or',
        includes: ['Four input switches', 'Priority logic', '2-bit + valid LEDs'],
        defaultName: 'MyEncoder',
      },
      {
        id: 'encoder-8-3',
        name: '8-to-3 priority encoder',
        desc: 'The inverse of the 3-to-8 decoder — raise one of eight inputs and read its 3-bit number on the LEDs; GS lights when any input is active and the highest raised input wins.',
        glyph: 'logic_or',
        includes: ['Eight input switches', 'Priority logic', '3-bit + valid LEDs'],
        defaultName: 'MyEncoder8',
      },
      {
        id: 'sram-cell',
        name: 'SRAM cell (6T)',
        desc: 'The static memory bit — two cross-coupled inverters plus two access transistors. Raise the word line, drive the two complementary bit lines, and the cell writes it, snapping Q and Q̄ to solid rails. Descend to see the six real transistors.',
        glyph: 'logic_d_latch',
        includes: ['Word-line + bit-line switches', 'Cross-coupled inverters', 'Q + Q̄ LEDs'],
        defaultName: 'MySRAM',
      },
    ],
  },
  {
    id: 'board',
    label: 'Board / PCB',
    sub: 'Place parts, route copper, export Gerbers',
    templates: [
      {
        id: 'blank-board',
        name: 'Blank board',
        desc: 'An empty PCB — place footprints, route copper, run DRC and export the Gerbers. Draw the schematic first, then move Circuit ▸ Board with the breadcrumb.',
        includes: ['Footprint placement', 'Copper + via routing', 'DRC · Gerber / drill export'],
        initialWorkspace: 'board',
        defaultName: 'MyBoard',
      },
    ],
  },
  {
    id: 'chip',
    label: 'Chip / IC',
    sub: 'Standard cells, floorplan, timing sign-off',
    templates: [
      {
        id: 'blank-chip',
        name: 'Blank chip',
        desc: 'An empty silicon floorplan — standard cells, placement and static-timing sign-off. Build the logic first, then move Circuit ▸ Chip with the breadcrumb.',
        includes: ['Standard-cell library', 'Floorplan + area', 'Static-timing sign-off'],
        initialWorkspace: 'chip',
        defaultName: 'MyChip',
      },
    ],
  },
  {
    id: 'system',
    label: 'System',
    sub: 'Connect boards',
    templates: [
      {
        id: 'system-led',
        name: 'Supply and LED',
        desc: 'Connect a 5 V supply and an LED board. Reverse the cable, trace the fault and check the voltage drop before exporting both boards.',
        glyph: 'led',
        includes: [
          'Two boards with power headers',
          '30 cm copper leads, 22 AWG',
          '0.5 A example pin limit',
        ],
        initialWorkspace: 'system',
      },
      {
        id: 'system-motor',
        name: 'Motor controller',
        desc: 'Start a motor, vary the load and trace the sensor signal. Use the simulator to try a broken wire and replay the response.',
        includes: [
          'Four connected boards',
          'Timed switching and load changes',
          'Saved tests and 3D layout',
        ],
        initialWorkspace: 'system',
      },
      {
        id: 'blank-system',
        name: 'Blank system',
        desc: 'Bring in boards from open projects, assign connectors and wire them together.',
        includes: ['Board editor links', 'Cable and connector checks', 'Assembly export'],
        initialWorkspace: 'system',
        defaultName: 'MySystem',
      },
    ],
  },
]

const STARTERS = CATEGORIES.flatMap((category) =>
  category.templates.map((template) => ({ ...template, category })),
)

function matchesStarter(t: (typeof STARTERS)[number], words: string[]) {
  const text = [t.name, t.category.label, t.desc, ...t.includes].join(' ').toLowerCase()
  return words.every((word) => text.includes(word))
}

// Hiding a built-in starter is local to this machine. Restore brings it back.
const HIDDEN_TEMPLATES_KEY = 'chipblocks:hidden-templates'
function loadHiddenTemplates(): Set<string> {
  try {
    const raw = localStorage.getItem(HIDDEN_TEMPLATES_KEY)
    const arr: unknown = raw ? JSON.parse(raw) : []
    return new Set(Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string') : [])
  } catch {
    return new Set()
  }
}

function Thumb({ glyph }: { glyph: string | undefined }) {
  return (
    <span className="starter-symbol" aria-hidden="true">
      {glyph ? <DeviceGlyph definition={glyph} /> : <span>+</span>}
    </span>
  )
}

export function ProjectBrowser({
  onCreate,
  active = true,
}: {
  onCreate: (choice: ProjectChoice) => void
  /** False while a project tab is the one on screen. This launcher stays mounted either way. */
  active?: boolean
}) {
  const [catId, setCatId] = useState('component')
  const [tplId, setTplId] = useState('')
  const [depth, setDepth] = useState<'block' | 'design'>('design')
  const [variant, setVariant] = useState<'demo' | 'bare'>('demo')
  const [customName, setCustomName] = useState<string | null>(null)
  const [hiddenTemplates, setHiddenTemplates] = useState(loadHiddenTemplates)
  const [search, setSearch] = useState('')
  const searchInput = useRef<HTMLInputElement>(null)
  const nameInput = useRef<HTMLInputElement>(null)
  const confirmDialog = useRef<HTMLDialogElement>(null)
  const [light, setLight] = useState(() => isLight(loadTheme()))
  useEffect(() => {
    const onThemeChange = (event: Event) =>
      setLight(isLight((event as CustomEvent<ThemeName>).detail))
    window.addEventListener('chipblocks:theme', onThemeChange)
    return () => window.removeEventListener('chipblocks:theme', onThemeChange)
  }, [])
  // Settings ▸ Shortcuts works here too (not only in the editor).
  const { panel: shortcutsPanel } = useShortcuts(light, active)
  const { panel: contentManagerPanel } = useContentManager(light, active)

  const category = CATEGORIES.find((c) => c.id === catId)
  const browsing = Boolean(category?.templates.length)
  const query = search.trim().toLowerCase()
  const words = query.split(/\s+/)
  const starters = STARTERS.filter((t) =>
    query ? matchesStarter(t, words) : t.category.id === catId,
  )
  const visible = starters.filter((t) => !hiddenTemplates.has(t.id))
  if (query) {
    visible.sort(
      (a, b) =>
        Number(b.name.toLowerCase().includes(query)) - Number(a.name.toLowerCase().includes(query)),
    )
  }
  const hiddenCount = starters.length - visible.length
  const template = visible.find((t) => t.id === tplId)
  const name = template ? (customName ?? template.defaultName ?? template.name) : ''
  const canCreate = template !== undefined && name.trim().length > 0

  const pickTemplate = (id: string) => {
    setTplId(id)
    setDepth('design')
    setVariant('demo')
  }
  const pickCategory = (c: Category) => {
    setSearch('')
    setOpenRefusal(null)
    setCatId(c.id)
    pickTemplate(c.templates[0]?.id ?? '')
    if (c.id === 'my-templates') refreshTemplates()
  }

  const create = () => {
    if (!template || !canCreate) return
    const templateId = template.variants ? `${template.id}-${variant}` : template.id
    onCreate({
      template: templateId,
      ...(template.initialWorkspace === 'system'
        ? {
            loaded: systemFile(
              templateId === 'system-led'
                ? demoSystem()
                : templateId === 'system-motor'
                  ? motorSystem()
                  : { boards: [], cables: [] },
            ),
          }
        : {}),
      templateName: template.name,
      name: name.trim(),
      depth,
      ...(template.initialWorkspace ? { initialWorkspace: template.initialWorkspace } : {}),
    })
    setCustomName(null)
  }

  // Why the last attempt to open something did not open it. Shown on the launcher itself, because a
  // refusal with nowhere to appear is indistinguishable from a click that did nothing.
  const [openRefusal, setOpenRefusal] = useState<{ title: string; reason: string } | null>(null)

  // "My Projects": the saved .chipblocks files, and opening one (or an arbitrary file) into a new tab.
  const [recents, setRecents] = useState<RecentProject[]>(() => listRecentProjects())
  const [scanning, setScanning] = useState(false)
  // Auto-discover saved projects on disk and merge them with the remembered list (an explicitly-saved
  // project keeps its name + save time; the rest come from the scan). Deduped by path, newest first.
  const latestScan = useRef(0)
  const refreshProjects = useCallback(() => {
    const request = ++latestScan.current
    setRecents(listRecentProjects())
    const scan = window.chipblocks?.scanProjects
    if (scan === undefined) return
    setScanning(true)
    void scan()
      .then((scanned) => {
        if (request !== latestScan.current) return
        const byPath = new Map<string, RecentProject>()
        for (const p of scanned)
          byPath.set(p.path, { name: p.name, path: p.path, savedAt: p.savedAt })
        for (const p of listRecentProjects()) byPath.set(p.path, p) // remembered entry wins
        setRecents([...byPath.values()].sort((a, b) => b.savedAt - a.savedAt))
      })
      .catch((error: unknown) => {
        if (request !== latestScan.current) return
        setOpenRefusal({
          title: 'Could not scan your folders',
          reason: `Showing recent projects only. ${String(error)}`,
        })
      })
      .finally(() => {
        if (request === latestScan.current) setScanning(false)
      })
  }, [])
  useEffect(() => {
    if (!active || catId !== 'recent') return
    refreshProjects()
    return () => {
      latestScan.current++
    }
  }, [active, catId, refreshProjects])

  // "My templates": the starters you saved with File ▸ Save as Template (~/.chipblocks/user-templates.json).
  // Picking one opens a FRESH project from its saved circuit (no path → a first Save asks where to put it).
  const [userTemplates, setUserTemplates] = useState<UserTemplate[]>([])
  const refreshTemplates = () => {
    const read = window.chipblocks?.readUserTemplates
    if (read === undefined) return
    void read()
      .then((text) => {
        if (text === null) {
          setUserTemplates([])
          return
        }
        const result = deserializeUserTemplates(text)
        if (!result.ok) {
          setOpenRefusal({
            title: 'Could not read your templates',
            reason: `${result.reason} The list was left unchanged, and nothing was written.`,
          })
          return
        }
        setUserTemplates(result.templates)
      })
      .catch((error: unknown) => {
        setOpenRefusal({
          title: 'Could not read your templates',
          reason: `Your templates file could not be read (${String(error)}). The list was left unchanged, and nothing was written.`,
        })
      })
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: one-time load on mount; refreshTemplates reads window.chipblocks when it runs
  useEffect(() => {
    refreshTemplates()
    const onChange = () => refreshTemplates()
    window.addEventListener('chipblocks:user-templates', onChange)
    return () => window.removeEventListener('chipblocks:user-templates', onChange)
  }, [])
  const startTemplate = (t: UserTemplate) => {
    // A saved template is a whole saved circuit, so it is a bulk canvas load like any other and gets the
    // same size check. Refusing here means no tab is opened at all — the launcher stays where it is with
    // the reason on it, rather than handing a new tab a design it cannot draw.
    const tooBig = tooBigFileToDrawReason(t.circuit)
    if (tooBig !== undefined) {
      setOpenRefusal({ title: `Could not start from “${t.name}”`, reason: tooBig })
      return
    }
    setOpenRefusal(null)
    onCreate({
      template: '',
      templateName: t.name,
      name: t.name,
      depth: 'design',
      loaded: t.circuit,
      ...(t.workspace !== 'schematic' ? { initialWorkspace: t.workspace } : {}),
    })
  }
  const deleteTemplate = (id: string) => {
    const read = window.chipblocks?.readUserTemplates
    const write = window.chipblocks?.writeUserTemplates
    if (read === undefined || write === undefined) return
    enqueueTemplateWrite(async () => {
      let text: string | null
      try {
        text = await read()
      } catch (error) {
        setOpenRefusal({
          title: 'Could not delete template',
          reason: `Your templates file could not be read (${String(error)}). Nothing was written.`,
        })
        return
      }
      const next = templatesAfterDelete(text, id)
      if (!next.ok) {
        setOpenRefusal({ title: 'Could not delete template', reason: next.reason })
        return
      }
      const written = await write(next.text)
      if (!written.ok) return
      setUserTemplates(next.templates)
    })
  }
  const openFromFile = (text: string, path: string, tabId?: string) => {
    const nm = projectNameFromPath(path)
    const result = deserializeCircuit(text)
    if (!result.ok) {
      if (tabId) window.chipblocks?.closeCircuitTab?.(tabId)
      setOpenRefusal({ title: `Could not open “${nm}”`, reason: result.reason })
      return
    }
    // The launcher's own copy of the canvas size check. The main process refuses too big a file before
    // it ever gets here, so this is the backstop for the paths that do not go through it — but it is not
    // decoration: this is the function every launcher door funnels through, and it having no check is
    // how a 4,746-part project reached a tab that then stopped answering for over half an hour.
    const tooBig = tooBigFileToDrawReason(result.file)
    if (tooBig !== undefined) {
      if (tabId) window.chipblocks?.closeCircuitTab?.(tabId)
      setOpenRefusal({ title: `Could not open “${nm}”`, reason: tooBig })
      return
    }
    setOpenRefusal(null)
    recordRecentProject({ name: nm, path, savedAt: Date.now() })
    onCreate({
      template: '',
      templateName: nm,
      name: nm,
      depth: 'design',
      loaded: result.file,
      path,
      ...(tabId ? { tabId } : {}),
    })
  }
  const openDialog = async () => {
    try {
      const r = await window.chipblocks?.openCircuitDialog?.()
      if (r?.ok && typeof r.text === 'string' && typeof r.path === 'string') {
        openFromFile(r.text, r.path, r.tabId)
      }
    } catch (error) {
      setOpenRefusal({ title: 'Could not open project', reason: String(error) })
    }
  }
  const dropRecent = (path: string) => {
    removeRecentProject(path)
    setRecents((items) => items.filter((item) => item.path !== path))
  }
  const reopenRecent = async (rp: RecentProject) => {
    const title = `Could not open “${rp.name}”`
    try {
      const r = await window.chipblocks?.readCircuitFile?.(rp.path)
      if (r?.ok && typeof r.text === 'string') {
        openFromFile(r.text, rp.path, r.tabId)
        return
      }
      if (r?.missing) dropRecent(rp.path)
      setOpenRefusal({
        title,
        reason: r?.missing
          ? 'The file has moved or been deleted. Use “Open a saved project…” to find it again.'
          : (r?.reason ?? 'Open this project in the desktop app to read the file.'),
      })
    } catch (error) {
      setOpenRefusal({ title, reason: String(error) })
    }
  }

  // Removing a recent project never deletes its file.
  const [confirmDelete, setConfirmDelete] = useState<{
    name: string
    detail: string
    label: string
    onConfirm: () => void
  } | null>(null)

  useEffect(() => {
    if (confirmDelete) confirmDialog.current?.showModal()
  }, [confirmDelete])

  const persistHidden = (next: Set<string>) => {
    setHiddenTemplates(next)
    try {
      localStorage.setItem(HIDDEN_TEMPLATES_KEY, JSON.stringify([...next]))
    } catch {
      // a blocked localStorage just means hides don't persist across restarts — not worth failing over
    }
  }
  const hideTemplate = (id: string) => {
    const next = new Set(hiddenTemplates)
    next.add(id)
    persistHidden(next)
    if (tplId === id) setTplId('')
  }
  const restoreTemplates = (ids: string[]) => {
    const next = new Set(hiddenTemplates)
    for (const id of ids) next.delete(id)
    persistHidden(next)
  }

  const clearSearch = () => {
    setSearch('')
    searchInput.current?.focus()
  }
  const preview = template?.designable
    ? depth === 'design'
      ? GENERIC_DESIGN
      : GENERIC_BLOCK
    : null
  const canOpen = window.chipblocks?.openCircuitDialog !== undefined

  return (
    <>
      <div className="cb-launcher" data-light={light} data-testid="project-browser">
        <header className="launcher-header">
          <span aria-hidden="true" className="launcher-logo">
            C
          </span>
          <strong>ChipBlocks</strong>
          <span className="launcher-context">/ {browsing ? 'New project' : category?.label}</span>
          {browsing && (
            <div className="launcher-search">
              <svg
                width="16"
                height="16"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                aria-hidden="true"
              >
                <circle cx="6.5" cy="6.5" r="4.8" />
                <path d="m10 10 4.5 4.5" />
              </svg>
              <input
                type="search"
                ref={searchInput}
                value={search}
                aria-label="Search templates"
                placeholder="Search all templates"
                onChange={(event) => setSearch(event.target.value)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return
                  if (event.key === 'Escape') clearSearch()
                  if (event.key === 'Enter' && visible[0]) {
                    pickTemplate(visible[0].id)
                    requestAnimationFrame(() => nameInput.current?.select())
                  }
                }}
              />
              {search && (
                <button
                  type="button"
                  className="launcher-x"
                  aria-label="Clear search"
                  onClick={clearSearch}
                >
                  ×
                </button>
              )}
            </div>
          )}
        </header>

        <div className="launcher-content">
          <nav aria-label="Project categories" className="launcher-categories">
            {CATEGORIES.map((c) => (
              <button
                key={c.id}
                type="button"
                onClick={() => pickCategory(c)}
                aria-pressed={!query && c.id === catId}
                aria-label={`${c.label} ${c.sub}`}
              >
                {c.label}
                <span>{c.sub}</span>
              </button>
            ))}
          </nav>
          <section className="launcher-list" aria-label="Project choices" key={catId + query}>
            {openRefusal && (
              <div data-testid="open-refusal" role="alert" className="launcher-refusal">
                <strong>{openRefusal.title}</strong>
                <p>{openRefusal.reason}</p>
                <button
                  type="button"
                  className="launcher-link"
                  onClick={() => setOpenRefusal(null)}
                >
                  Dismiss
                </button>
              </div>
            )}
            {catId === 'recent' ? (
              <>
                <h1>My Projects</h1>
                <button
                  type="button"
                  className="launcher-open"
                  disabled={!canOpen}
                  onClick={() => void openDialog()}
                >
                  Open a saved project… <span>(.chipblocks file)</span>
                </button>
                <div className="launcher-summary" aria-live="polite">
                  <span>
                    {scanning
                      ? 'Scanning your folders for saved projects…'
                      : !canOpen
                        ? 'Open the desktop app to browse files on this computer.'
                        : `Found in Documents / Desktop / Downloads · ${recents.length} project${recents.length === 1 ? '' : 's'}`}
                  </span>
                  <HelpTip helpId="browser.rescan">
                    <button
                      type="button"
                      className="launcher-link"
                      disabled={!window.chipblocks?.scanProjects || scanning}
                      onClick={refreshProjects}
                    >
                      rescan
                    </button>
                  </HelpTip>
                </div>
                {!recents.length && !scanning && canOpen && (
                  <p>
                    No saved projects found. Choose a template, then use File ▸ Save Circuit to save
                    your work here.
                  </p>
                )}
                {recents.map((rp) => (
                  <div key={rp.path} className="launcher-row">
                    <button type="button" onClick={() => void reopenRecent(rp)}>
                      {rp.name}
                      <span>{rp.path}</span>
                    </button>
                    <HelpTip helpId="browser.removeRecent">
                      <button
                        type="button"
                        className="launcher-x"
                        aria-label="Remove from the list"
                        onClick={() =>
                          setConfirmDelete({
                            name: rp.name,
                            detail:
                              'The saved file stays on disk. A folder scan may find it again.',
                            label: 'Remove',
                            onConfirm: () => dropRecent(rp.path),
                          })
                        }
                      >
                        ×
                      </button>
                    </HelpTip>
                  </div>
                ))}
              </>
            ) : catId === 'my-templates' ? (
              <>
                <h1>My templates</h1>
                {userTemplates.length === 0 ? (
                  <p>
                    No saved templates yet. Open a project and choose File ▸ Save as Template in the
                    desktop app to reuse it here.
                  </p>
                ) : (
                  <p>
                    Choose a template to start a new project with a copy of its parts and wiring.
                  </p>
                )}
                {userTemplates.map((t) => (
                  <div key={t.id} className="launcher-row">
                    <button type="button" onClick={() => startTemplate(t)}>
                      {t.name}
                      <span>
                        {t.circuit.nodes.length} part{t.circuit.nodes.length === 1 ? '' : 's'} ·{' '}
                        {t.workspace}
                      </span>
                    </button>
                    <HelpTip helpId="browser.deleteTemplate">
                      <button
                        type="button"
                        className="launcher-x"
                        data-action="delete-template"
                        aria-label="Delete this template"
                        onClick={() =>
                          setConfirmDelete({
                            name: t.name,
                            detail: 'This removes it from My templates for good.',
                            label: 'Delete',
                            onConfirm: () => deleteTemplate(t.id),
                          })
                        }
                      >
                        ×
                      </button>
                    </HelpTip>
                  </div>
                ))}
              </>
            ) : browsing ? (
              <>
                <div className="launcher-summary" aria-live="polite">
                  <h1>{query ? 'Search results' : `${category?.label} templates`}</h1>
                  <span>
                    {visible.length} {query ? 'across all categories' : 'available'}
                  </span>
                  {hiddenCount > 0 && (
                    <button
                      type="button"
                      className="launcher-link"
                      onClick={() => restoreTemplates(starters.map((t) => t.id))}
                    >
                      Restore {hiddenCount} hidden
                    </button>
                  )}
                </div>
                {visible.length === 0 ? (
                  <div className="launcher-empty">
                    <strong>No matching templates</strong>
                    <p>Try a part name like “motor” or a circuit like “voltage divider”.</p>
                    <button type="button" className="launcher-link" onClick={clearSearch}>
                      Show {category?.label} templates
                    </button>
                  </div>
                ) : (
                  <div className="launcher-grid">
                    {visible.map((t) => (
                      <div key={t.id} className="launcher-cell">
                        <button
                          type="button"
                          className="launcher-starter"
                          aria-label={t.name}
                          aria-pressed={t.id === tplId}
                          onClick={() => pickTemplate(t.id)}
                        >
                          <Thumb glyph={t.glyph} />
                          <span>{t.name}</span>
                          {query && <small>{t.category.label}</small>}
                        </button>
                        {!t.id.startsWith('blank') && (
                          <HelpTip helpId="browser.hideStarter">
                            <button
                              type="button"
                              className="launcher-x"
                              aria-label={`Hide ${t.name}`}
                              onClick={() =>
                                setConfirmDelete({
                                  name: t.name,
                                  detail: 'You can restore this starter from its category.',
                                  label: 'Hide',
                                  onConfirm: () => hideTemplate(t.id),
                                })
                              }
                            >
                              ×
                            </button>
                          </HelpTip>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </>
            ) : null}
          </section>
          {browsing && (
            <aside className="launcher-details" aria-label="Template details" key={template?.id}>
              {template ? (
                <div>
                  <Thumb glyph={template.glyph} />
                  <h2>{template.name}</h2>
                  <p>{template.desc}</p>
                  {preview && (
                    <>
                      <h3>Design depth</h3>
                      <div className="launcher-options">
                        {(['block', 'design'] as const).map((d) => (
                          <button
                            key={d}
                            type="button"
                            aria-pressed={depth === d}
                            onClick={() => setDepth(d)}
                          >
                            {d === 'block' ? 'Use as a block' : 'Design it'}
                          </button>
                        ))}
                      </div>
                      <dl>
                        {preview.map(([label, value]) => (
                          <div key={label}>
                            <dt>{label}</dt>
                            <dd>{value}</dd>
                          </div>
                        ))}
                      </dl>
                    </>
                  )}
                  {template.variants && (
                    <>
                      <h3>Open as</h3>
                      <div className="launcher-options">
                        {(['demo', 'bare'] as const).map((v) => (
                          <button
                            key={v}
                            type="button"
                            aria-pressed={variant === v}
                            onClick={() => setVariant(v)}
                          >
                            {v === 'demo' ? 'Working demo' : 'Just the part'}
                          </button>
                        ))}
                      </div>
                      <p>
                        {variant === 'demo'
                          ? 'Start with an example circuit already wired.'
                          : 'Place only the part so you can wire it yourself.'}
                      </p>
                    </>
                  )}
                  <h3>Includes</h3>
                  <ul>
                    {template.includes.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                </div>
              ) : (
                <>
                  <h2>Template details</h2>
                  <p>Pick a template to see its details.</p>
                  {!query && !hiddenTemplates.has('led-resistor') && (
                    <div className="launcher-example">
                      <Thumb glyph="led" />
                      <h3>First circuit?</h3>
                      <p>
                        Start with a wired LED and resistor. Check the current or try a different
                        resistance.
                      </p>
                      <button
                        type="button"
                        className="launcher-link"
                        onClick={() => {
                          setCatId('circuit')
                          pickTemplate('led-resistor')
                        }}
                      >
                        Choose LED example →
                      </button>
                    </div>
                  )}
                </>
              )}
            </aside>
          )}
        </div>

        {browsing && (
          <form
            className="launcher-create"
            onSubmit={(event) => {
              event.preventDefault()
              create()
            }}
          >
            <label>
              Project name
              <input
                ref={nameInput}
                value={name}
                disabled={!template}
                placeholder={template ? 'Enter a project name' : 'Choose a template first'}
                onChange={(event) => setCustomName(event.target.value)}
              />
            </label>
            <button type="submit" disabled={!canCreate}>
              Create project
            </button>
          </form>
        )}
        {confirmDelete && (
          <dialog
            ref={confirmDialog}
            aria-labelledby="launcher-confirm-title"
            aria-modal="true"
            onClose={() => setConfirmDelete(null)}
            className="launcher-confirm"
          >
            <h2 id="launcher-confirm-title">
              {confirmDelete.label} “{confirmDelete.name}”?
            </h2>
            <p>{confirmDelete.detail}</p>
            <form method="dialog">
              <button type="submit">Cancel</button>
              <button type="submit" onClick={confirmDelete.onConfirm}>
                {confirmDelete.label}
              </button>
            </form>
          </dialog>
        )}
      </div>
      {shortcutsPanel}
      {contentManagerPanel}
    </>
  )
}
