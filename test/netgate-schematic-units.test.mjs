import test from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { checkNetGate, netGateSummary } from "../lib/engine/ecad/netgate.js";
import { collectBriefFacts, renderBrief } from "../lib/engine/ecad/brief.js";
import { buildBomFromSchematic, buildBomFromSchematicFile } from "../lib/engine/ecad/bom.js";
import { drawSheetPath } from "../lib/engine/schematic/draw.js";

const FIXTURE = fileURLToPath(new URL("./fixtures/kicad-10-d-nfc", import.meta.url));
const HAND_SCH = fileURLToPath(new URL("./fixtures/sch-edit/index.kicad_sch", import.meta.url));
// 夹具里图纸引用了子页 col1 与 .kicad_pro，要一起拷过去，否则读图会少网。
const FIXTURE_FILES = ["D_NFC.kicad_pcb", "D_NFC.kicad_sch", "col1.kicad_sch", "D_NFC.kicad_pro", "D_NFC.kicad_prl"];

function tempProject() {
  const dir = mkdtempSync(join(tmpdir(), "dsh-netgate-sch-"));
  // 走工程布局发现：板子与图纸都放在 hardware/kicad，也就是构建产物的落点。
  const kicad = join(dir, "hardware", "kicad");
  mkdirSync(kicad, { recursive: true });
  return { dir, kicad };
}

function copyFixture(kicad, names) {
  for (const name of names) copyFileSync(join(FIXTURE, name), join(kicad, name));
}

function writeIoc(dir) {
  mkdirSync(join(dir, "program"), { recursive: true });
  writeFileSync(join(dir, "program", "demo.ioc"), "Mcu.CPN=STM32F103C8T6\nMcu.Name=STM32F103C8Tx\nMcu.Package=LQFP48\n", "utf8");
}

test("一致性门禁：有图纸时直接拿 .kicad_sch 的网表对账，并在结论里标来源（S267）", () => {
  const { dir, kicad } = tempProject();
  try {
    copyFixture(kicad, FIXTURE_FILES);
    const report = checkNetGate(dir);
    assert.equal(report.ok, true, report.error);
    // 数据来源判定：图纸就在板子旁边，走原理图网表，不需要 circuit.json。
    assert.equal(report.dataSource, "schematic");
    assert.equal(report.schematicFile.endsWith("D_NFC.kicad_sch"), true);
    assert.equal(report.pcbFile.endsWith("D_NFC.kicad_pcb"), true);
    // 与「直接指定两份文件」的结论一致：25 条网络对上 25 条。
    assert.equal(report.compared, 25);
    assert.equal(report.matched, 25);
    assert.equal(report.split, 0);

    const source = report.notes[0];
    assert.match(source, /^数据来源：原理图网表 D_NFC\.kicad_sch/u);
    assert.match(source, /直接解析 \.kicad_sch，不读 circuit\.json/u);
    assert.match(source, /板子：D_NFC\.kicad_pcb/u);

    const summary = netGateSummary(report);
    assert.match(summary, /不一致：拆开 0 条/u);
    assert.match(summary, /来源：原理图网表 D_NFC\.kicad_sch/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("一致性门禁：只有板子没有图纸时报清该找什么，不把人指去 circuit.json（S267）", () => {
  const { dir, kicad } = tempProject();
  try {
    copyFixture(kicad, ["D_NFC.kicad_pcb"]);
    const report = checkNetGate(dir);
    assert.equal(report.ok, false);
    assert.equal(report.dataSource, "none");
    assert.match(report.error, /\.kicad_sch/u, "要说清缺的是原理图");
    assert.match(report.error, /hardware[\\/]schematic/u, "要给出可落图纸的位置");
    assert.match(report.error, /circuit\.json 的网表只能走 ecad_sch_check/u, "要说明 circuit.json 不能当对账基准");
    assert.equal(netGateSummary(report), report.error);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("一致性门禁：没有生成图纸但留了手绘层时，用手绘层当基准并标出来（S267）", () => {
  const { dir, kicad } = tempProject();
  try {
    copyFixture(kicad, ["D_NFC.kicad_pcb"]);
    const handFile = drawSheetPath(dir);
    mkdirSync(dirname(handFile), { recursive: true });
    copyFileSync(HAND_SCH, handFile);

    const report = checkNetGate(dir);
    assert.equal(report.ok, true, report.error);
    assert.equal(report.dataSource, "hand");
    assert.equal(report.hand.exists, true);
    assert.match(report.notes[0], /数据来源：手绘层网表 schematic\.kicad_sch/u);
    assert.ok(report.notes.some((note) => note.includes("对账基准是手绘层")), report.notes.join(" | "));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("BOM 回退：没有 circuit.json 时从原理图折，来源写进文档（S267）", () => {
  const { dir, kicad } = tempProject();
  try {
    writeIoc(dir);
    copyFixture(kicad, FIXTURE_FILES);

    const direct = buildBomFromSchematicFile(join(kicad, "D_NFC.kicad_sch"));
    assert.equal(direct.ok, true, direct.error);
    assert.equal(direct.circuitFile.endsWith("D_NFC.kicad_sch"), true);
    assert.ok(direct.componentCount > 0, "图纸里本来就有元件");
    assert.equal(direct.missingLcsc, direct.lines.length, "图纸没有立创编号，价格列留空");

    const fromDir = buildBomFromSchematic([kicad]);
    assert.notEqual(fromDir, null);
    assert.equal(fromDir.componentCount, direct.componentCount);

    const facts = collectBriefFacts(dir);
    assert.equal(facts.ok, true, facts.error);
    assert.notEqual(facts.bom, null, "没有 circuit.json 也要出 BOM 摘要");
    assert.equal(facts.bom.source, "原理图 D_NFC.kicad_sch");
    assert.equal(facts.bom.componentCount, direct.componentCount);
    assert.equal(facts.bom.lines, direct.lines.length);
    assert.ok(facts.notes.some((note) => note.includes("BOM 来自原理图")), facts.notes.join(" | "));

    const text = renderBrief(facts);
    assert.match(text, /- 元件：\d+ 个 \/ \d+ 行/u);
    assert.match(text, /；来源：原理图 D_NFC\.kicad_sch/u);
    assert.match(text, /元件成本尚未取价/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
