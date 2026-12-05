import { readSchematic } from "../lib/engine/schematic/model.js";
import { findSymbol } from "../lib/engine/schematic/symbol-map.js";

const { report } = readSchematic("test/fixtures/kicad-10-d-nfc/D_NFC.kicad_sch");
console.log(JSON.stringify({ parts: report.components.length, nets: report.nets.length, blocks: report.diagram.blocks.slice(0, 40) }, null, 1).slice(0, 4000));
const byLib = new Map();
for (const part of report.components) {
  const key = part.libId ?? "(none)";
  if (!byLib.has(key)) byLib.set(key, []);
  byLib.get(key).push(part.ref);
}
const rows = [];
for (const [libId, refs] of byLib) {
  const hit = findSymbol(libId);
  rows.push({ libId, count: refs.length, refs: refs.slice(0, 4).join(","), found: hit.found?.source ?? "MISS", reason: hit.found ? "" : hit.reason });
}
rows.sort((a, b) => (a.found === "MISS" ? -1 : 1) - (b.found === "MISS" ? -1 : 1));
console.log(JSON.stringify(rows, null, 1));
