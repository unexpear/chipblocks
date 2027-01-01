# Phase 6 — From schematic pins to a manufacturing archive

This phase connects package assignment, copper routing, board checks, project persistence
and desktop export. The [verification results](PROJECT-STATUS.md#verification-gates) cover
the whole app. The examples below exercise the board workflow directly.

A one-lead power source shows a ground symbol for its internal return. The board still needs
a physical return from its negative pad. Check that the routed copper includes that connection.
A tapped source needs a package with a pad for each lead. Provisional footprints block export.

## Two ways to verify the workflow

**A packaged circuit.** Group a resistor with two external pins and wire the output to another
resistor. In the PCB panel, open **Connections and checks** and select the output. The inspector
shows the proposed pin mapping. Choose the matching 0805 footprint for this example, check that
the output lands on pad 2, then save and reopen. In the Board workspace, choose **Route** and
click the two pads. Place a via on the output pad to reproduce a design-rule violation.
After another restart, remove the via under **Hand-drawn copper**. The trace should remain,
and the via warning should clear. The [desktop test](ui-checks/workflows/48-electron-board-package.json)
checks the saved pad identities as well as the visible result.

**A four-layer board.** Open the LED and resistor template. Its three routed connections
appear in the PCB panel. Select four copper layers and add a cavity. Save and reopen the
project. Export remains blocked because the cavity needs a milling program. Remove the
cavity, undo, then redo. Export the ZIP and check for both outer and both inner copper
Gerbers, the stack-up and the validation report. The [desktop test](ui-checks/workflows/47-electron-board-roundtrip.json)
exercises these steps through the file dialogs.

## What the checks establish

| Area | Acceptance criteria and evidence |
| --- | --- |
| Schematic pins | Simulation can expand a circuit while [the board](tests/board-package-connections.test.ts) retains its external terminals. The original inverter case connects U1 pad 3 to R1 pad 1. Ground, shared nets, spare pins and nested modules keep their own identities. |
| Package selection | [The inspector](tests/board-package-picker.test.ts) offers compatible library and user footprints, reports provisional assignments and exposes the pin map. Named pin requirements and non-plated holes limit which pads can carry a signal. |
| Copper | [Hand routes](tests/board-copper.test.ts) follow the original set of pads through net renumbering. A changed pad set or unavailable layer requires review. The automatic router preserves manual copper and avoids duplicating a completed connection. |
| Continuity and spacing | [Physical connectivity](tests/pcb-connectivity.test.ts) checks actual copper overlap and layer transitions. [Design rules](tests/pcb-drc.test.ts) cover opens, spacing, drills, via placement and electrical limits where measurements exist. |
| Measurements | [DC and AC tests](tests/board-readings.test.ts) use a packaged divider. Signed wire currents combine at the pin before magnitude or RMS is calculated. Unknown readings appear as dashes. The report identifies incomplete electrical coverage. |
| Persistence | [Board files and templates](tests/board-persistence.test.ts) retain chosen packages, placement, outline, V-scored edges, stack-up, hand copper and recesses. Automatic routes are recalculated. [Live solve tests](tests/live-solve-inputs.test.ts) guard against old readings restoring deleted wires. |
| Manufacturing | [The archive writer and export button](tests/pcb-fab.test.ts) check the same placements, pin maps, copper, layers, design rules and BOM. A failed check returns no archive. Gerber preview remains available to inspect problems. |

## Limits and compatibility

- The reader accepts project versions 1, 2 and 3. Explicit board data uses version 3.
  Earlier builds cannot read those projects or template libraries containing them.
  When opening older copper, the app records the pads on the saved net before the first
  edit. If no pads can be identified, remove and redraw that copper before export.
- Project Undo covers the package selection, board placement, hand routing and stack-up.
  Editing individual pads on a shared library footprint immediately changes that definition
  for all its users. Project Undo cannot revert library edits.
- A provisional footprint is for placement and routing trials. Verify the selected package,
  pin order, ratings and fabricator rules before ordering. Matching pad counts alone cannot
  establish that a package fits an actual component.
- The board tools support orthogonal routing on 2, 4 and 6 copper layers. Controlled-depth
  cavities and steps are saved design features. Export requires removing them until a
  depth-routing program is supported.
- A clean layout can still have incomplete electrical coverage. Review the validation
  report and any netlist omissions. The software checks do not include physical fabrication
  or bench testing.
