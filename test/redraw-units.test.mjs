import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { readSchematic } from "../lib/engine/schematic/model.js";
import { snapshotOf } from "../lib/engine/schematic/netlist.js";
import { buildEmitModel, paperFor, valueOrSymbolName } from "../lib/engine/schematic/redraw.js";

const fixture = fileURLToPath(new URL("./fixtures/kicad-10-d-nfc/D_NFC.kicad_sch", import.meta.url));

test("纸张按器件数分档：12/40 是边界", () => {
  assert.equal(paperFor(0), "A4");
  assert.equal(paperFor(12), "A4");
  assert.equal(paperFor(13), "A3");
  assert.equal(paperFor(40), "A3");
  assert.equal(paperFor(41), "A2");
});

test("空 Value 用符号名兜底，非空原样保留", () => {
  assert.equal(valueOrSymbolName({ libId: "Device:R", value: "", footprint: "", ref: "R1", sheet: "", pins: [] }), "R");
  assert.equal(valueOrSymbolName({ libId: "Device:R", value: "10k", footprint: "", ref: "R1", sheet: "", pins: [] }), "10k");
  assert.equal(valueOrSymbolName({ libId: "NoColon", value: "  ", footprint: "", ref: "X1", sheet: "", pins: [] }), "NoColon");
});

test("夹具转模型：43 只器件、A2、无空值、网络与引脚原样带过", () => {
  const snapshot = snapshotOf(readSchematic(fixture).report);
  const model = buildEmitModel(snapshot);
  assert.equal(model.projectName, "D_NFC");
  assert.equal(model.paper, "A2");
  assert.equal(model.parts.length, snapshot.parts.length);
  assert.equal(model.parts.length, 43);
  for (const part of model.parts) assert.ok((part.value ?? "").length > 0, part.ref + " 的 Value 不该为空");
  assert.deepEqual(model.nets.map((net) => net.name), snapshot.nets.map((net) => net.name));
  assert.deepEqual(model.nets.map((net) => net.pins.length), snapshot.nets.map((net) => net.pins.length));
  assert.deepEqual(model.blocks, []);
});

test("projectName/title/paper 可覆盖，用于从别的工程复用同一份源图", () => {
  const snapshot = snapshotOf(readSchematic(fixture).report);
  const model = buildEmitModel(snapshot, { projectName: "board", title: "改版图", paper: "A3" });
  assert.equal(model.projectName, "board");
  assert.equal(model.title, "改版图");
  assert.equal(model.paper, "A3");
});
