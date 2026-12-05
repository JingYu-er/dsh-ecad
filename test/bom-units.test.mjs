import { test } from "node:test";
import assert from "node:assert/strict";
import { buildBom, buildBomFromParts } from "../lib/engine/ecad/bom.js";

test("由位号/值/封装/编号直接出 BOM：分组、排序、缺编号计数", () => {
  const report = buildBomFromParts(
    [
      { ref: "R2", value: "10k", footprint: "Resistor_SMD:R_0402_1005Metric", lcsc: "C25744" },
      { ref: "R1", value: "10k", footprint: "Resistor_SMD:R_0402_1005Metric", lcsc: "C25744" },
      { ref: "C1", value: "100nF", footprint: "Capacitor_SMD:C_0402_1005Metric" },
      { ref: "U1", value: "STM32F103C8T6", footprint: "Package_QFP:LQFP-48_7x7mm_P0.5mm" },
    ],
    "/tmp/demo.kicad_sch",
  );
  assert.equal(report.ok, true);
  assert.equal(report.circuitFile, "/tmp/demo.kicad_sch");
  assert.equal(report.componentCount, 4);
  assert.equal(report.lines.length, 3, "同值同封装的两只电阻应合成一行");
  const resistor = report.lines.find((line) => line.value === "10k");
  assert.ok(resistor);
  assert.deepEqual(resistor.refs, ["R1", "R2"]);
  assert.equal(resistor.qty, 2);
  assert.equal(resistor.lcsc, "C25744");
  assert.equal(report.missingLcsc, 2, "C1 与 U1 没有编号");
  assert.equal(report.priced, 0, "没有报价时 priced 应为 0");
  assert.equal(report.partsUsd, 0);
  assert.match(report.notes.join(" "), /2 行没有立创编号/u);
});

test("来源说明放在第一条备注里，替代料去重", () => {
  const report = buildBomFromParts(
    [
      { ref: "R1", value: "1k", footprint: "R_0402", lcsc: "C1", alternatives: ["C2", "C2", ""] },
    ],
    "/tmp/demo.kicad_sch",
    "BOM 来自原理图 demo.kicad_sch",
  );
  assert.equal(report.ok, true);
  assert.equal(report.notes[0], "BOM 来自原理图 demo.kicad_sch");
  assert.deepEqual(report.lines[0].alternatives, ["C2"]);
});

test("circuit.json 仍可出 BOM，且与 parts 路径结果一致", () => {
  const circuit = JSON.stringify([
    {
      type: "source_component",
      source_component_id: "sc_0",
      name: "U1",
      display_name: "STM32F103C8T6",
      supplier_part_numbers: { jlcpcb: ["C8734", "C12345"] },
    },
    {
      type: "cad_component",
      cad_component_id: "cc_0",
      source_component_id: "sc_0",
      model_step_url: "https://kicad-mod-cache.tscircuit.com/9.0.0/Package_QFP/TQFP-48_7x7mm_P0.5mm.step",
    },
  ]);
  const fromCircuit = buildBom(circuit, "/tmp/circuit.json");
  assert.equal(fromCircuit.ok, true);
  assert.equal(fromCircuit.lines.length, 1);
  assert.equal(fromCircuit.lines[0].refs[0], "U1");
  assert.equal(fromCircuit.lines[0].lcsc, "C8734");
  assert.deepEqual(fromCircuit.lines[0].alternatives, ["C12345"]);
  assert.equal(fromCircuit.lines[0].footprint, "Package_QFP:TQFP-48_7x7mm_P0.5mm");
  const fromParts = buildBomFromParts(
    [{ ref: "U1", value: "STM32F103C8T6", footprint: "Package_QFP:TQFP-48_7x7mm_P0.5mm", lcsc: "C8734", alternatives: ["C12345"] }],
    "/tmp/parts.json",
  );
  assert.deepEqual(
    fromParts.lines.map((line) => [line.refs, line.lcsc, line.footprint]),
    fromCircuit.lines.map((line) => [line.refs, line.lcsc, line.footprint]),
  );
});

test("没有元件的原理图给空 BOM 而不是失败", () => {
  const report = buildBomFromParts([], "/tmp/empty.kicad_sch");
  assert.equal(report.ok, true);
  assert.equal(report.lines.length, 0);
  assert.equal(report.componentCount, 0);
  assert.equal(report.missingLcsc, 0);
});
