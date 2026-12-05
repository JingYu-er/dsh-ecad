/**
 * 原理图一致性闸门（T6）的单测。
 *
 * 夹具分两种：
 *   · 合成图纸：一份"应该全 PASS"的最小结构（1 个 R、5 张层次页、5 条说明文字、
 *     没有电源 global_label），再逐项只破坏一处，断言只有对应那条判据 FAIL。
 *     用合成图纸是为了能点名"这一项坏了"；真实工程图同时坏好几项，断不出单因。
 *   · 真实工程图 test/fixtures/kicad-10-d-nfc/D_NFC.kicad_sch：只断言报告能生成、
 *     总判据不过、至少 2 项 FAIL，不断言具体计数——真实图会随工程改动而变。
 */
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { checkSchematicFile, checkSchematicText } from "../lib/engine/schematic/gate.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(HERE, "fixtures", "kicad-10-d-nfc");

const EFFECTS = "(effects (font (size 1.27 1.27)))";

function symbolBlock({ libId = "Device:R", ref = "R1", value = "10k", at = "63.5 63.5 0", hideRef = false, hideValue = false } = {}) {
  const refEffects = hideRef ? "(effects (font (size 1.27 1.27)) (hide yes))" : EFFECTS;
  // 裸 hide 是 KiCad 6/7 的写法，用来证明两种隐藏写法都认。
  const valueEffects = hideValue ? "(effects (font (size 1.27 1.27)) hide)" : EFFECTS;
  return [
    `  (symbol (lib_id "${libId}") (at ${at})`,
    `    (property "Reference" "${ref}" (at 65.5 62.23 0) ${refEffects})`,
    `    (property "Value" "${value}" (at 65.5 64.77 0) ${valueEffects})`,
    "  )",
  ].join("\n");
}

function sheetLine(index) {
  const x = 25.4 + index * 12.7;
  return `  (sheet (at ${x} 25.4) (size 25.4 19.05) (property "Sheetname" "BLOCK${index + 1}" (at ${x} 24.13 0)))`;
}

function textLine(index) {
  return `  (text "功能块 ${index + 1} 说明" (at 25.4 38.1 0) ${EFFECTS})`;
}

function schematic({ sheets = 5, texts = 5, value = "10k", wireEnd = "76.2", libId = "Device:R", hideRef = false, hideValue = false, extra = [] } = {}) {
  const body = [
    '(kicad_sch (version 20260306) (generator "eeschema")',
    "  (lib_symbols",
    '    (symbol "Device:R" (property "Reference" "R") (property "Value" "R"))',
    "  )",
    symbolBlock({ libId, value, hideRef, hideValue }),
    `  (wire (pts (xy 63.5 63.5) (xy 63.5 ${wireEnd})))`,
    "  (junction (at 76.2 63.5) (diameter 0))",
  ];
  for (let i = 0; i < sheets; i += 1) body.push(sheetLine(i));
  for (let i = 0; i < texts; i += 1) body.push(textLine(i));
  body.push(...extra);
  body.push(")");
  return body.join("\n");
}

function failedIds(report) {
  return report.checks.filter((check) => !check.passed).map((check) => check.id);
}

/** 断言：只坏 expected 这一项，其余全 PASS。 */
function assertOnlyFails(text, expected, message) {
  const report = checkSchematicText(text);
  assert.deepEqual(failedIds(report), [expected], message);
  assert.equal(report.ok, false, message);
  return report.checks.find((check) => check.id === expected);
}

test("合成图纸：8 项判据全部 PASS，报告按行给出 [PASS] 前缀", () => {
  const report = checkSchematicText(schematic());
  assert.deepEqual(failedIds(report), []);
  assert.equal(report.ok, true);
  assert.equal(report.checks.length, 8);
  const lines = report.text.split("\n");
  assert.equal(lines.length, 8);
  for (const line of lines) assert.match(line, /^\[(PASS|FAIL)\] [a-z-]+ /);
  assert.deepEqual(
    report.checks.map((check) => check.id),
    ["generic-chip", "empty-value", "off-grid", "hidden-reference", "hidden-value", "power-label", "hierarchy-sheets", "text-blocks"],
  );
});

test("只坏一项：Device:U_chip 占位符号", () => {
  const check = assertOnlyFails(
    schematic({ extra: [symbolBlock({ libId: "Device:U_chip", ref: "U1", value: "U_chip", at: "88.9 63.5 0" })] }),
    "generic-chip",
  );
  assert.equal(check.count, 1);
});

test("只坏一项：Value 为空", () => {
  const check = assertOnlyFails(schematic({ value: "" }), "empty-value");
  assert.equal(check.count, 1);
});

test("只坏一项：导线端点离开 1.27mm 栅格", () => {
  const check = assertOnlyFails(schematic({ wireEnd: "76.3" }), "off-grid");
  assert.equal(check.count, 1);
});

test("离格判定也覆盖标号与结点", () => {
  const label = checkSchematicText(schematic({ extra: ['  (hierarchical_label "NFC_IRQ" (at 63.6 88.9 0) (effects (font (size 1.27 1.27))))'] }));
  assert.deepEqual(failedIds(label), ["off-grid"]);
  const junction = checkSchematicText(schematic().replace("(junction (at 76.2 63.5)", "(junction (at 76.3 63.5)"));
  assert.deepEqual(failedIds(junction), ["off-grid"]);
});

test("只坏一项：Reference 被 (hide yes) 隐藏", () => {
  const check = assertOnlyFails(schematic({ hideRef: true }), "hidden-reference");
  assert.equal(check.count, 1);
});

test("只坏一项：Value 用 effects 里的裸 hide 隐藏", () => {
  const check = assertOnlyFails(schematic({ hideValue: true }), "hidden-value");
  assert.equal(check.count, 1);
});

test("只坏一项：电源网络用了普通 global_label", () => {
  const check = assertOnlyFails(
    schematic({ extra: ['  (global_label "GND" (at 63.5 88.9 0) (effects (font (size 1.27 1.27))))'] }),
    "power-label",
  );
  assert.equal(check.count, 1);
});

test("非电源名的 global_label 不算问题", () => {
  const report = checkSchematicText(schematic({ extra: ['  (global_label "NFC_IRQ" (at 63.5 88.9 0) (effects (font (size 1.27 1.27))))'] }));
  assert.deepEqual(failedIds(report), []);
});

test("只坏一项：层次图纸只剩 1 张", () => {
  const check = assertOnlyFails(schematic({ sheets: 1 }), "hierarchy-sheets");
  assert.equal(check.count, 1);
});

test("只坏一项：删掉全部 text 元素", () => {
  const check = assertOnlyFails(schematic({ texts: 0 }), "text-blocks");
  assert.equal(check.count, 0);
});

test("blockCount 由调用方给定后按它判 text 数", () => {
  const report = checkSchematicText(schematic(), { blockCount: 6 });
  assert.deepEqual(failedIds(report), ["text-blocks"]);
});

test("解析失败时给一条 syntax 判据，而不是假装 8 项都是 0", () => {
  const report = checkSchematicText("(kicad_sch (version 20260306)");
  assert.equal(report.ok, false);
  assert.equal(report.checks.length, 1);
  assert.equal(report.checks[0].id, "syntax");
  assert.match(report.text, /^\[FAIL\] syntax /);
});

test("文件不存在时给一条 file 判据", () => {
  const report = checkSchematicFile(join(FIXTURE, "不存在的图纸.kicad_sch"));
  assert.equal(report.ok, false);
  assert.equal(report.checks.length, 1);
  assert.equal(report.checks[0].id, "file");
});

test("真实工程图：报告可生成，总判据不过，至少 2 项 FAIL", () => {
  const report = checkSchematicFile(join(FIXTURE, "D_NFC.kicad_sch"));
  assert.equal(report.checks.length, 8);
  assert.ok(report.text.length > 0);
  assert.equal(report.ok, false);
  assert.ok(failedIds(report).length >= 2, `FAIL 项只有 ${failedIds(report).length} 个`);
});
