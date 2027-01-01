# ui-checks — app-aware click-through checks for ChipBlocks

Playwright drives ChipBlocks through real user workflows in two targets: the renderer in the
browser-only dev server (`vite.renderer.config.ts`, the default), and the real Electron app
(`--target electron`, see [Electron mode](#electron-mode)). The runner knows the app: `map/app-map.json` describes every screen it
visits (how to reach it, its ready signal, the region to read, its controls and what they do, its
invariants), and `workflows/*.json` are built from that map. **Coded asserts decide pass/fail.**
Vitest covers unit and integration tests. These workflows exercise the running app.

## Run

```sh
npx playwright install chromium     # once per machine (Playwright-managed browser)
npm run ui-checks:fast              # every workflow, Laya off (the CI-friendly run)
npm run ui-checks                   # every workflow; Laya advisor too if it is configured
node ui-checks/src/run.mjs --workflow gerber-check-led      # one workflow (comma-separate for more)
node ui-checks/src/run.mjs --list                           # workflow names and targets
npm run ui-checks:electron          # the Electron workflows against the real app; Laya too if configured
npm run ui-checks:electron:fast     # the Electron workflows, Laya off
```

The runner starts `vite --config vite.renderer.config.ts --port 5180` itself when nothing is
listening on `--url` (default `http://localhost:5180/`) and stops it at the end (`--keep-server`
leaves it running). Other flags: `--headed`, `--out <dir>`, `--repo <path>`,
`--chrome <exe>` / `CHROME_EXE` (use a specific browser instead of the managed one).
Exit code: 0 = no failures (skips and known issues don't count), 1 = failures, 3 = runner aborted.

Output goes to `ui-checks/runs/<timestamp>/` (git-ignored): `report.md` + `report.json` with one
PASS / FAIL / KNOWN / SKIP line per step and its reason, timings, Laya answers, and for every
failure `artifacts/<workflow>/<step>.png`, `.panel.txt` (region text + accessibility snapshot),
`.dom.html` and `.console.txt`.

## What it covers

Browser target (default):

| workflow | what |
|---|---|
| motor-controller | Step through startup, disconnect the sensor, diagnose and repair it, then inspect AC response and physical fit. |
| connect-board-tabs | Start a system from the LED circuit, reuse the open board and wire its feed and return. Check that export stays blocked until both leads are connected. |
| start-to-new-circuit | start screen, Create disabled until a template is picked, custom name, tab round trip, close tab |
| launcher-search | At 640×600, choose a variant, clear an empty search with Escape, find an LED template across categories, reject a blank name, and create the project with Enter. |
| project-edits | Open All tools at 800×600 and verify pointer access to the temperature field before editing. Check the unsaved marker, focus after cancelling close, reverting an edit, tolerance checks and discarding an edit from the launcher. |
| editor-simulation | At 800×600, find resistor connections, pause live readings, change wire routing, verify board export waits for Solve, resume automatic updates, expand the toolbar, and confirm a missing ground prevents a successful sweep. |
| led-circuit-simulate | LED template (4 parts, 4 wires, 3 nets), Math panel converged (`data-converged`), LED ≈ 2 V / 20 mA, Ohm's law, KCL balanced, Solve with Always on off |
| test-bench | save a check, run → PASS with the actual value, wrong expectation → NOT PASSED, remove |
| block-timing-trace | At 800×600, verify missing and changed timing assumptions, a finite gate delay, low-supply refusal, Trace containment with the toolbar expanded, accessible result rows and invalid input handling. |
| part-picker-search-place | Search for “npn transistor” and check that NPN comes first. Use Tab and Enter to clear or cancel without placing. Check placement, undo, redo, empty results and Escape. |
| pcb-led-panel | `pcb-summary` (data-placed / data-routed / data-drc), DRC clean, Export ZIP enabled with the right tooltip, Board header agrees |
| pcb-export-logic | empty board → Export disabled with the reason, one part, good board → enabled, Export click passes validation |
| gerber-check-led | Gerber check at 1600×1000: plot drawn, no refusal, 9 layer tabs, hidden empty bottom files, benign footer, every control actually clickable |
| gerber-layers | each layer tab (`aria-pressed`, `gerber-counts`, FileFunction / polarity), Stack, zoom + / − / Fit, toggle off |
| gerber-blank | empty board → honest empty state, no refusal |
| content-manager | six PLANNED catalog rows, no installed badges, honesty notes, no registry configured, bridge-less Install message, Close / backdrop, no stray dialog on other screens |
| shortcuts | Ctrl+K opens, defaults (`shortcut-row` data-binding), bare key refused, duplicate refused, Ctrl+J accepted and works, Esc cancels, Reset |
| board-workspace | Blank board opens the Board workspace |
| voltage-divider | Math: 500 µA × 10.00 kΩ = 5.00 V, converged |
| my-projects | My Projects category (the rest is Electron-only) |
| cross-screen-panels | panels open only on the screen on display, and a rebind reaches every open tab |
| hover-help | hover a tool, a palette part, disabled Export ZIP, a Gerber layer tab, a catalog badge, and the registry URL; the tip names each one and goes away on mouse-out |
| hover-help-screens | hover one control on the meter, scope, timeline, canvas, close-project, project browser, Verilog, footprint and part editors, inspector, Bode, reflection, distortion, stress, clipboard, symbol editor, hierarchy, plan, chip, FPGA report, and board 3D; the tip names it and goes away on mouse-out |

After every step the runner also checks that screen's invariants (from the map) and a global
crash watch (error boundary absent, root rendered). Any `console.error` or uncaught page error
fails the step (the dev server's favicon 404 is the one allow-listed message, and only when its
URL really is `/favicon.ico`).

**Skipped in the browser target (needs Electron, reported as SKIP with the reason and the
Electron workflow that covers it):** writing the manufacturing ZIP (`saveFabZip`; the validation
half is still checked), opening / listing saved projects, user templates, installed content packs
and their badges, keybind persistence across restarts, FPGA chip description files (File ▸ Read an
FPGA Chip File…; offline, no network or API key). The Shortcuts and Content Manager panels are
reached through the same window events `main.tsx` broadcasts from the native menus.

Electron target (`npm run ui-checks:electron`):

| workflow | what |
|---|---|
| electron-native-menus | sandbox verified at launch; File / Edit / Settings / Tools / Shortcuts menu structure and accelerators; canvas-only File items grey on the launcher; Tools ▸ Plugin & Content Manager and Shortcuts ▸ View / Change open the panels; Edit ▸ Select All / Copy / Paste / Undo / Redo on the LED circuit; File ▸ Export Netlist… (save dialog default name + filter, file written, report card); cancelling Export Netlist, Export Verilog, and Export GDS writes nothing and shows no export card; Settings ▸ Theme ▸ Slate (radio checked, `--surfaceBase` changes) survives a relaunch |
| electron-save-open-projects | Check Save, Save As, My Projects after relaunch, broken files and separate save locations for each tab. Reopening a file preserves edits. An external change blocks overwriting and Save As recovers the local copy. Test Keep editing during Open, Save and close, and cancelling a save while closing. |
| electron-portable-block | Change an AND gate’s pin contract and a nested transistor parameter. Save a Trace test, restart, reuse the part and verify a changed input fails at the correct cycle. |
| electron-electrical-block | Save an RC filter and its 1 kHz gain check in the parts library. Restart, rerun the check in another project and double the resistance. Verify the original library part stays intact and the changed project reproduces its new gain after restarting with an empty sandbox library. |
| electron-library-recovery | Save a reusable AND gate, damage a nested wire in the sandbox library and try saving a second gate. Confirm the editor names the damaged part and the original file still contains the first gate and damaged wire. |
| electron-board-roundtrip | Save a four-layer LED board with a cavity, reopen it and confirm export is blocked. Remove the cavity, undo and redo, then verify all four copper files inside the ZIP. |
| electron-motor | Save and reopen a version 5 motor system and inspect its test, fit, cable and board reports. |
| electron-system | Reverse the two-board example, check export refusal, repair it, save and reopen it, inspect the assembly archive and refresh an edited board. |
| electron-board-package | Assign a real footprint to a grouped resistor, reopen it and hand-route its output. Save a via on the pad, restart and remove the offending via while keeping the trace. |
| electron-project-replacement | Open another project and verify Undo cannot restore the old circuit. Check that all 500 sampled boards flag a 16 V capacitor across 24 V. Save two projects with conflicting custom parts, check that the second gets a blank title block and verify a failed chip import keeps the save location. |
| electron-user-templates | File ▸ Save as Template → toast + `~/.chipblocks/user-templates.json`; listed under My templates ("4 parts · schematic"); survives a relaunch; start a project from it; delete asks to confirm, then empties the file |
| electron-content-packs | three packs built at test time with a throwaway ed25519 key (signed MIT, signature broken after signing, GPL-3.0); signed install from a local file → ENABLED badge, trust note, `libraries/<id>/pack.json` + `index.json` (valid-untrusted / match); bad signature and copyleft refused; disable / enable badges; the pack's part in the picker; survives a relaunch; tampered pack.json → `ENABLED · NOT LOADED` + SHA-256 mismatch note; uninstall |
| electron-trusted-publisher-pin | real `~/.chipblocks` snapshotted first (names, sizes, mtimes; read-only); a signed local pack installs valid-untrusted with no pin file; Trust this publisher… → Confirm trust → `valid-trusted`, "1 publisher key pinned", and `{home}/.chipblocks/trusted-publishers.json` (sandbox) holds exactly that key; still pinned after a relaunch; Stop trusting → the key leaves the file; the real `~/.chipblocks` is unchanged after every step |
| electron-registry-install | a local test registry built in the sandbox (file:// index, four packs, each with its own throwaway ed25519 key, no network); Save + Load the index URL (four packs listed, nothing installed, `content-registry.json` in the sandbox); bad SHA-256, signature broken after signing, and an index naming a different publisher key are each refused with their own reason and leave no `libraries/` folder; the good pack installs ENABLED / valid-untrusted / `acquiredFrom: registry` and `libraries/` holds only `index.json` + `reg_good/pack.json`; the three refusals again leave it unchanged; the pack's part is in Add Part; real `~/.chipblocks` unchanged |
| electron-pack-install-two-tabs | install one pack from the home tab and another from a project tab, then disable the first from the home tab (whose Content Manager read the index before the second install): `index.json` keeps both packs with the right enabled flags; real `~/.chipblocks` unchanged |
| electron-pinned-key-change | install and pin a signed pack; a file with the same pack id signed by another key, and an unsigned one, are refused with the reason and leave `index.json` and `pack.json` as they were (no temp files left); unpinning keeps the pack ENABLED and then lets the other key replace it as valid-untrusted; a broken `trusted-publishers.json` is reported after relaunch, no key counts as pinned, and a trust click does not overwrite the file; real `~/.chipblocks` unchanged |
| electron-tampered-pack-untrusted | a signed pack is installed with its signature kept in `pack.json` (signer key checked) and pinned; after a relaunch it is re-verified from the file and still trusted; editing the pack (with the index hash rewritten to match), stripping its signature (what a pack from before this change looks like), changing only the publisher key in `index.json`, and forging an unsigned pack's index row as signed by the pinned key each load as `unverified` with the reason and no pin button; a reinstall verifies it again; real `~/.chipblocks` unchanged |
| electron-content-lock | a second ChipBlocks window is a second process on the same `~/.chipblocks`; with `content.lock` held by a live process the install is refused after the 5 s wait ("Another ChipBlocks window (process N) is changing installed packs or publisher pins right now. Nothing was written.") and nothing is written; a lock left by a process that has exited is taken over and the install lands; installs and disable leave no lock behind; real `~/.chipblocks` unchanged |
| electron-content-refresh | with the panel left open, another window's changes to `index.json` (disable, enable, uninstall) show at once: main watches `~/.chipblocks` and every tab re-reads; real `~/.chipblocks` unchanged |
| electron-pin-seal | pinning seals the pin list in `trust-seal.json` with safeStorage (protection `os`, encrypted, in the sandboxed test profile); a key added to `trusted-publishers.json` outside ChipBlocks makes every pin untrusted with the reason, live and after a relaunch; pinning again saves a new list with only the confirmed key; a replaced seal is reported; real `~/.chipblocks` unchanged |
| electron-pack-rollback | 1.1.0 and 1.0.0 signed with one throwaway key; installing 1.0.0 over 1.1.0 is refused; swapping the signed 1.0.0 file in with the index row rewritten to match loads as `ENABLED · NOT LOADED` / `unverified` with the rollback reason; reinstalling 1.1.0 verifies; after an uninstall 1.0.0 installs; real `~/.chipblocks` unchanged |
| electron-key-rotation-confirm | a pack installed from a pinned key (throwaway key) is updated by a file signed with a new key that carries a key rotation made by `scripts/pack-key-rotation.mjs`; it installs as `valid-untrusted` with the new key in `index.json` and the rotation kept in the signed `pack.json`; the pins still hold only the old key; the row shows "Publisher key changed: <old fp> → <new fp>, signed by your pinned key." instead of the plain pin button, also after a relaunch; Cancel writes nothing; confirming pins only the new key, removes the old one, and re-seals `trust-seal.json` (encrypted); after a relaunch it is still trusted and not asked again; real `~/.chipblocks` unchanged |
| electron-key-rotation-refusals | with key A pinned: a rotation from an unpinned key (B → C) is refused as not leading back to the pinned key; a rotation whose pack list was edited after signing, and one the new key did not countersign, are refused as forged or not countersigned; a file from another key with no rotation gets the existing pinned-key-change refusal; a valid A → N rotation is confirmed; then a rotation from N back to the retired key A is refused; every refusal leaves `index.json` and the pins as they were; real `~/.chipblocks` unchanged |
| electron-key-rotation-shared-key | two packs signed by key A, pinned; moving one to key N and confirming keeps A pinned because the other pack is still signed by it, and says so; a rotation from A that reuses sequence 2 is refused as old or reused; sequence 3 installs untrusted and asks for confirmation; real `~/.chipblocks` unchanged |
| electron-keybind-persistence | rebind Shortcuts panel → Ctrl+J and Rotate → T; `userData/keybinds.json` and the native menu accelerator follow; relaunch; Ctrl+K is dead and Ctrl+J opens the panel; Reset; defaults survive a relaunch |
| electron-fab-zip | PCB panel on the LED circuit; cancelled Export ZIP writes nothing; Export ZIP saves through the dialog with the "manufacturing ZIP saved — …" note; the ZIP is parsed (central directory, sizes, CRC-32): copper/mask/silkscreen/Edge_Cuts Gerbers with FileFunction, the PTH Excellon drill (`M48`), job file, BOM, placement, netlist, validation report, README, stackup, none empty |
| electron-fpga-chip-description | Open the iCE40-384 chip file, then change the ambient temperature to cancel the pending description request. Reopen the chip file, choose the description and verify that decoding works without another description prompt, even after relaunch. |
| electron-https-registry-live | a real https registry on `127.0.0.1` (random port) with a self-signed localhost cert made at test time; only the test Electron trusts it, through `NODE_EXTRA_CA_CERTS` pointing at `{sandbox}/test-ca.pem` (nothing goes into the OS cert store, no shipping code changed for trust); Save + Load the https index (3 packs, nothing installed); a download whose socket is destroyed half way is refused ("did not complete (terminated: …)") with no badge and no `libraries/` folder; a bad SHA-256 is refused with the expected and actual hashes; the good pack installs ENABLED / valid-untrusted and `libraries/` holds only `index.json` + `https_good/pack.json`; both refusals again leave it unchanged with no temp files; an https index listing a file:// download is refused; the server log shows each request; real `~/.chipblocks` unchanged |

**Not covered by either target** (listed in `map.electron.notCovered` and in the Electron report):
the other imports / exports and Compile to iCE40 (listed and reachable, not driven end to end),
View-menu window roles, accelerators delivered by the OS menu (checked on the menu items instead),
the look of real native dialogs (stubbed), the registry download from a real remote https host (workflow 30 uses a local
self-signed server; plain http is refused by the app), and the packaged electron-builder build.

## Electron mode

Run the desktop workflows from a graphical session with OS-backed secret storage available.
On Linux, unlock the session keyring or wallet before running the publisher pin and rotation
workflows. They check that Electron can store an encrypted seal in the temporary profile.

```sh
npm run ui-checks:electron                                   # = run.mjs --target electron (Laya if configured)
npm run ui-checks:electron:fast                              # = run.mjs --target electron --no-laya
node ui-checks/src/run.mjs --target electron --workflow electron-fab-zip --keep-sandbox
```

- **Build.** The runner launches the built app in `out/` (`out/main/main.js`, renderer over
  `file://` with the production CSP), not a dev server. It runs `npx electron-vite build` (~20 s)
  first when `out/` is missing or older than anything in `electron/`, `src/`, `schemas/`,
  `electron.vite.config.ts` or `package-lock.json`. `--build` forces a rebuild, `--no-build` uses
  `out/` as is. The repo's own `electron` package is the binary. Let `npm run check` finish
  before starting this suite. Its final build replaces the renderer files that Electron reads
  on each relaunch.
- **Isolation, no app hook.** Each workflow gets a fresh `os.tmpdir()/chipblocks-uic-*` sandbox.
  `src/isolate.cjs` is preloaded into the main process (`electron -r isolate.cjs .`) and calls
  `app.setPath` for home, appData, userData, documents, desktop and downloads before
  `electron/main.ts` runs (it throws if `CHIPBLOCKS_UIC_SANDBOX` is missing rather than fall back);
  `HOME` / `USERPROFILE` point at the sandbox too. After launch the runner reads every guarded path
  back from the main process and kills the app before any step if one is outside the sandbox. So
  the real `~/.chipblocks`, keybinds and localStorage are never read or written. Nothing in
  `electron/` was changed for testing. The sandbox is deleted afterwards; it is kept (path in the
  report) when a workflow fails or with `--keep-sandbox`.
- **Dialogs.** The `dialog` action queues answers to native file dialogs. The runner cancels
  unexpected file dialogs and fails the step. Use `dialog.messageButton` with the exact button label
  (such as `Keep editing`) to answer the next message box. A missing button fails the step.
  The runner records error and message boxes and requires a `dialogs` assertion for each.
- **Native menus.** `menu: "File ▸ Export Netlist"` clicks the real `MenuItem` in the main process
  (disabled items are refused) and then waits two animation frames, since a person can't pick two
  menu items in one frame. `menuItem` asserts read label, enabled, checked, accelerator and submenu.
- **Restart.** `relaunch` closes the app and starts it again on the same sandbox.
- **Test TLS.** A workflow with `"httpsTestCa": true` gets a self-signed EC P-256 cert for
  `localhost` / `127.0.0.1` made at test time (the key stays in memory). Only the cert is written,
  to `{sandbox}/test-ca.pem`, and only the spawned test Electron gets `NODE_EXTRA_CA_CERTS` pointing
  at it (the session refuses a CA file outside the sandbox). Any inherited `NODE_EXTRA_CA_CERTS`,
  `NODE_TLS_REJECT_UNAUTHORIZED`, `SSL_CERT_FILE` and `SSL_CERT_DIR` are removed from the app's env.
  Nothing is added to the OS cert store and the app's fetch keeps full certificate checks;
  `tests/https-registry-download.test.ts` proves the production path refuses an untrusted cert.
- Window: 1440×900 content (`map.electron.window`), background throttling off. Workflows carry
  `"targets": ["electron"]`; browser workflows have no `targets` (= browser) and are not run in
  Electron mode.

## How it drives

- Waits on ready signals from the map, never on sleeps; asserts poll up to 5 s.
- The runner checks the hit target with `elementFromPoint` up to three times before reporting
  a covered or off-screen control as `unreachable`. A click can run a full project load and solve,
  so it uses the screen readiness timeout. A timed-out click fails the step without sending it again.
- If Electron reports that it garbage-collected a pending read result, the runner logs the loss
  and repeats that read once. This applies to profile paths, dialog history, menu state and the
  window title. It never repeats a menu action or adds a second dialog answer.
- Fresh browser context (browser) or fresh app + sandbox (Electron) per workflow. Hidden
  (display:none) project tabs are ignored.
- Failure categories: `assert` / `invariant` (the app didn't do what the map says),
  `unreachable`, `console` (in Electron also main-process errors, prefixed `[main]`), `crash`,
  `dialog` (an unexpected error / message box or unqueued file dialog), `precondition`, `driver`
  (the runner couldn't drive — should be zero).

## Known issues

A step can carry `"knownIssue": "<short id or link>"`. If it still fails, it is reported as
KNOWN with full evidence but does **not** fail the run; if it passes, the report says the tag can
be removed.

None are open. Cancelling File ▸ Export Netlist… used to show "Exported N parts to a netlist"
(`export-report-ignores-cancel`); that step is now a normal assert, and Export Verilog and Export
GDS are cancelled the same way.

## Laya advisor (optional)

Laya can grade a screen's panel text alongside the asserts. It never gates: it only raises a
"take a look" note when it disagrees with an assert at confidence ≥ 0.9. It is off unless a
sidecar is configured:

```sh
LAYA_SIDECAR=/path/to/laya_sidecar.py LAYA_PYTHON=/path/to/python npm run ui-checks
# or: node ui-checks/src/run.mjs --laya-sidecar <script> --laya-python <python>
```

One warm sidecar per run; one batched request per checkpoint with all of that screen's
questions; English model; panel text only, known-benign text removed, capped at 1200 chars
(`--laya-raw` keeps the benign text). `--no-laya` forces it off. Both targets ask Laya the same
way: Electron workflows carry `laya: true` checkpoints too (Content Manager, Shortcuts, PCB panel,
workspace), and `npm run ui-checks:electron` turns Laya on when a sidecar is configured.

The state has to fit Laya's real input: 512 tokens for question + answer options + state, which
leaves at least 465 tokens of state (`LAYA_STATE_TOKENS`). Laya does not refuse a longer state; it
silently drops the end. Characters are not a safe proxy (dense net lists run 2.3 chars per token), so
`compactForLaya` also holds an upper token estimate (`estimateLayaTokens`, checked against the v2
tokenizer on 898 real states) under that room. A plain line over 200 chars is cut there exactly as
before (the v2 checkpoint was fine-tuned on that format). A line with an alert (refusal,
`NOT LOADED`, error, untrusted, …) is kept whole up to 600 chars, is otherwise shortened only by
whole sentences, never loses an alert sentence, and has its hex digests shortened to 8 characters.
An over-long state drops plain lines before alert lines (the line just above an alert, which names
the pack or file, stays). A refusal therefore reaches Laya as the sentence the app showed, not as
its first 200 characters.

## Files

| path | what |
|---|---|
| `map/app-map.json` | screens, controls, ready signals, regions, invariants, Laya questions, macros, crash watch, alarm words + known-benign text, console allow-list, Electron-only features, remaining data-testid wishlist |
| `workflows/NN-name.json` | `targets` (default `["browser"]`); steps: `pre` → `do` → `expect`; `screen` adds that screen's invariants; `laya: true`; `requires: ["electron:…"]`; `target` + `targetNote` (skip a step on the other target); `independent`, `continueOnFail`, `knownIssue`; `httpsTestCa: true` (Electron: test cert + `NODE_EXTRA_CA_CERTS`) |
| `src/run.mjs` | CLI, dev-server / Electron lifecycle, step loop |
| `src/electron.mjs` | build check, sandbox, `_electron` launch, isolation check, dialog stubs, native menu access |
| `src/isolate.cjs` | main-process preload that points every app folder at the sandbox |
| `src/pack-fixture.mjs` | content packs signed with a throwaway in-memory ed25519 key; a local file:// test registry (good / bad SHA-256 / bad signature / wrong publisher key) |
| `src/https-fixture.mjs` | self-signed test cert (pure `node:crypto` DER, EC P-256, SAN localhost + 127.0.0.1) and a local https registry on 127.0.0.1 (good / dropped mid-download / bad SHA-256 / an index with a file:// download), with a request log |
| `src/home-guard.mjs` | read-only before/after snapshot of the real `~/.chipblocks` (names, sizes, mtimes) |
| `src/zip.mjs` | dependency-free ZIP reader (central directory, inflate, CRC-32) |
| `src/engine.mjs` | selectors, regions, polling asserts, hit-tested clicks, console watch, artifacts, Laya checkpoint |
| `src/laya.mjs` | Laya sidecar client |
| `src/report.mjs` | Markdown + JSON report |

Selectors: `"screen.control"` refs, `{role, name | nameRe, exact, within}`, `{testid, textIs}`,
`{text | textRe}`, `{css}`, `{label}`; `{placeholders}` filled from a step's `with`.
Placeholders also take the Electron paths `{sandbox}`, `{home}`, `{userData}`, `{files}`, `{out}`
and the repo's `{fixtures}`.
Regions: `{locator}`, `{anchor, contains, up}`, `{leafRe}`.
Asserts: visible, absent, count, enabled, disabled, checked, pressed, focused, value, attr,
attrNumber, text, numbers, clickable, contained (the full box of `sel` fits inside `within`), noAlarms, not, all, any, implies, iff, equalsVar;
Electron: menuItem, windowTitle, dialogs (this step's), file (exists / size / regex / JSON paths),
zip (entries by name, size, first bytes, content), dir (a folder's exact entries),
realHomeUnchanged (the real `~/.chipblocks` matches a `realHomeSnapshot`), httpsRequests (how many
requests the test https server logged for a path, `min` / `max`).
Actions: open, macro, waitReady, ifVisible, goto, click, dblclick, fill, select, type, press (optional `sel` to focus a control),
dispatch, waitFor, capture, setViewport, mouseClickAt, settle; Electron: menu, dialog
(`open` / `save` / `cancel` / `messageButton`), relaunch, writeFile, editFile,
makeResistorGrid (`path` and `count` create a circuit for staged loading),
makePack (`keyVar` → `{keyVar}`, `keyName` signs several packs with one in-memory key),
makeRegistry (sets `{registryUrl}`), startHttpsRegistry (`httpsTestCa` workflows only; sets
`{registryUrl}`, `{registryFileIndexUrl}`, `{registryOrigin}`; stopped after the workflow), tamperInstalledPack (edit an installed pack.json, or put another file in its place with `replaceWith`, and/or its index row in the sandbox home, and rewrite the row's contentHash), writeContentLock (`live` / `dead`: a `content.lock` held by another process, sandbox only), realHomeSnapshot (all writes stay inside the sandbox). `goto` reloads the window in Electron.
