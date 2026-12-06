/**
 * 分页原理图「每页说明文字」的单测（S286）。
 *
 * 判据落在写出的 .kicad_sch 文本上：每个子页的图框里要有两条文字——英文模块名 + 中文功能说明，
 * 说明必须来自 source.project.json 里 block 的 description（设计意图），而不是硬编码词表。
 * 同时锁住兜底：块没写 description 时退回词表；折行是 2–6 行、每行不超过 40 字。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { emitSchematic, englishBlockName, planPagedSheets, wrapBlockNotes } from "../lib/engine/schematic/emit.js";
import { readSourceProject, sourceToEmitModel } from "../lib/engine/schematic/source.js";

const SYMBOL_DIR = fileURLToPath(new URL("./fixtures/symbols", import.meta.url));
process.env.KICAD_SYMBOL_DIR = SYMBOL_DIR;
process.env.ECAD_SYMBOL_SUBSET = join(SYMBOL_DIR, "no-such-subset.kicad_sym");

const MCU_BLOCK = "主控与外设";
const IO_BLOCK = "接口与连接";
const MCU_NOTE =
  "3.3V 由 LDO 从 5V 稳压供给；主控的每对电源脚旁都放一颗 100nF 去耦电容，晶振与负载电容紧贴时钟脚，复位上拉与滤波集中在块左侧，跨页信号统一经层次端口引到接口页与按键页。";
const IO_NOTE =
  "I2C 调试口与外部扩展排针共用一组上拉；SCL/SDA 各串一颗限流电阻再并联滤波电容，输入 5V 侧并有 10uF 与 100nF 两级滤波，排针引脚顺序与板上丝印一致，全部跨页信号从主控页的层次端口接回。";

/** 14 件、两个功能块，两块都写了设计意图——够触发自动分页（>=12 件且 >=2 块）。 */
function pagedProject() {
  const mcuParts = [
    ["U1", "power:LDO", "LDO"],
    ["C1", "Device:C", "1uF"],
    ["C2", "Device:C", "100nF"],
    ["C3", "Device:C", "100nF"],
    ["C4", "Device:C", "22pF"],
    ["R1", "Device:R", "10k"],
    ["R2", "Device:R", "100k"],
  ];
  const ioParts = [
    ["J1", "Connector_Generic:Conn_01x04", "Conn_01x04"],
    ["R3", "Device:R", "4k7"],
    ["R4", "Device:R", "4k7"],
    ["R5", "Device:R", "220R"],
    ["R6", "Device:R", "220R"],
    ["C5", "Device:C", "10uF"],
    ["C6", "Device:C", "100nF"],
  ];
  return {
    schema: 1,
    projectName: "pages-notes",
    title: "每页说明文字样张",
    parts: [
      ...mcuParts.map(([ref, libId, value]) => ({ ref, libId, value, block: MCU_BLOCK })),
      ...ioParts.map(([ref, libId, value]) => ({ ref, libId, value, block: IO_BLOCK })),
    ],
    nets: [
      { name: "VCC", pins: ["U1.1", "C1.1", "J1.1"] },
      { name: "+3V3", pins: ["U1.2", "C2.1", "C3.1", "C4.1", "C5.1", "C6.1", "R1.1", "R3.1", "R4.1"] },
      {
        name: "GND",
        pins: ["U1.3", "C1.2", "C2.2", "C3.2", "C4.2", "C5.2", "C6.2", "J1.2", "R2.2", "R5.2", "R6.2"],
      },
      { name: "RST", pins: ["R1.2", "R2.1"] },
      { name: "SCL", pins: ["J1.3", "R3.2", "R5.1"] },
      { name: "SDA", pins: ["J1.4", "R4.2", "R6.1"] },
    ],
    blocks: [
      { name: MCU_BLOCK, description: MCU_NOTE },
      { name: IO_BLOCK, description: IO_NOTE },
    ],
  };
}

function makeProject(project) {
  const root = mkdtempSync(join(tmpdir(), "ecad-pages-notes-"));
  const projectDir = join(root, "proj");
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(join(projectDir, "source.project.json"), JSON.stringify(project, null, 2), "utf8");
  return { root, projectDir, outDir: join(root, "out") };
}

function flat(text) {
  return text.replace(/\s+/gu, "");
}

test("分页计划把块的设计意图带成英文模块名 + 折行说明", () => {
  const fixture = makeProject(pagedProject());
  try {
    const read = readSourceProject(fixture.projectDir);
    assert.equal(read.diagnostics.length, 0, JSON.stringify(read.diagnostics));
    const model = sourceToEmitModel(read.project);
    assert.notEqual(model.pagination, undefined, "14 件两个块应自动分页");

    const plans = planPagedSheets(model);
    assert.equal(plans.length, 2, JSON.stringify(plans.map((page) => page.name)));
    const mcu = plans.find((page) => page.name === MCU_BLOCK);
    const io = plans.find((page) => page.name === IO_BLOCK);
    assert.ok(mcu && io, "两页应各对应一个功能块");

    assert.equal(mcu.title, "MCU & PERIPHERALS");
    assert.equal(io.title, "INTERFACES & CONNECTORS");
    assert.equal(mcu.description, MCU_NOTE);
    assert.equal(io.description, IO_NOTE);

    for (const [page, note] of [
      [mcu, MCU_NOTE],
      [io, IO_NOTE],
    ]) {
      const lines = page.notes.split("\n");
      assert.ok(lines.length >= 2 && lines.length <= 6, "行数越界 " + String(lines.length) + "：" + page.notes);
      for (const line of lines) {
        assert.ok(line.length <= 40, "行太宽：" + line);
        assert.ok(!/^[，。；：、！？]/u.test(line), "行首是收尾标点：" + line);
      }
      assert.equal(flat(page.notes), flat(note), "折行只断句，不丢字");
    }
    assert.ok(flat(mcu.notes).includes("主控的每对电源脚旁都放一颗100nF去耦电容"));
    assert.ok(flat(io.notes).includes("I2C调试口与外部扩展排针共用一组上拉"));
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("子页与根图纸都用设计意图，不再出现词表句", async () => {
  const fixture = makeProject(pagedProject());
  try {
    const read = readSourceProject(fixture.projectDir);
    assert.equal(read.diagnostics.length, 0, JSON.stringify(read.diagnostics));
    const model = sourceToEmitModel(read.project);
    const emitted = await emitSchematic(model, {
      outDir: fixture.outDir,
      symbolCacheDir: join(fixture.outDir, "symbols"),
    });
    assert.equal(emitted.pages.length, 2, JSON.stringify(emitted.warnings));

    const plans = planPagedSheets(model);
    for (const plan of plans) {
      const text = readFileSync(join(fixture.outDir, plan.file), "utf8");
      // 参照件每页就两条文字：英文模块名 + 中文说明，多一条就说明有重复或残留
      assert.equal(text.split("(text ").length - 1, 2, "每页应只有两条 (text …)：" + plan.file);
      assert.ok(text.includes("(text " + JSON.stringify(plan.title)), "缺英文模块名：" + plan.file);
      assert.ok(text.includes("(text " + JSON.stringify(plan.notes)), "多行说明没原样落盘：" + plan.file);
      // 旧词表句（硬编码）不能再出现在任何一个子页里
      assert.ok(!text.includes("主控及其就近去耦"), "说明仍是词表兜底：" + plan.file);
      assert.ok(!text.includes("对外连接器与保护器件"), "说明仍是词表兜底：" + plan.file);
    }

    const root = readFileSync(join(fixture.outDir, model.projectName + ".kicad_sch"), "utf8");
    assert.ok(root.includes(MCU_BLOCK + "："), "根图纸 sheet 说明丢了");
    assert.ok(root.includes(IO_BLOCK + "："), "根图纸 sheet 说明丢了");
    assert.ok(root.includes("3.3V 由 LDO 从 5V 稳压供给"), "根图纸应带设计意图原文");
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("块没写 description 时退回词表，不置空", () => {
  const parts = [];
  for (let index = 1; index <= 4; index += 1) {
    parts.push({ ref: "R" + String(index), libId: "Device:R", value: "10k", block: "主控与外设" });
    parts.push({ ref: "C" + String(index), libId: "Device:C", value: "100nF", block: "无源与去耦" });
  }
  const plans = planPagedSheets({
    projectName: "fallback",
    parts,
    nets: [{ name: "GND", pins: ["R1.2", "C1.2"] }],
    blocks: [
      { name: "主控与外设", description: "" },
      { name: "无源与去耦", description: "" },
    ],
  });
  assert.equal(plans.length, 2);
  assert.equal(plans[0].title, "MCU & PERIPHERALS");
  assert.equal(plans[1].title, "PASSIVES & DECOUPLING");
  assert.equal(flat(plans[0].notes), flat("主控及其就近去耦，电源与复位引脚按网络名集中标注"));
  assert.equal(flat(plans[1].notes), flat("阻容感本体，按网络标签直连，不为凑版面画长导线"));
  assert.ok(plans[0].notes.split("\n").length >= 2);
});

test("englishBlockName / wrapBlockNotes 的边界", () => {
  assert.equal(englishBlockName("主控与外设"), "MCU & PERIPHERALS");
  assert.equal(englishBlockName("RF Frontend"), "RF FRONTEND");
  assert.equal(englishBlockName("电源与保护"), "POWER SUPPLY");
  assert.equal(englishBlockName("神秘块"), "MODULE");
  assert.equal(englishBlockName("  "), "MODULE");

  assert.equal(wrapBlockNotes(""), "");
  assert.equal(wrapBlockNotes("   "), "");

  const dense = "复位电路".repeat(30);
  const denseLines = wrapBlockNotes(dense).split("\n");
  assert.ok(denseLines.length >= 2 && denseLines.length <= 6, "行数 " + String(denseLines.length));
  assert.equal(denseLines.join(""), dense);
  for (const line of denseLines) assert.ok(line.length <= 40, "行太宽：" + line);

  const six = "去耦电容就近摆放".repeat(29);
  const sixLines = wrapBlockNotes(six).split("\n");
  assert.ok(sixLines.length >= 2 && sixLines.length <= 6, "行数 " + String(sixLines.length));
  for (const line of sixLines) assert.ok(line.length <= 40, "行太宽：" + line);
  assert.equal(sixLines.join(""), six);
});
