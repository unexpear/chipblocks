# ChipBlocks

A free, open-source, ground-up electronics builder. Real physical blocks all the way down — materials, geometry, electrical behavior — composing into devices, circuits, chips, boards, and full electronic systems. Every block can be traced down to first principles.

> ⚠️ **Important disclaimer.** I'm not an electrical engineer. I built this because the problem space is interesting. ChipBlocks's validation is best-effort built on cited references (NIST, IEC, IEEE, IPC, Sze, Schubert, etc.) and structural cross-checks — but I could have missed things, and AI (Claude) + iterative "vibe coding" did much of the drafting. **Don't put full trust in the output.** Good for learning, hobbyist projects, and design starting points; **NOT for safety-critical work** (medical, automotive, aerospace, etc. — see [DISCLAIMER.md](DISCLAIMER.md) for the full picture). The app is free forever; files you create with it are yours to keep, share, or sell (see [CREDITS.md](CREDITS.md) commercial-use posture).
>
> **Errors may exist.** Cited values can have transcription errors, datasheet errata, or condition-dependent variation. Found something wrong? Open an issue or submit a PR with the corrected value and a source citation — community-curated errata is how data quality improves over time (same model KiCad uses).

**Status:** A working desktop app lives on `master` — Electron + React + TypeScript. What's shipped: a fully-cited, JSON-Schema-validated catalog (19 materials, 13 behaviors, 28 primitive-device definitions — diodes, LEDs, BJTs, MOSFETs, transformers, plus switches, potentiometer, relay, fuse, thermistor, photodiode/phototransistor and more — with 17 example instances) checked by a cross-reference validator; **two physics solvers** — DC (Modified Nodal Analysis + Newton–Raphson, with electro-thermal feedback) and transient/time-domain (backward-Euler); a **full interactive schematic editor** (standard IEC 60617 / IEEE 315 symbols, CAD-style wiring, selection, undo/redo, reusable circuit blocks); in-app user symbol and footprint editors plus a board workspace; a **multimeter** and a **complete oscilloscope + curve tracer**; a Math panel, failure-mode checks, five visualization lenses, and circuit Save/Load. The digital chapter — logic gates built from real transistors → adders → flip-flops and a 4-bit register — is in. The project includes nine JSON schemas and a Vitest suite.

See [project status](PROJECT-STATUS.md) for the latest local test and build results.

This is a working tool, not a finished product — heed the disclaimer above. The docs in this repo track the design and the reasoning behind it.

## Try a first circuit

Search for `LED` in the launcher, select **LED + resistor**, and press Enter in the project name field.
In the editor, **Find net or device** accepts a name like `R1` or a part type like `resistor`.
Use **Add Part** to search for `NPN transistor` or `voltage source`. Use the arrow keys to
select a result and Enter to place it. Escape clears the search, then closes the picker.
Use **All tools** to see the full toolbar in a small window.

With **Always on** enabled, circuit edits update the readings automatically. In manual mode,
press **Solve** after editing to refresh the readings and board checks. Open **Margins** to
check how component tolerances affect the DC operating point. The sample count shows how
many boards exceeded at least one checked limit. AC peaks, transients and ratings without a
modeled check remain unassessed. Use **Cancel** to stop a sweep between solves.

## From schematic to board

Open the **PCB** panel and expand **Connections and checks**. Select a pin to inspect its
part and compare the schematic terminal with the package pad. For a grouped circuit or a
custom part, use **Board package** to select a real footprint before export. Check its pin
order against the part you intend to fit.

In **Board**, use **Route** to connect pads on the same net. The router keeps hand-drawn
traces and vias when it recalculates other connections. Save the project to keep these edits.
Projects with explicit board data require a version 3 reader.

Use **Check Gerbers** to inspect the artwork and **Export ZIP** in the desktop app to save
the manufacturing files. Review `validation-report.txt` for checks with missing measurements.
The [board guide](PHASE-6-BOARD-PLAN.md) walks through package selection, a via repair and
a four-layer export.

## Connect several boards

Choose **System → Supply and LED** to try a two-board DC system. Select the feed wire,
choose **Reverse cable** and open **Checks** to see the polarity fault. Undo the reversal
to restore the readings. **Export assembly** writes the wiring diagram, connection schedule,
combined BOM, assembly instructions, validation report and a checked ZIP for each board.

To start with your own design, open a circuit and click **System**. Add boards from
other open tabs. Each instance keeps its own copy. Edit a board in its tab, then refresh
the selected system board to adopt the changes. Basic systems use file version 4.
See the [systems guide](PHASE-7-SYSTEMS-PLAN.md) for pin assignments, cable settings,
revision handling and the limits of the DC model.

Choose **System → Motor controller** to run a four-board example. In **Simulate**, watch
the motor start, apply a load, disconnect the sensor and trace the fault. Compare two
signals, save tests, sweep the AC response and inspect the enclosure in **3D fit**.
These settings use file version 5. See the [system simulation guide](PHASE-8-SYSTEMS-PLAN.md)
for the example, assembly reports and limits of the models.

## Save and recover your work

A dot on a project tab marks unsaved changes. When closing an edited tab, choose **Save and close**
or **Keep editing** to preserve your work. Escape returns you to the editor. Each open project
remembers its own save location. Opening the same file from **My Projects** takes you back to
its existing tab. If you edit while a save is in progress, the tab stays open until the write
finishes. The dot then reflects any differences from what was actually saved.

Wait for a circuit to finish drawing before opening or importing another one. A successful
replacement starts a fresh undo history. Choosing **Stop** during **Open Circuit** restores the
previous project and its save location. If two projects use the same identifier for different
custom parts or footprints, each keeps its own definitions. A project without a drawing sheet
starts with a blank title block.

If another program changes, moves or deletes the file, ChipBlocks stops the next save.
Choose **File ▸ Save Circuit As…** and pick a new name to keep a separate copy of your edits.

## Vision in one sentence

ChipBlocks is a ground-up electronics design system where every block is physically defined, behavior is checked by the deterministic engine, explanations come from that engine, an in-app assistant is not part of the product, and finished designs export as both editable projects and manufacturing-ready ZIP packages.

The three load-bearing principles:

1. **The engine validates. The user approves.** The deterministic engine owns physics, units, netlist correctness, explanations, and the manufacturing-package contents. No in-app model drafts explanations or manufacturing files. Contributor AI tools used while building the project are not an app feature.

2. **Real blocks all the way down.** Every block in the library traces to materials + geometry + interfaces + behaviors. A resistor isn't a magic icon; it's a resistive material in a specific shape with two terminals adopting Ohm + Joule + heating behaviors. The user can use it as a single block, or descend into the definition.

3. **Free and open-source, no paid tier ever.** MIT-licensed, permissive dependencies only, no inference fees, no bundled model, and the app does not call a provider or ask for a key. All toolchain components are either bundled or open-source.

## Visual approach

ChipBlocks uses **standard schematic shorthand** — the symbols people already draw on paper and that KiCad uses. Standardized in **IEC 60617** (international graphical symbols for diagrams) and **IEEE 315** (the US convention KiCad's defaults derive from). Custom icons would be anti-usability for an audience that already reads zigzag = resistor, triangle + bar = diode, two parallel lines = capacitor.

See [SCHEMATIC-SYMBOLS.md](SCHEMATIC-SYMBOLS.md) for the symbol inventory and the IEC vs IEEE differences. The exact mechanism — likely an optional `symbol:` field on device definitions pointing at a standard symbol id — is deferred until canvas work begins; see [OBJECT-MODEL.md](OBJECT-MODEL.md) §15 for the deferred design question.

## Previous direction (audio-synth chip designer)

The original ChipBlocks (v0.1.0-alpha.x) was a visual chip-design tool focused on audio synthesis. It shipped 48 blocks, 22 example graphs, and 4 silicon targets (3 iCE40 FPGA boards + Tiny Tapeout submission).

**That work is preserved with full integrity.** It is not deleted; it has been formally handed off:

- **Branch:** `legacy/audio-synth-direction` — a snapshot of the v0.1.0-alpha.9 state. Clone the repo and `git checkout legacy/audio-synth-direction` to get the audio-synth tool intact.
- **Tag:** `v0.1.0-alpha.9-final` marks the formal handoff point.
- **GitHub Releases:** every alpha.x installer remains downloadable.

The reset changes the active product direction. It does not change the value of the old work. The legacy direction may later be extracted into a separate `chipblocks-audio` repository and continued independently.

## Current repo state

```
chipblocks/
├── src/                        physics solvers + React renderer (editor, scope, meter, lenses)
├── electron/                   main process (native menu, Save/Load) + preload bridge
├── schemas/                    nine JSON Schemas (definition, instance, behavior, net, …)
├── fixtures/valid/             the cited catalog (materials, behaviors, devices, instances, nets)
├── tests/                      Vitest unit and integration tests
├── sprints/                    sprint plans + close-outs (sprint-2 … sprint-21)
├── OBJECT-MODEL.md             canonical v3 foundation spec
├── README.md                   this file
├── CLAUDE.md                   development companion for Claude Code
├── PRD.md                      product requirements
├── MATERIAL-SOURCES.md         Layer 0 sourcing reference
├── PHYSICS-COVERAGE-MAP.md     long-horizon physics roadmap
├── OPEN-HARDWARE-ECOSYSTEM.md  open-hardware ecosystem notes
├── TOOLING-RESEARCH-2026-05.md research notes on the eventual toolchain
├── LICENSE                     MIT
├── CLA.md                      contributor license agreement
└── (historical, banner-marked) ADR-006, ADR-007, ROADMAP,
                                RESET-PLAN, FINAL-STATE-VISION,
                                SPRINT-1, SPRINT-2, SPRINT-3
```

## Develop and check the app

Use Node.js 24 or later, or Node.js 22.13 or later on the 22.x line. Run `npm ci` from the repository root, then `npm run dev` to open the desktop app.

- `npm run check` runs TypeScript, Biome, the full Vitest suite with up to four workers, and the production build. GitHub Actions uses the same command on pull requests and pushes to `master`.
- `npm run build` builds the app into `out/`.
- `npm run ui-checks:fast` exercises the browser editor. Install Chromium once with `npx playwright install chromium`.
- `npm run ui-checks:electron:fast` exercises the built desktop app, including native menus and file saves. See the [UI checks guide](ui-checks/README.md) for setup and coverage.

Content pack publishers: `scripts/pack-key-rotation.mjs` makes ed25519 keys, signs a pack, and moves a pack to a new signing key with a key rotation statement signed by the old key. ChipBlocks shows users the key change and pins the new key only after they confirm. See [PACK-KEY-ROTATION.md](PACK-KEY-ROTATION.md).

## Contributing

ChipBlocks is in active development. Issues, corrections to cited values (with a source), and discussion on the canonical object model ([OBJECT-MODEL.md](OBJECT-MODEL.md)) are welcome. The legacy audio-synth branch (`legacy/audio-synth-direction`) is preserved but is not the current direction.

## License

[MIT](LICENSE). The project accepts MIT, Apache 2.0, BSD, ISC, CC0 and MPL-2.0 dependencies
by default. It excludes GPL and AGPL code from the shipped app. See [Third-party licenses](THIRD-PARTY-LICENSES.md)
for build-tool exceptions and the locations of the notices included with the desktop app.
