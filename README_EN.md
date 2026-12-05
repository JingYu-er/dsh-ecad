# dsh-ecad

[![license](https://img.shields.io/github/license/JingYu-er/dsh-ecad)](LICENSE)
[![version](https://img.shields.io/badge/version-0.1.2-orange)](https://github.com/JingYu-er/dsh-ecad)

Hardware-side DSH plugin for STM32 projects: schematics, PCB, fabrication files, cost and checks. It is the sibling of the firmware plugin `dsh-stm32`; the two exchange facts through `<project>/dsh/mcu.json`, their tool names do not overlap, and both can be installed together.

Scope runs from "write a `source.project.json` (or a hand-drawn `.kicad_sch`, or the legacy `circuit.tsx`)" to "hand out Gerbers you can send to a board house, plus a BOM": parts and footprints come from the KiCad official libraries (falling back to the LCSC product page), the plugin writes the schematic itself (no tscircuit dependency), the PCB is built in KiCad from the schematic netlist, placement and routing use KiCad ecosystem tooling, and the checks and cost figures are computed here.

## Split with dsh-stm32

| | dsh-stm32 (firmware) | dsh-ecad (hardware) |
| --- | --- | --- |
| Owns | toolchain, `.ioc` transactions, project creation, generate, build, flash, debug, UART/RTT | parts and footprints, schematic, PCB, fabrication files, BOM/cost, EMC/thermal/impedance checks |
| Schematic | read-only: parse, pin table, rule check, review, `.ioc` draft | read-write: generate, hand-drawn layer, absorb edits back into the source |
| Fact file | writes `dsh/mcu.json` (`dsh-mcu/1`) | reads `mcu.json`; `board.json` is the planned reverse channel |

The settings page has a read-only **Circuit design toolchain** section: KiCad (`kicad-cli`/`bun`/`python`), the shared tscircuit runtime (legacy route only), KiCadRoutingTools, poppler and KiCad IPC (`kipy`) readiness, each with the fix for whatever is missing. It never installs anything or edits projects.

Both plugins vendor the shared core (KiCad parsing, project layout, toolchain discovery, atomic writes) instead of depending on a common package.

## Capabilities

- **Schematic**: parse KiCad 10 `.kicad_sch` (instance transforms, sheets, nets), emit SVG and a netlist diff; the hand-drawn layer supports wires, labels, cloning, moving and placing new parts, stored in the drawing itself rather than the generated directory. A hand-written model (`hardware/schematic/source.project.json`) is emitted straight to a schematic by `ecad_sch_emit` — no tscircuit involved.
- **PCB**: placement looks at `circuit.json` first and otherwise uses the netlist exported from the schematic (MCU centered, connectors on edges, small parts next to the large one they serve); routing via KiCadRoutingTools; local edits via the official KiCad IPC when the editor is running.
- **Fabrication**: Gerber and drill review as SVG; STEP/GLB export; DXF outline and mounting holes; JLC process floors written into `.kicad_dru`.
- **Checks**: ERC/DRC/DFM, netlist-to-PCB gate (including hand-drawn differences), EMC (current capacity, return path coverage, crosstalk, differential spacing), stackup and impedance, power budget, 3D model coverage.
- **Cost**: BOM grouping (primary LCSC part plus alternatives), on-demand LCSC price and stock lookup, component cost total. When `circuit.json` is absent the BOM is built from the schematic instead — references, values and footprints, with no LCSC codes and no prices.
- **Parts**: search by MPN, parameters or LCSC code; import a footprint by code (KiCad library first, LCSC page as fallback); the 3D model referenced by the footprint is copied into the project too.

## Install

```bash
dsh plugin --profile desktop add dsh-ecad
```

Fully quit and restart DSH afterwards; the plugin layer is only loaded at process start.

- Verify: `dsh plugin --profile desktop why dsh-ecad` reports `0.1.2`
- Remove: `dsh plugin --profile desktop remove dsh-ecad`, then restart

External dependencies (each tool states what is missing):

| Dependency | Used for | Without it |
| --- | --- | --- |
| KiCad 10 (`kicad-cli`, `pcbnew`, official libraries) | project generation, ERC/DRC, Gerber, 3D, footprint and symbol libraries | build and checks unavailable |
| Node.js + shared runtime (tscircuit) | legacy route only: compiles `circuit.tsx` into a KiCad project; the source route does not need it | on the legacy route the first build says how to install; lives in `~/.dsh-ecad/ecad-runtime`, one copy per machine (the plugin no longer installs it from P4 on) |
| KiCadRoutingTools | autorouting | routing step is recorded as skipped, not failed |
| poppler (`pdftotext`) | datasheet text and tables | PDF tools report where to get it |

## Quick start

Route A (recommended, no tscircuit):

```
1. ecad_init        create hardware/{circuit,kicad,libs,out}; with a hand-written model, no circuit/package.json is written
2. write hardware/schematic/source.project.json (parts + nets + functional blocks, format in docs/source-project.md)
3. ecad_sch_emit    emit the .kicad_sch directly (internally: model -> emitter -> 8 criteria -> kicad-cli netlist endpoint reconciliation)
4. ecad_design      one shot: build (emits the schematic first when a source exists) -> merge pads -> export libs -> ERC -> DRC -> DFM -> STEP -> Gerber
```

Route B (the old tscircuit route, still kept):

```
1. ecad_init        create the hardware/circuit workspace in the project
2. write hardware/circuit/index.circuit.tsx (tscircuit source)
3. ecad_build      produce hardware/circuit/dist/<name>/kicad/*.kicad_pcb + .kicad_sch
4. ecad_design     as step 4 of route A (builds the legacy way when no source exists)
```

Schematic emission also works from the command line: `node scripts/emit-from-source.mjs --project <project> --out <dir> [--force] [--json]` (exit codes 0/1/2, CI friendly).

Nothing is guessed: a `jlcpcb:C<code>` in `index.circuit.tsx` decides the BOM part, and the footprint name decides the PCB footprint. When a footprint is missing, `ecad_part_import` copies it from the KiCad library and only falls back to converting the LCSC page; if both fail the error carries both reasons.

## Tools (56)

### Project and build

| Tool | Purpose |
| --- | --- |
| `ecad_init` | create `circuit/`, `kicad/`, `libs/`, `out/` under `hardware/`; with a hand-written model it only creates the directories, otherwise it writes the tscircuit `package.json`; installs no dependencies |
| `ecad_build` | build the tscircuit source only: run `tsci build --kicad-project --svgs` with KiCad's bun, producing `circuit.json`, SVGs and the KiCad project; hand-written-model projects go through `ecad_sch_emit` / `ecad_design` |
| `ecad_check` | ERC and DRC over the generated project, condensed with notes and DFM |
| `ecad_libs` | extract embedded footprints/symbols into `hardware/libs` and register the tables |
| `ecad_design` | nine-step pipeline: precheck → build → merge pads → export libs → ERC → DRC → DFM → STEP → fabrication files (optional routing) |
| `ecad_step`, `ecad_export`, `ecad_package` | STEP; Gerber/drill/pos (pours are really re-filled through pcbnew before export, CPL shifted to the board origin, Y up), plus a bundle zip with `bundle: true` (Gerber + drill + CPL + BOM + manifest); delivery zip with self-check |
| `ecad_layout_fix` | put workspace and project config files back where they belong |

### Schematic

| Tool | Purpose |
| --- | --- |
| `ecad_sch_read` | sheets, symbols, pin nets, netlist, module blocks |
| `ecad_sch_pins` | per-pin nets plus CubeMX alternate-function candidates |
| `ecad_sch_check` | rule check (plus the 8 text criteria of the acceptance script), optionally against the PCB and `.ioc` |
| `ecad_sch_emit` | emit a schematic straight from the hand-written model (`source.project.json`): model → emitter → 8 criteria → endpoint reconciliation; no tscircuit dependency (writes files) |
| `ecad_sch_redraw` | re-draw: read → netlist → vendored builder writes a new schematic, with the 8 criteria and a pin-partition check (writes files; refuses to overwrite) |
| `ecad_sch_review` | read, check, reconcile with `.ioc`, draft the configuration |
| `ecad_sch_to_ioc` | convert connections into an `.ioc` draft with confidence |
| `ecad_sch_draw` | hand-drawn layer: seed, wire, label, clone, move, remove, place |
| `ecad_sch_edit` | instruction-based edits replayed after every build |
| `ecad_sch_import` | absorb KiCad edits back into the legacy `index.circuit.tsx` source by netlist diff (coordinates are not kept) |
| `ecad_sch_sync` | add hand-placed parts to the board, footprints from libraries |

### PCB and fabrication

| Tool | Purpose |
| --- | --- |
| `ecad_pcb_place` | netlist-driven placement: `circuit.json` first, otherwise the netlist from the schematic; MCU centered, connectors on edges, small parts next to the large one, 0.6 mm courtyard gaps |
| `ecad_pcb_autoroute` | KiCadRoutingTools routing, dry run by default, backup before apply |
| `ecad_pcb_ortho` | diagonal-share check; lists long diagonals that could become L-shaped and what blocks them (read-only) |
| `ecad_pcb_widen` | widen thin tracks toward the target width; lists the ones that do not fit, plan only until `apply` |
| `ecad_pcb_route` | legacy nearest-neighbour router, kept for comparison |
| `ecad_pcb_ipc` | official KiCad IPC; opens `pcbnew` and waits when KiCad is not running |
| `ecad_pcb_render` | board SVG with layer toggles |
| `ecad_pcb_gerber` | read exported Gerber and drill files back as one image |
| `ecad_pcb_3d` | 3D preview PNG and GLB/STEP export; missing models are named |
| `ecad_pcb_swap` | swap a footprint for a library part, keeping nets by pad number |
| `ecad_mech` | outline size, mounting holes, edge distance, DXF export |
| `ecad_stackup` | JLC stackups by copper count, widths for 50/90/100 ohm |
| `ecad_impedance` | write impedance targets as `.kicad_dru` width/gap rules |

### Checks and cost

`ecad_netgate`, `ecad_emc`, `ecad_pcb_layout`, `ecad_pcb_routing`, `ecad_pcb_links`, `ecad_power`, `ecad_bom`, `ecad_brief`, `ecad_symbol_footprint`, `ecad_verify`, `ecad_pcb_reference`, `ecad_pcb_bus`, `ecad_pcb_silk`, `ecad_pcb_candidates`, `ecad_pcb_escape`, `ecad_pcb_diff`, `ecad_pcb_layers`.

### Parts and datasheets

`ecad_part_import`, `ecad_part_search` (a package token in the query such as `SOP8`/`SOT-23` is parsed out and ranked: matches first, unknown-package kept, mismatches last), `ecad_ds_fetch`, `ecad_ds_list`, `ecad_ds_lookup`, `ecad_pdf_read`.

## Hardware console

The `conversation.view` tab "硬件台" (Hardware console) sits next to the firmware plugin's debug console. Tabs: overview, events, flow chart, circuit design, faults; the console opens on "circuit design" (a board, not the firmware serial log). "Circuit design" holds board view ("2D board" / "3D solid" buttons; the solid view loads the GLB that `kicad-cli pcb export glb` writes and renders it with three.js — orbit, zoom, pan, and highlight, falling back to a box sketch without WebGL; clicking a BOM reference or a layout finding highlights it), BOM, power budget, stackup, consistency, EMC, mechanical, 3D preview, fabrication files and part search. Turns that ran design / DRC / routing / placement / layout-check / board-view also get a turn-tail summary card in the conversation; details stay in the console. Project selection is per session; the status bar shows plugin version, route count and a "newer build available" hint.

## Project layout

```
<project>/
  dsh-stm32.conf            project description (name / mcu / ioc / build / firmware), shared with the firmware plugin
  dsh/mcu.json              MCU facts written by the firmware plugin (dsh-mcu/1)
  hardware/
    circuit/                legacy tscircuit source and output (index.circuit.tsx, dist/)
    kicad/                  generated KiCad project (rewritten by every build, read-only)
    schematic/              source and hand-drawn layer: source.project.json (hand-written model) / schematic.kicad_sch (hand-drawn, never overwritten by builds)
    libs/                   imported footprints, symbols, 3D models
    out/                    Gerber, STEP, GLB, PNG, DXF, BOM
  .dsh-stm32/               workspace index and backups (shared)
```

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `DSH_ECAD_HOME` | `~/.dsh-ecad` | user-level dir: runtime, datasheet and price caches, footprint cache, evidence |
| `DSH_ECAD_PCB_SOURCE` | `auto` | board source: `auto` takes the netlist when a `.kicad_sch` or a hand-written model exists (falling back to tscircuit only when it does not); `netlist` forces the netlist; `tscircuit` rolls back to the legacy route |
| `DSH_ECAD_ECAD_RUNTIME` | `<DSH_ECAD_HOME>/ecad-runtime` | legacy tscircuit shared runtime, one copy per machine; the plugin no longer installs it from P4 on |
| `DSH_ECAD_ECAD_AUTO_INSTALL` | `ask` | no longer triggers an install (parsed for compatibility) |
| `DSH_ECAD_OFFLINE` | — | `1` disables network access (search, prices, datasheets, LCSC footprints) |
| `DSH_ECAD_FOOTPRINTS` | — | override the footprint cache directory |
| `KICAD_PYTHON`, `DSH_KICAD_PYTHON` | bundled KiCad python | interpreter for `pcbnew` and IPC scripts |

The legacy `DSH_STM32_*` names are still read (the new name wins), and `~/.dsh-stm32/config.json` is used when `~/.dsh-ecad/config.json` does not exist.

## Known limits

- Autorouting is an aid: it connects everything and keeps DRC clean, but the routing quality is not hand-routed quality; the plugin aims for "connected plus checked", not a replacement for manual routing.
- The router follows the JLC process floor (0.127 mm for 1-2 layers, 0.10 mm for 4+ layers, minus a 0.003 mm quantization margin); a uniform 0.2 mm class needs manual widening. Requested and measured values are both reported (`clearance.minUsedMm`); `strictSizes: true` makes it fail instead of shipping a downgrade.
- Multi-layer is only verified down to "planes + outer-layer signals": 4/6 layers get ground and power planes first, then signals on the outer and spare inner layers; whether every inner layer is used still depends on the router.
- KiCad 10's IPC can write schematic items but cannot read them, so reading uses this plugin's own parser; "Update PCB from Schematic" still requires KiCad opened through the project manager.
- 3D coverage depends on the models the footprints reference (the legacy tscircuit output does not guarantee one per footprint); missing models are named instead of faked.
- `hardware/schematic/` is the human drawing: builds never overwrite it, and it does not flow back into the legacy `circuit.tsx` unless `ecad_sch_import` is run.
- One active project per panel session.
- Most thoroughly verified on Windows; toolchain discovery for Linux/macOS is path-separated but not tested to the same extent.

## Verification

```bash
npm run typecheck
npm run build
node test/run-units.mjs     # 22 suites / 279 pass (incl. tool contract and schema-subset guards)
npm run test:pack
npm run test:size           # needs export npm_config_cache=/tmp/npmcache
```

## Credits

- [KiCad](https://www.kicad.org/): project format, `kicad-cli`, `pcbnew`, IPC.
- [KiCadRoutingTools](https://github.com/alphapixels/KiCadRoutingTools) (MIT): grid router.
- [tscircuit](https://github.com/tscircuit/tscircuit) (MIT): the legacy/optional route from `circuit.tsx` to a KiCad project; the default source route does not use it.
- [uPesy/easyeda2kicad.py](https://github.com/uPesy/easyeda2kicad.py) `CMD_FOOTPRINT.md`: the factual reference for LCSC footprint fields and layer numbers (documentation reference, no code copied).

## License

Apache License 2.0, see [LICENSE](LICENSE). The package bundles three.js (MIT); its copyright and
license notice is retained in [NOTICE](NOTICE) and in the banner of `lib/viewer.bundle.js`. External
programs that the plugin drives but does not distribute (KiCad, KiCadRoutingTools, tscircuit — the
legacy route, poppler) keep their own licenses.

## Docs

- [Reading guide](docs/reading-guide.md) (usage and maintenance)
- [Development notes](docs/development-notes.md) (hardware entries from S90; S1–S89 belong to the pre-split firmware side)
- [Schematic pipeline](docs/schematic-pipeline.md) (read → netlist → re-draw → gate)
- [Hand-written model format](docs/source-project.md) (`source.project.json`: parts, nets, functional blocks, self-checks and the three traps)
- [tscircuit dependency audit](docs/tscircuit-audit.md) (where the legacy route still leans on it and how it gets removed by stage)
- [PCB from netlist](docs/pcb-from-netlist.md) (T7 P2 experiment: kicad-cli netlist → pcbnew footprints/nets/outline)
- [D_NFC footprint coverage](docs/pcb-footprint-coverage.md) (12/15 in official libs; the rest reused from the old board's embedded footprints)
- [Improvement status](docs/improvement-status.md) (what T1–T7 delivered, with evidence; why P3/P4 are not enabled)
