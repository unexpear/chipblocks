# ChipBlocks — Project Status

> Local Linux verification on 2027-01-02 with Node.js 22.13.0 and 24.24.0. All four code checks passed on both.

## Verification gates

Run `npm run check` for the four code checks in order. Run the two [UI suites](ui-checks/README.md)
separately to exercise the editor and desktop integrations.

| Gate | Command | Local result |
|---|---|---|
| TypeScript | `npm run typecheck` | Passed |
| Biome | `npm run lint` | 1,044 files checked |
| Vitest | `npm test -- --maxWorkers=4` | 6,720 passed in 485 files |
| Production build | `npm run build` | Main process, preload and renderer built |
| Chromium | `npm run ui-checks` | 192 steps passed, 6 desktop-only steps skipped |
| Electron | `npm run ui-checks:electron` | 207 steps passed, none skipped |
| Dependencies | `npm ci`, `npm ls --all`, `npm audit`, `npm audit --omit=dev` | Clean install and dependency tree passed, both audits reported zero vulnerabilities |

The desktop suite covered the six browser skips. It used a temporary GNOME keyring and
an isolated session bus for the OS storage checks. The HTTPS registry workflow passed with
its local test certificate. The [UI runner](ui-checks/README.md#how-it-drives) allows time
for the initial solve during project creation and protects against duplicate clicks.

## Phase 0–8 audit follow-up · 2027-01-02

The 21 audit checks passed, covering all 18 reported issues and two control cases.
The regular suite gained 26 tests.

- **Saved circuits and diagnostics.** [Endpoint identities](tests/runtime-contracts.test.ts)
  distinguish slashes in block and pin IDs. [File validation](tests/circuit-file.test.ts) rejects
  blank IDs and handles. [Grouped labels](tests/net-label-checks.test.ts) preserve drivers and
  unit conflicts in the inspector. [Replay](tests/transient-unsupported.test.ts) keeps the
  affected part and repair action.
- **Simulation.** [Block tests](tests/logic-block-integrity.test.ts) cover undriven pins,
  unsupported circuits, misleading gate names, output direction and nested transistor settings.
  Copied gates retain their function. The calculator divider and FPGA import now explicitly
  drive inputs that previously relied on a default low value. [Lighting and wire lengths](tests/simulation-test-world.test.ts)
  follow the positions of parts inside groups.
- **Manufacturing.** [Board checks](tests/pcb-drc.test.ts) use actual outline segments for
  V-score clearance and plated half-holes. Editing a [footprint description](tests/footprint-draft.test.ts)
  preserves the body, silkscreen and placement center. [Parts lists](tests/system-export.test.ts)
  keep distinct values such as 150.1 Ω and 150.4 Ω separate.
- **Connected boards.** [Voltage checks](tests/system-solve.test.ts) still apply when a
  different pad feeds the same input rail. [Measurements](tests/system-reference.test.ts)
  respect transformer isolation. [Falling edges](tests/system-scenarios.test.ts) agree with
  the logic trace and CSV at the exact threshold.

## Phase 8 — System simulation and troubleshooting · 2027-01-01

The [system simulation guide](PHASE-8-SYSTEMS-PLAN.md) walks through the four-board
motor controller. Open **System → Motor controller → Simulate**. The packaged example
reached 1,000 rpm at the 52 ms sample. Its sensor input measured 2.36–2.37 V during
the test window. The motor returned about 7 mA through the indicator after switch-off.
These readings describe the simulation with the example inputs.

- The [fault workflow](ui-checks/workflows/51-motor-controller.json) disconnects the
  sensor lead, checks the failed expectation and blocked export, restores all four checks,
  runs a frequency sweep and opens the physical assembly.
- The [desktop workflow](ui-checks/workflows/52-electron-motor.json) saves version 5
  settings, restarts the app and verifies the restored tests, wiring and assembly archive.
  Version 4 remains available for projects using basic system wiring.
- The [symbol checks](tests/symbol-placement.test.ts) cover block edges, rotations, dense
  pin labels and values. Browser inspection checked 141 connection points across 56
  primitive symbols. A crowded block can grow to keep its pins accessible.
- The unsigned Linux AppImage and Windows installer were built and extracted on Linux.
  Both archives matched the five tested production files and included the five required
  notices. The extracted Linux application replayed startup, blocked export with the
  sensor disconnected, restored it and saved the project and assembly ZIP.

Fit checks use simplified geometry. Cable heating is a steady estimate. See the guide for
unsupported behavior and unverified dimensions. Native Windows execution, macOS packaging
and physical fabrication have not been tested.

## Phase 0–7 audit follow-up · 2027-01-01

- Simulation now distinguishes a valid open circuit from an omitted device. [Incomplete
  models](tests/unsupported-element.test.ts) cannot pass checks. The [transient solver](tests/transient-solver.test.ts)
  covers ideal transformers under load, including center taps. Current balance and sample
  time checks cover relay coils, light-sensitive parts and decimal time steps.
- [Named connections](tests/net-label-checks.test.ts) and direct wires share unit and output
  checks. [Saved tests](tests/simulation-test-world.test.ts) reject broken wire endpoints.
  The inspector recognizes custom pin roles. Replay links to the measured terminal and its net.
- [Schematic symbols](tests/symbol-representation.test.ts) show the ground return on a
  one-lead source, a fixed wire connection for an adjustable wiper and the actual SCR gate
  position. The hierarchy follows the current part settings. The package picker shows the
  taps on a multi-lead source. Gerber pin records use the assembly designators.
- [System checks](tests/system-solve.test.ts) reject invalid block overrides and a load
  with no source. [System export](tests/system-export.test.ts) checks voltages at pads fed
  only through cables. [File → Save](ui-checks/workflows/49-electron-system.json) commits
  the focused cable edit before writing the project.

We built and extracted the unsigned Linux x64 AppImage and Windows x64 NSIS installer
with publishing disabled. Both archives matched their unpacked builds, including five
notice files. Each contained the tested production files and excluded the three
[build-only packages](THIRD-PARTY-LICENSES.md#desktop-packaging-dependencies).
In the extracted Linux app, a one-lead supply exported all three LED circuit connections,
including the ground return. Saving a focused cable length of 35 m wrote 35 m to disk.
Windows execution, macOS packaging and physical manufacturing remain untested.

## Phase 7 complete — Connected boards, 2026-12-30

The [System workspace](PHASE-7-SYSTEMS-PLAN.md) connects versioned board copies through
physical pad assignments. Use a blank system, the two-board example or the System button
in a circuit tab. Bring edits back with **Refresh**. A missing pin or changed package keeps
the wire visible and blocks export until repaired.

- The [manual wiring workflow](ui-checks/workflows/50-connect-board-tabs.json) starts with
  the LED circuit, adds another copy and verifies that the missing return blocks export.
- The [desktop workflow](ui-checks/workflows/49-electron-system.json) checks the signed DC
  current, reverses the plug, verifies export refusal, repairs the wiring, saves, restarts,
  verifies the assembly ZIP and refreshes the indicator board.
- The [solver regressions](tests/system-solve.test.ts) cover changed voltages, source lead
  counts, return paths, overloads and incomplete electrical models. In the example, the
  feed carries about 20 mA and loses about 0.31 mV over a 30 cm length of 22 AWG copper.
- [Archive tests](tests/system-export.test.ts) verify combined documents, per-board copper,
  revalidation at export and refusal of failed boards. The Phase 7 tests cover steady DC with
  a common return. Phase 8 adds system transients, connector and fit checks, and optional
  steady cable heating estimates.

## Phase 0–5 audit follow-up

- **Phase 0** retained its baseline. The transformer, coupling and gate-capacitance regressions
  passed on both Node versions.
- **Phase 1** keeps digital connections digital and records voltage transitions in volts.
  See the [net inspector](tests/net-inspector.test.ts) and [timeline](tests/causal-replay.test.ts) tests.
- **Phase 2** explains a working resistor divider as a passive connection. An incompatible
  connection identifies the first failed step. The [timing panel](tests/timing-graph.test.ts)
  reports unavailable hold timing at 1 V and a finite estimate in the 5 V control.
- **Phase 3** uses the live conflict findings for [network warnings](tests/network-overview.test.ts)
  on built-in, custom and tri-state outputs. Measured zero current counts toward coverage.
- **Phase 4** checks [wire paths](tests/simulation-preflight-wiring.test.ts) for shorted sources.
  A resistor breaks the direct path. Valid junctions and net labels pass the terminal checks.
- **Phase 5** preserves pin units across grouping and enforces pin directions in saved checks.
  The [desktop library workflow](ui-checks/workflows/46-electron-library-recovery.json) verifies
  that saving a new part leaves a damaged library intact and reports the affected part.

## Phase 6 complete — Board integration, 2026-12-30

The inverter output now reaches the resistor through U1 pad 3 and R1 pad 1.
The PCB panel connects schematic pins to package pads, copper and solved readings.
Manual routes survive net renumbering. Changed pin sets, provisional parts and broken
copper block the manufacturing archive. A version 3 file keeps board edits across restarts.
Older builds cannot open those files. Desktop checks opened a version 1 project from
the launcher and a version 2 project through the File menu. Both upgraded files retained
the original trace and via pad IDs.

The [Phase 6 record](PHASE-6-BOARD-PLAN.md) links the acceptance tests and describes
the remaining limits on electrical coverage and controlled-depth milling.
Physical fabrication and bench testing remain separate.

## Editor and project reliability

- Each tab owns its save location. Reopening a file through the launcher focuses the edited tab.
  Conflicting writes and replies from a replaced design are refused. Saves use atomic file replacement.
- Tabs mark unsaved changes, including edits to referenced custom parts and footprints. Closing
  a tab, replacing the circuit or quitting with edits prompts for confirmation. Editing the circuit
  cancels a pending FPGA chip description request. Cancelling Save preserves it. Failed FPGA
  imports keep the original project path. The close dialog restores focus to its launch button.
- While a save runs, the project stays open. Later edits are compared with the completed write.
  Four quarter turns and recalculated light readings leave an otherwise clean project unchanged.
- Opening or importing a replacement starts a new undo history. Import is disabled until drawing
  finishes. Importing a three-part netlist after a 135-part project saved just V1, R1 and GND.
  Conflicting embedded parts and footprints get separate runtime identifiers, preserving the
  original definitions when each project is saved.
- Stopping Open restores the prior file and its outside-change check. A missing drawing sheet
  starts with blank title fields. Invalid sheet settings leave the open project intact. Reimporting
  an identical netlist starts a new unsaved design with the source name.
- Saving back to an existing project checks its contents against the last opened or saved version.
  A conflicting edit or missing file stops the save and leaves the local project available for Save As.
  A per-file lock covers the final comparison and replacement across ChipBlocks instances.
  All 30 same-process and 50 two-process trials had one successful writer and one conflict.
  Other programs can ignore the lock.
- The launcher supports keyboard search across built-in templates at 640×600. At 800×600,
  the editor exposes the full toolbar through **All tools**. Network search matches part types as
  well as identifiers, labels, groups and net names.
- **Add Part** handles searches such as “NPN transistor” and “voltage source”. Keyboard users
  can clear the search or cancel with Enter while the corresponding button has focus.
- In the LED example, selecting three components triggered zero extra solves, down from three.
  Turning off automatic routing recalculates wire resistance. With automatic solving paused, the
  board panel waits for a fresh solve before enabling export.
- Stress sweeps use the routed wire paths and distinguish unchecked points from rating failures.
  A missing ground or an incomplete solve cannot produce a successful sweep.
- **Margins** reuses each solved tolerance corner and flags incomplete readings. Monte Carlo
  counts a board once if any measured rating is exceeded. A three-board regression case catches
  all three failures even though each individual resistor exceeds its limit only twice.
- Margins checks DC operating points only. A 16 V capacitor across 24 V failed on all 500
  sampled boards. The 12 V control passed even with only the capacitor rated. At 15.99 V the
  capacitor was flagged as close to its 16 V limit. Temperature percentages use the available rise above
  ambient in both views. Each sweep shares a five-second budget across its solves, with
  cancellation between solves. Incomplete sweeps do not report a pass.

The dated phase notes below record earlier checkpoints. Use the table above for current test and lint results.

## Phase 5 complete — 2026-12-20

Reusable blocks retain typed pins, nested parameter overrides and tests across desktop restarts,
library reuse and project reload. Electrical checks can measure DC voltage, gain at one frequency
or voltage at a particular time on an isolated block. See the [worked filter example](SIMULATION-TESTS.md#reuse-an-analog-check-in-another-project).

The inspector distinguishes partial power coverage and estimated gate delays. Power sums available
magnitudes. It cannot establish net consumption or conservation. Timing estimates depend on the
specified supply and load, and coverage varies by device. Unsupported models and missing
measurements remain visible. Parameter validation covers editable scalar values and declared units.
It does not establish every physical limit.

The [Phase 5 record](PHASE-5-BLOCKS-PLAN.md) maps each requirement to its verification.
The desktop tests use disposable profiles. Physical hardware validation remains separate.

## Physics truth pins

The physics authority is the implementation's equations, cited device data, standards, and
analytic/regression tests. The game audits are useful for editor UX, teaching, observability, and
debugging patterns only; they are not authorities for electrical behavior.

- Transformer transient core loss: the transient solver models core loss through the changing
  magnetic state, not as a fixed DC resistor. tests/transient-solver.test.ts pins both core loss
  draws nothing under steady DC and core loss draws real power under AC excitation.
- Perfect coupling: k = 1 is accepted consistently. The transient suite checks the turns ratio,
  while tests/ac-loss.test.ts checks the coupled-coil closed form and rejects only values outside
  the physical range.
- FET/JFET high-frequency behavior: declared MOSFET gate capacitance is stamped into the AC
  answer. tests/ac-coverage.test.ts checks the expected capacitive reactance and that it is not
  reported as ignored loss.

## Current implementation checkpoints

- The in-app symbol editor is mounted through the user-part editor
  (src/renderer/App.tsx and src/renderer/user-part-editor.tsx).
- The footprint editor and board workspace are mounted; broader PCB/fabrication parity remains
  explicitly tracked in TOOLCHAIN-ROADMAP.md.
- The in-app transient solver is implemented; optional ngspice integration remains a future
  higher-fidelity path, as stated in PRD.md.
- The eight game audit documents are retained as design-reference findings, with no claim that
  reverse-engineered or observed game behavior is physically authoritative.
- In-app AI is not implemented and is not a shipped feature. No provider SDK, no API-key storage,
  no AI settings, no model call. Circuit explanations are the deterministic Why system
  (src/runtime-why.ts). The app never asks for an API key. BYOK multi-provider and selectable
  No-AI are deferred until an explicit product decision. Do not add a stub chat. Hosted or
  project-paid inference stays out of scope.

## Phase 0 outcome

The original baseline recorded 5,719 tests, documented the editor and added regression coverage
for transformer, coupling and AC gate-capacitance risks. The lint failure recorded at that
checkpoint has since been cleared.

## Phase 1 outcome

The shared runtime contract in src/runtime-contracts.ts now defines stable block, net, terminal,
endpoint, subgraph, diagnostic, and event IDs; typed domains, units, port directions, terminal
roles, analysis states, runtime quantities, diagnostics, repair hints, and causal chains. Block
ports normalize into that contract, solver results carry shared analysis projections, timing reports
emit targeted repair diagnostics, and causal replay attaches trace/timeline events to source,
terminal, net, device-state, and diagnostic links. Net inspection exposes a typed runtime net with
canonical identity, endpoint roles, readings, state, and repair diagnostics. Focused coverage passes
in tests/runtime-contracts.test.ts, tests/net-inspector.test.ts, tests/causal-replay.test.ts, and
tests/static-timing.test.ts.

## Phase 2 outcome

The unified Why system in src/runtime-why.ts and src/runtime-contracts.ts now combines net
inspection, causal replay, run traces, timelines, scope and meter readings, timing reports,
solver warnings, and device-health diagnostics. Explanations preserve the causal path from
source through terminal, net, device state, and output or diagnostic; they identify the first
blocked hop, incompatible connection, missing driver or required input, contention sources,
unsupported-device location, overload, thermal, timing, solver, and measurement causes, and
offer select, connect, or inspect repair actions. Shared state transitions cover ready, active,
waiting, blocked, failed, and complete, and the Why panel is mounted in the relevant inspector,
replay, trace, timeline, scope, and timing views. Focused Phase 2 coverage passes in
tests/runtime-why.test.ts and the affected solver, inspector, replay, timing, meter, and health
suites; final repository gates are recorded above after completion.

## Phase 3 outcome

The Properties panel now shows a searchable Network overview when no device or wire is selected.
It lists wired nets using endpoint labels, source/output and input counts, passive and unknown
counts, recorded endpoint voltage ranges and coverage, maximum recorded wire current, and
per-device power and temperature readings. Missing measurements remain unavailable. Device
connection groups include isolated canvas objects; their membership is structural, not proof
of conduction or electrical support. Design-wide timing uses the existing timing report.

Users can select a group's devices, a net's wires, individual devices, or a wire-only path from
a source/output endpoint. Net and path traversal never joins two terminals through a device
body. Net, group, device, and terminal lists use 50-item pages. Regression tests cover
disconnected terminals, loops, isolated objects, deterministic ordering, partial measurements,
and panel rendering in tests/network-overview.test.ts.

Net and device-group names are now editable annotations, stored on member wires and devices
in optional version-1 circuit-file fields. Names normalize whitespace, discard malformed values,
and have a 120-character limit. Equal names never create an electrical connection. Merged nets
display distinct member names until the user reconciles them; split membership retains its
annotations. Save/load regression tests cover these fields and preserve existing connectivity.

Groups report recorded device power magnitudes, maximum temperature, minimum thermal
headroom, and measurement coverage, counting each device once. Power magnitudes explicitly
include both source delivery and device absorption: their sum is NOT net consumption or an
energy balance. The overview reports structural topology and existing output-contention
warnings without claiming an electrical safety verdict. Wire-current coverage and recorded
canvas-solve provenance are explicit; static timing is separate from live measurements.

Interactive renderer preview verified with the voltage-divider starter: group rename, net
rename, named-net search, and source-to-terminal wire selection opening the correct inspector.
The supply net showed 10 V, 500 µA, and full endpoint/current coverage; unavailable source
temperature stayed unavailable. This was a browser-hosted renderer, NOT a native Electron
save/reopen test. A final renderer check also verified that a renamed supply net survives an
explicit Solve with its 10 V and 500 µA readings unchanged. Final gates are recorded above.
Changed TypeScript/test files pass targeted Biome; repository-wide Biome remains
at the pre-existing 60 errors and 2 warnings.

Group summaries now include recorded endpoint voltage ranges, maximum wire-current magnitude,
coverage counts, and maximum finite static combinational delay from traced register paths
fully contained in that group. Cross-group timing paths are excluded, not attributed to an
arbitrary member. Recorded route length is summed with coverage; it is not a source-to-load
distance. Undeclared active-device pins remain unknown rather than being called passive;
authored pin input/output/power/passive declarations contribute to role counts.

A 20,000-wire chain reproduced a recursive union-find stack overflow. An iterative root lookup
with path compression fixes it without changing union/root selection. The algorithm was
cross-checked against [Princeton's union-find reference](https://algs4.cs.princeton.edu/15uf/WeightedQuickUnionPathCompressionUF.java.html).
The regression checks net membership, structural groups, and a full wire path. A 1,000-terminal
rendering test checks bounded markup and paging controls. Browser interaction with the actual
overview component and 102 synthetic nets verified pages 1–50, 51–100, 101–102, the disabled
last-page Next button, and searching from the last page back to a matching first-page net.
This component test does not claim a 20,000-device full-canvas performance benchmark.

Final persistence checks now write a temporary circuit to disk, reopen it through deserialization,
run the actual App circuit-to-canvas hydration function, and save it again with identical names
and connectivity. This validates the changed save/load code without claiming a native-dialog test.
The integration review found that analog, logic, and mixed dispatch rebuilt wire data without
net names. All three paths now preserve normalized names; tests require successful solves and
identical terminal voltages with and without annotations. The four integration tests pass.

The overview's 16 focused tests now include authored input/output/power/passive/unknown roles,
contention mapping, and invalid timing coverage. A group maximum delay remains unavailable
if any included path has a negative or non-finite delay, with valid/total path counts displayed.
Priority is explicitly not assigned to electrical nets. Reachability currently means explicit
wire connectivity only, not propagation through a device or proof of conduction.

Phase 3 is complete against the Full Plan's network-inspection scope. The final acceptance audit
maps its requirements to the implementation and evidence:

| Requirement | Implementation and verification |
|---|---|
| Named net/subgraph summaries | Editable net and structural device-group annotations; merge/split, normalization, disk roundtrip, real App hydration, and all three solve dispatches covered |
| Driver/load/passive counts and topology | Declared endpoint roles, explicit unknowns, source-connected/no-source status, and existing contention findings; authored-pin and contention regressions |
| Electrical, power, timing, thermal summaries | Recorded readings and static timing with coverage and unavailable states; partial/non-finite data and unique-device aggregation tests |
| Connectivity and reachability | Explicit-wire net membership and wire paths; structural device groups separately labeled; disconnected, cyclic, isolated, and 20,000-wire cases |
| Priority and routing metadata | No invented electrical scheduling priority; recorded route-length coverage and existing per-wire routing/material/resistance inspector |
| Large-design aggregate view | Search and 50-item pagination for nets, groups, devices, and terminals; bounded 1,000-terminal render and interactive 102-net paging check |
| Terminal/device drill-down and optional paths | Endpoint identity buttons select their owning device; group/device/net selection and source-to-endpoint wire selection reuse existing inspectors |

The concurrent default-worker test/build attempt exhausted system memory (six worker errors
and a failed build process); it is NOT counted as passing. The subsequent full suite passed
all 5,741 tests in 399 files with two workers, and the standalone production build passed.
No test coverage was removed. Typecheck, targeted Biome on all 11 changed TypeScript/test
files, and whitespace checks passed. Full-repository Biome still has the separately recorded
pre-existing 60 errors and 2 warnings. Native file dialogs were not newly exercised, and the
large-chain regression is not a full-canvas rendering benchmark.

## Phase 4 complete — 2026-09-19

Unified saved DC, AC, transient, thermal, conservation, and digital checks are mounted
in Tools → Tests and preflight. Existing block waveforms can be imported without
altering their originals. Expectations include tolerance/range, exact point/window,
stable terminal probes, independent/captured provenance, affected targets, and repairs.
Previews copy live inputs, include routed wires and cast light, and refuse incomplete
or unsupported results. Transient capacitor ESR/dissipation-factor omissions now produce
explicit non-passing reports. Physics equations are unchanged.

Verified actual renderer authoring/reruns, expected failures, legacy waveform import,
report navigation, stale detection, and undo. Five disk/hydration/rerun regressions
cover supported and unsupported cases; native dialog click-through is not claimed.
Final full tests, typecheck, production build, and all 23 scoped files pass. Repository
lint remains the unrelated 60-error/2-warning baseline. No commit was made.

See [SIMULATION-TESTS.md](SIMULATION-TESTS.md) for usage and precise model/sampling limits,
and [PHASE-4-TESTING-PLAN.md](PHASE-4-TESTING-PLAN.md) for requirement evidence and gates.
Phase 5 followed this checkpoint. See the completion record above.

### Historical Phase 4 checkpoints

Phase 3 was reverified before proceeding: 75 focused network, persistence, circuit-file,
and contention tests passed, and typecheck passed. The full gate table above records
the Phase 3 completion checkpoint at that time; the gate table now records the final Phase 4 run.

At the first checkpoint, Phase 4 was active; its requirement checklist and implementation sequence are in
[PHASE-4-TESTING-PLAN.md](PHASE-4-TESTING-PLAN.md). The first fix closes reproduced
false-pass paths in saved digital tests: invalid/truncated cycle requests, invalid numeric
inputs, extra expected samples, incomplete traces, and unsettled cycles. Failure reasons
are displayed in the Trace inspector. The digital test and trace suites pass 20 tests;
scoped lint passes. Full-suite verification of this checkpoint is in progress. The
unified system is not yet integrated into the app.

The shared assertion/report model and result adapters now have 24 passing focused tests.
They cover real-engine DC/AC/transient/digital results, explicit tolerances, exact sample
coordinates, sampled timing/settling, signed power integration, KCL, missing data, and
provenance. The RC AC reference accounts for the existing 1 nS numerical ground shunt.
Isolated execution, preflight, unified saved-test authoring/report UI, and final end-to-end
verification remain pending; see the Phase 4 plan for the full unchanged acceptance scope.

The first Phase 4 full-suite run (digital validation changes) completed: 399 files /
5,751 tests passed. Newer shared assertion and isolated-run modules were added after
that run started and are covered separately by 34 focused tests, not by that full count.
DC, transient, and digital test runs now use independent copies; topology preflight
stops invalid connectivity before solving. Actual thermal-limit checks and live-state
preservation pass focused regression tests. AC copy execution, app integration,
persistence, and remaining acceptance checks are still pending.

Isolated AC execution and optional circuit-file test definitions are now implemented and
covered by focused regressions. AC testing reports skipped/unknown models, invalid bias,
ignored declared values, ideal-loss assumptions, and numerical shunts without changing
the existing solver equations. Zero amplitude is testable without fabricating its phase.
The seven affected AC/persistence suites passed 176 tests; the subsequent zero-gain case
passed in the 27-test runner/suite check. Canvas suite state, save/open/undo integration,
stable endpoint-based probes, authoring/report UI, and final full verification are still
pending. File-format tests alone do not establish end-to-end app persistence.
