/**
 * 器件身份三档与块框落位的单测（S289）。
 *
 * 判据都落在产物上，不看中间结构：
 *   · aliases / supplierCode 解析进模型，重复的采购编号与别名只告警（同型号多颗是合法的）
 *   · 身份字段进 design-plan.md 的「器件身份」；符号上仍只写 value/footprint
 *   · 块给了 origin+size 时，图框真的画在那个矩形上，而不是被货架装箱重排
 *   · 没给框的块照旧装箱，且不会压到给定框上
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { buildDesignPlan, emitSchematic } from "../lib/engine/schematic/emit.js";
import { parseSourceProject, sourceToEmitModel } from "../lib/engine/schematic/source.js";

const SYMBOL_DIR = fileURLToPath(new URL("./fixtures/symbols", import.meta.url));
process.env.KICAD_SYMBOL_DIR = SYMBOL_DIR;
process.env.ECAD_SYMBOL_SUBSET = join(SYMBOL_DIR, "no-such-subset.kicad_sym");

function project(extra) {
  return {
    schema: 1,
    projectName: "identity-demo",
    title: "身份与框位样张",
    parts: [
      { ref: "R1", libId: "Device:R", value: "10k", footprint: "Resistor_SMD:R_0603_1608Metric", block: "接口", supplierCode: "C25804", aliases: ["RC0603FR-0710KL"] },
      { ref: "R2", libId: "Device:R", value: "10k", footprint: "Resistor_SMD:R_0603_1608Metric", block: "接口", supplierCode: "C25804" },
      { ref: "C1", libId: "Device:C", value: "100nF", footprint: "Capacitor_SMD:C_0603_1608Metric", block: "电源" },
    ],
    nets: [
      { name: "+5V", pins: ["R1.1", "R2.1"] },
      { name: "GND", pins: ["R1.2", "C1.2"] },
      { name: "SIG", pins: ["R2.2", "C1.1"] },
    ],
    blocks: [
      { name: "电源", description: "去耦", origin: [30.48, 50.8], size: [69.85, 50.8] },
      { name: "接口", description: "上拉" },
    ],
    ...extra,
  };
}

test("aliases / supplierCode 解析进模型，并出现在设计计划里", () => {
  const parsed = parseSourceProject(JSON.stringify(project({})), "source.project.json");
  const diagnostics = parsed.diagnostics.filter((item) => item.severity === "error");
  assert.equal(diagnostics.length, 0, JSON.stringify(diagnostics));
  const model = sourceToEmitModel(parsed.project);
  const r1 = model.parts.find((part) => part.ref === "R1");
  assert.equal(r1.supplierCode, "C25804");
  assert.deepEqual(r1.aliases, ["RC0603FR-0710KL"]);
  const plan = buildDesignPlan(model);
  assert.ok(plan.includes("## 器件身份"), "计划里应有器件身份一节");
  assert.ok(plan.includes("C25804"), "采购编号应进计划");
  assert.ok(plan.includes("RC0603FR-0710KL"), "别名应进计划");
});

test("采购编号/别名重复只告警，不阻断写出", () => {
  const parsed = parseSourceProject(JSON.stringify(project({})), "source.project.json");
  const codes = parsed.diagnostics.map((item) => item.code);
  assert.ok(codes.includes("source.part.supplier_duplicate"), JSON.stringify(codes));
  assert.equal(parsed.diagnostics.filter((item) => item.severity === "error").length, 0, JSON.stringify(parsed.diagnostics));
});

test("块给定 origin+size 时按该矩形画框", async () => {
  const root = mkdtempSync(join(tmpdir(), "ecad-source-identity-"));
  const outDir = join(root, "out");
  try {
    const parsed = parseSourceProject(JSON.stringify(project({})), "source.project.json");
    const model = sourceToEmitModel(parsed.project);
    assert.deepEqual(model.blocks[0].origin, [30.48, 50.8]);
    assert.deepEqual(model.blocks[0].size, [69.85, 50.8]);
    const emitted = await emitSchematic(model, { outDir, symbolCacheDir: join(outDir, "symbols") });
    assert.equal(emitted.stats.placed, 3, JSON.stringify(emitted.skips));
    const text = readFileSync(emitted.schematicPath, "utf8");
    assert.ok(text.includes("(rectangle (start 30.48 50.8)"), "给定框的左下角应是 (30.48,50.8)：\n" + text.slice(0, 1600));
    // 给定框只锁左下角与宽度：器件或说明放不下时块会往下长（宁可框变高，也不挤器件/压字）。
    const end = /\(rectangle \(start 30\.48 50\.8\) \(end ([\d.]+) ([\d.]+)\)/u.exec(text);
    assert.ok(end, "没找到给定框的矩形：\n" + text.slice(0, 1600));
    assert.equal(Number(end[1]), 100.33, "给定框的右边界应是 origin.x + size.x");
    assert.ok(Number(end[2]) >= 101.6, "给定框至少要有 size.y 高，实际 " + end[2]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("没给框的块不覆盖给定框", async () => {
  const root = mkdtempSync(join(tmpdir(), "ecad-source-identity-"));
  const outDir = join(root, "out");
  try {
    const parsed = parseSourceProject(JSON.stringify(project({})), "source.project.json");
    const emitted = await emitSchematic(sourceToEmitModel(parsed.project), { outDir, symbolCacheDir: join(outDir, "symbols") });
    assert.equal(emitted.stats.placed, 3, JSON.stringify(emitted.skips));
    const text = readFileSync(emitted.schematicPath, "utf8");
    const rects = [...text.matchAll(/\(rectangle \(start ([\d.]+) ([\d.]+)\)/gu)].map((match) => [Number(match[1]), Number(match[2])]);
    assert.equal(rects.length, 2, "两个块各一个框：" + JSON.stringify(rects));
    assert.ok(rects.some((at) => at[0] === 30.48 && at[1] === 50.8), "给定框应在原位：" + JSON.stringify(rects));
    const others = rects.filter((at) => at[0] !== 30.48 || at[1] !== 50.8);
    assert.equal(others.length, 1, "另一个块只该有一个框：" + JSON.stringify(rects));
    const insideFixed =
      others[0][0] + 70 > 30.48 && 30.48 + 69.85 > others[0][0] && others[0][1] + 40 > 50.8 && 50.8 + 50.8 > others[0][1];
    assert.equal(insideFixed, false, "自动装箱的块不该压到给定框上：" + JSON.stringify(others));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
