# Phase 7 — Connected boards

A system contains board revisions, their connectors and the individual conductors between
them. A single DC solve supplies the readings for the wiring view and the electrical
checks on each PCB.

## Try the two-board example

1. Choose **System → Supply and LED → Create project**. Select the 5 V feed in the wire
   list. The example uses the same 150 Ω resistor and LED model as the starter circuit.
   Both copper leads are 30 cm of 22 AWG wire. Each pin has an illustrative 0.5 A design
   limit. Replace these settings with the ones for your own assembly.
2. The feed carries about 20 mA and drops about 0.31 mV. The return shows the opposite
   sign because both wires were drawn from supply to indicator. Positive current follows
   the listed direction. Drop is the voltage at the first pin minus the voltage at the second.
3. Choose **Reverse cable** and open **Checks**. The polarity error blocks export. Undo
   the reversal, change the length and compare the drop. Editing length affects the solved
   load voltage. Dragging a board changes only the drawing.
4. Save the system and reopen it from **My Projects**. Choose **LED indicator** and
   **Open board**. Switch to **Circuit** to inspect the LED. On a design with reusable
   blocks, use the existing hierarchy to descend to the part inside a block.
5. Make a board edit and click **System** to return. Select the edited tab in
   **Open board tabs**, select the indicator, then use **Refresh**. The revision advances.
   Check any changed terminal, package or pad assignments before exporting.
6. Choose **Export assembly**. Open the validation report first, then compare the wiring
   schedule against the pad numbers printed in each board's package.

## Use your own boards

Open a circuit and click **System** to create a system containing a copy. Alternatively
open **System → Blank system**. Keep source projects open in other tabs and use **Add board**
for each instance. You can use the same project more than once. Position the boards by
dragging their headings. Zoom and use **Fit** to see the entire design.

- A single two-terminal source with a nonnegative nominal voltage can supply a default
  header. The first one supplies power. Later ones default to load inputs when the
  system already has a supply. Check these roles and the nominal voltage for each board.
- Expose additional terminals through headers, plugs, sockets or terminals. Each pin
  names a schematic part and terminal, package and pad. Set its role, required state,
  nominal voltage and current limit as appropriate. A terminal can join multiple wires.
  A header-to-header link assumes socket jumpers. Connector kinds describe the intended
  connection. The PCB footprint and the actual mating hardware still need review.
- Click a pin on each board to connect them. Enter length in metres and choose a gauge.
  Assign the same bundle name and kind to the individual conductors of a ribbon or
  harness. Each conductor retains its endpoints and electrical readings.
- A refresh replaces one embedded circuit and retains the pin assignments and cables.
  Unresolved endpoints remain visible for repair. Reassign them or remove the wire.
  Undo restores the earlier revision. Editing a board tab alone leaves the system intact.

## Coverage

| Area | Implementation | Verification |
|---|---|---|
| 7.1 Workspace | Start from the launcher or a circuit. Add, arrange, duplicate and remove board instances. | [Connect two board copies](ui-checks/workflows/50-connect-board-tabs.json) |
| 7.2 Connectors | Expose package pads and inspect roles, limits, polarity and compatibility. | [Pin ownership and revisions](tests/system-persistence.test.ts) |
| 7.3 Cables | Wire, ribbon and harness conductors support lengths, AWG sizes, reassignment and reversal. | [Workspace interactions](tests/system-workspace.test.ts) |
| 7.4 DC analysis | Separate board nets, shared cable branches, pin voltages, conductor currents, drops and supply power. | [System solver](tests/system-solve.test.ts) |
| 7.5 Diagnostics | Missing returns, crossed power, mismatched voltages, conflicting drivers, overloads and incomplete readings block export. | [Protection and repair tests](tests/system-solve.test.ts) |
| 7.6 Hierarchy | Navigate from a system to the PCB or circuit tab and continue through the existing block hierarchy. | [Desktop round trip](ui-checks/workflows/49-electron-system.json) and [block coverage](PHASE-5-BLOCKS-PLAN.md) |
| 7.7 Persistence | Version 4 systems and templates retain embedded board files, revisions, geometry and wiring. Standalone circuits retain versions 1–3. | [File validation](tests/system-persistence.test.ts) |
| 7.8 Export | Recompute the operating point, check each PCB with its own copper, then produce the combined documents and nested ZIPs. | [Archive contents and refusal cases](tests/system-export.test.ts) |
| 7.9 Regression | Exercise manual creation in Chromium and Electron, then save, relaunch, repair and export in Electron. | [Current check results](PROJECT-STATUS.md) |

## Electrical and manufacturing limits

A load header temporarily replaces the simulation source at that board's power input.
Opening the board by itself restores the standalone source. The example supply represents
an external source at a header. The PCB files do not manufacture a battery or regulator.
The assembly needs an actual source and mating hardware.

The system checks each embedded board's block settings before solving. A passive pin alone
cannot supply a load. The power path check follows connections through the design and
excludes the shared return. Actual conduction depends on the devices' operating states.
The nominal voltage of a load still applies when its header is optional and a different
pad on the same rail receives the power cable. A pin without a DC voltage reference
blocks export. The spacing check includes solved voltages at pads reached only through a cable.

Save and export validate the field being edited. Press Escape to cancel an unfinished
entry. Correct invalid input before leaving the inspector, since changing panels discards it.

Each connected group uses a wired return and the [copper model at 20 °C](src/wire-gauge.ts).
It calculates the resistance of each conductor as resistivity times length divided by area.
It checks the DC operating point against modeled device ratings and the limits entered
on pins. A blank rating stays unchecked. The report lists coverage. See [Phase 8](PHASE-8-SYSTEMS-PLAN.md) for transients, AC,
contact resistance, cable limits, temperature rise estimates and mechanical fit. Provisional packages may be explored in simulation and block
manufacturing export.

The assembly ZIP contains `assembly.txt`, `bom.csv`, `wiring.csv`, `wiring.svg`,
`validation-report.txt` and a ZIP per board under `boards/`. The board prefix distinguishes
repeated references. Each PCB uses the [Phase 6 checks](PHASE-6-BOARD-PLAN.md).
A failure on any board prevents the whole archive from being written.
