/**
 * 这组单测钉的是「落位事实源」这一层：circuit.json 与 KiCad 网表必须折成同一个结构，
 * 位号与封装不能因为换源而变；换源后没有事实源时要说人话，不能静默生成空板。
 */
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";

import { parseKicadNetlist } from "../lib/engine/ecad/pcb/board-plan.js";
import {
  DECAP_NO_SCHEMATIC_NOTE,
  NO_SOURCE_ERROR,
  decapGate,
  planFromSources,
  toPlacementPlan,
} from "../lib/engine/ecad/pcb/place-source.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(here, "fixtures", "kicad-10-d-nfc", "pcb-netlist.net");

/** 小设计：两条路都要能全部放下，才能逐件比位号与封装。 */
const SMALL = `(export (version "E")
  (components
    (comp (ref "U1") (value "mcu") (footprint "Package_QFP:LQFP-48_7x7mm_P0.5mm"))
    (comp (ref "R1") (value "10k") (footprint "Resistor_SMD:R_0402_1005Metric"))
    (comp (ref "C1") (value "100n") (footprint "Capacitor_SMD:C_0402_1005Metric"))
    (comp (ref "J1") (value "USB") (footprint "Connector:USB_C_Receptacle")))
  (nets
    (net (code "1") (name "GND")
      (node (ref "R1") (pin "1"))
      (node (ref "C1") (pin "1")))
    (net (code "2") (name "3V3")
      (node (ref "R1") (pin "2"))
      (node (ref "U1") (pin "1")))))`;

function netlistText() {
  return readFileSync(FIXTURE, "utf8");
}

/** 用同一份网表造一份 circuit.json：两条路应该折出一样的位号与封装。 */
function circuitJsonFrom(text) {
  const netlist = parseKicadNetlist(text);
  const out = [{ type: "pcb_board", pcb_board_id: "bd", width: 200, height: 200 }];
  for (const part of netlist.parts) {
    out.push({
      type: "source_component",
      source_component_id: "sc_" + part.ref,
      name: part.ref,
      footprint: part.footprint,
      supplier_part_numbers: {},
    });
    out.push({
      type: "pcb_component",
      pcb_component_id: "pc_" + part.ref,
      source_component_id: "sc_" + part.ref,
      width: 4,
      height: 3,
      layer: "top",
      footprint: part.footprint,
    });
    out.push({ type: "pcb_courtyard_rect", pcb_component_id: "pc_" + part.ref, width: 5, height: 4 });
    for (const pin of part.pins) {
      out.push({
        type: "pcb_port",
        pcb_port_id: "pp_" + part.ref + "_" + pin.number,
        pcb_component_id: "pc_" + part.ref,
        x: 0,
        y: 0,
        layers: ["top"],
        source_port_id: "sp_" + part.ref + "_" + pin.number,
      });
    }
  }
  return JSON.stringify(out);
}

test("网表输入与 circuit.json 输入折出同一组位号与封装", () => {
  const fromNetlist = planFromSources({ circuitJsonText: "", netlistText: SMALL, board: null });
  const fromCircuit = planFromSources({ circuitJsonText: circuitJsonFrom(SMALL), netlistText: "", board: null });

  assert.equal(fromNetlist.ok, true);
  assert.equal(fromCircuit.ok, true);
  assert.equal(fromNetlist.source, "netlist");
  assert.equal(fromCircuit.source, "circuit");

  // 两条路的位号与封装必须一一对应，否则换源会悄悄换件。
  assert.equal(fromNetlist.items.length, 4);
  assert.deepEqual(
    fromCircuit.items.map((item) => item.ref).sort(),
    fromNetlist.items.map((item) => item.ref).sort(),
  );
  const footprints = (plan) => new Map(plan.items.map((item) => [item.ref, item.footprint]));
  assert.deepEqual(footprints(fromCircuit), footprints(fromNetlist));
  assert.ok(fromNetlist.items.every((item) => item.footprint.includes(":")));
});

test("夹具网表的 43 件都能落位，封装保持 Lib:Name 原样", () => {
  const plan = planFromSources({ circuitJsonText: "", netlistText: netlistText(), board: null });
  assert.equal(plan.ok, true);
  assert.equal(plan.items.length, 43);
  assert.deepEqual(plan.unplaced, []);
  assert.equal(plan.items.find((item) => item.ref === "U17").footprint.split(":")[0].length > 0, true);
});

test("两种输入都在时 circuit.json 优先，旧路行为不变", () => {
  const text = netlistText();
  const plan = planFromSources({ circuitJsonText: circuitJsonFrom(text), netlistText: text, board: null });
  assert.equal(plan.ok, true);
  assert.equal(plan.source, "circuit");
});

test("两个事实源都没有：给人话错误，不给空板", () => {
  const plan = planFromSources({ circuitJsonText: "", netlistText: "", board: null });
  assert.equal(plan.ok, false);
  assert.equal(plan.error, NO_SOURCE_ERROR);
  assert.equal(plan.source, "");
  assert.equal(plan.items.length, 0);
  assert.match(plan.error, /circuit\.json/u);
  assert.match(plan.error, /kicad_sch/u);
});

test("有板框时 circuit 路径整体平移，不重排", () => {
  const base = planFromSources({ circuitJsonText: circuitJsonFrom(SMALL), netlistText: "", board: null });
  assert.ok(base.notes.some((note) => note.includes("Edge.Cuts")));
  const shifted = planFromSources({
    circuitJsonText: circuitJsonFrom(SMALL),
    netlistText: "",
    board: { x0Mm: 20, y0Mm: 15, widthMm: 200, heightMm: 200 },
  });
  assert.equal(shifted.items.length, base.items.length);
  shifted.items.forEach((item, index) => {
    assert.equal(item.x, Math.round((base.items[index].x + 20) * 1000) / 1000);
    assert.equal(item.y, Math.round((base.items[index].y + 15) * 1000) / 1000);
  });
});

test("网表路径按板框原点落位；估的板框比实际大时写 note", () => {
  const text = netlistText();
  const plan = planFromSources({ circuitJsonText: "", netlistText: text, board: { x0Mm: 20, y0Mm: 15, widthMm: 120, heightMm: 100 } });
  assert.equal(plan.ok, true);
  assert.ok(plan.items.every((item) => item.x >= 20 && item.y >= 15));
  assert.ok(plan.notes.some((note) => note.includes("落位来源：原理图网表")));

  const cramped = planFromSources({ circuitJsonText: "", netlistText: text, board: { x0Mm: 0, y0Mm: 0, widthMm: 20, heightMm: 15 } });
  assert.ok(cramped.notes.some((note) => note.includes("比实际板框")));
});

test("网表模式没有原理图：refineDecaps 跳过并写 note，不当作失败", () => {
  const skipped = decapGate({ enabled: true, schematicFile: "", source: "netlist" });
  assert.equal(skipped.run, false);
  assert.equal(skipped.note, DECAP_NO_SCHEMATIC_NOTE);
  assert.deepEqual(decapGate({ enabled: true, schematicFile: "hardware/schematic/x.kicad_sch", source: "netlist" }), {
    run: true,
    note: "",
  });
  assert.deepEqual(decapGate({ enabled: false, schematicFile: "", source: "netlist" }), { run: false, note: "" });
});

test("toPlacementPlan 只留写板需要的字段，板框宽高换名", () => {
  const plan = planFromSources({ circuitJsonText: "", netlistText: netlistText(), board: null });
  const placement = toPlacementPlan(plan);
  assert.equal(placement.items.length, plan.items.length);
  assert.deepEqual(placement.board, { width: plan.board.widthMm, height: plan.board.heightMm });
  for (const item of placement.items) {
    assert.deepEqual(Object.keys(item).sort(), ["kind", "ref", "rotation", "x", "y"]);
  }
});
