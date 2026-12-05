// 单元测试：面板 BOM 的事实来源（S271）。用 node test/web-api-source-units.test.mjs 跑。
//
// 三种情况：有 circuit.json（旧路）、只有原理图（新路）、都没有（空响应）。
// 断言的是同一份响应形状 + source 字段，避免两条来路各长一套结构。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { handleWebApi, WEB_API_PREFIX } from "../lib/engine/web-api.js";

const deps = { subprocess: { resolveExecutable: async (n) => n, spawn: () => { throw new Error("web-api 单测不该起进程"); } }, env: {} };

async function readBom(root) {
  const got = await handleWebApi({ method: "GET", path: WEB_API_PREFIX + "/ecad/bom", query: { projectDir: root }, deps });
  assert.equal(got.status, 200);
  return got.body.bom;
}

test("GET /ecad/bom：有 circuit.json 时仍是旧路，source 标 circuit.json（S271）", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "s271-circuit-"));
  try {
    const dist = path.join(root, "hardware", "circuit", "dist", "board");
    fs.mkdirSync(path.join(dist, "kicad"), { recursive: true });
    fs.writeFileSync(path.join(dist, "circuit.json"), JSON.stringify([
      { type: "source_component", source_component_id: "s1", name: "R1", ftype: "simple_resistor", display_resistance: "1k", supplier_part_numbers: { jlcpcb: ["C1"] } },
      { type: "cad_component", source_component_id: "s1", model_step_url: "https://kicad-mod-cache.tscircuit.com/Resistor_SMD/R_0402_1005Metric.step" },
    ]), "utf8");
    fs.writeFileSync(path.join(dist, "kicad", "board.kicad_pcb"), "(kicad_pcb (version 20241229) (layers (0 \"F.Cu\" signal)))", "utf8");
    const bom = await readBom(root);
    assert.equal(bom.ok, true, bom.error);
    assert.equal(bom.source, "circuit.json");
    assert.equal(bom.sourceFile, path.join(dist, "circuit.json"));
    assert.equal(bom.componentCount, 1);
    assert.deepEqual(bom.lines[0].refs, ["R1"]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("GET /ecad/bom：只有原理图时读图纸折成同一形状，source 标 schematic（S271）", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "s271-sch-"));
  try {
    const schDir = path.join(root, "hardware", "schematic");
    fs.mkdirSync(schDir, { recursive: true });
    fs.copyFileSync(path.join(process.cwd(), "test", "fixtures", "kicad10-tscircuit", "tetris.kicad_sch"), path.join(schDir, "board.kicad_sch"));
    const bom = await readBom(root);
    assert.equal(bom.ok, true, bom.error);
    assert.equal(bom.source, "schematic");
    assert.equal(bom.circuitFile, "");
    assert.equal(bom.sourceFile, path.join(schDir, "board.kicad_sch"));
    assert.ok(bom.componentCount > 0, "图纸里应该数得出元件");
    assert.ok(bom.lines.length > 0);
    assert.ok(bom.notes.some((n) => n.includes("原理图")), "要说明 BOM 来自图纸");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("GET /ecad/bom：两样都没有时回同一形状的空响应，source 标 none（S271）", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "s271-none-"));
  try {
    const bom = await readBom(root);
    assert.equal(bom.ok, false);
    assert.equal(bom.source, "none");
    assert.equal(bom.sourceFile, "");
    assert.equal(bom.lines.length, 0);
    assert.equal(bom.componentCount, 0);
    assert.ok(bom.error.length > 0);
    assert.equal(Object.keys(bom).sort().join(","), "circuitFile,componentCount,error,lines,missingLcsc,notes,ok,partsUsd,priced,pricedComponents,source,sourceFile");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
