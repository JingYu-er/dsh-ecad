/**
 * 分页写出的纯函数单测：只验拆页、端口、文件名，不加载 builder、不落盘。
 *
 * 断言的着力点：
 *   · 一页一块；超 maxPartsPerPage 才在块内切分，切出来的页名按 pages.ts 的规则加后缀
 *   · 端口 = 跨页网络；电源网也占端口（这版没有电源符号库，不提成层次端口就会被拆网），
 *     只有当模型给了电源符号映射（powerNets）时才让电源符号自己连
 *   · 网络归属按引脚算：只连着本页器件的网络不占端口，哪怕同块其它页也列了它
 *   · 文件名按模块名（<主器件型号>_<英文模块名>），不带工程前缀且同目录唯一（S293）
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { planPagedSheets } from "../lib/engine/schematic/emit.js";

/** 两张块、四只器件、四条网络；SIG 跨块，GND/VCC 是电源网，CLK 只在时钟块内。 */
function sampleModel() {
  return {
    projectName: "DEMO",
    parts: [
      { ref: "R1", libId: "Device:R", block: "无源" },
      { ref: "R2", libId: "Device:R", block: "无源" },
      { ref: "R3", libId: "Device:R", block: "时钟" },
      { ref: "R4", libId: "Device:R", block: "时钟" },
    ],
    nets: [
      { name: "GND", pins: ["R1.2", "R2.2", "R3.2", "R4.2"] },
      { name: "VCC", pins: ["R1.1", "R3.1"] },
      { name: "SIG", pins: ["R2.1", "R3.1"] },
      { name: "CLK", pins: ["R4.1"] },
    ],
    blocks: [
      { name: "无源", description: "阻容" },
      { name: "时钟", description: "晶振" },
    ],
  };
}

test("一页一块：块名、文件名、器件归属都按模型来", () => {
  const pages = planPagedSheets(sampleModel());
  assert.equal(pages.length, 2);
  assert.deepEqual(pages.map((page) => page.name), ["无源", "时钟"]);
  assert.deepEqual(pages.map((page) => page.file), ["PASSIVES.kicad_sch", "CLOCK.kicad_sch"]);
  assert.deepEqual(pages[0].partRefs, ["R1", "R2"]);
  assert.deepEqual(pages[1].partRefs, ["R3", "R4"]);
});

test("端口按跨页网络开，电源网也开（没有电源符号映射时）", () => {
  const pages = planPagedSheets(sampleModel());
  assert.deepEqual(pages[0].ports, ["SIG", "GND", "VCC"]);
  assert.deepEqual(pages[1].ports, ["SIG", "GND", "VCC"]);
  for (const page of pages) {
    assert.ok(!page.ports.includes("CLK"), "CLK 只在时钟块内，不该当端口");
  }
});

test("模型给了电源符号映射时，电源网交给电源符号，不占端口", () => {
  const pages = planPagedSheets({ ...sampleModel(), powerNets: { GND: "power:GND", VCC: "power:VCC" } });
  assert.deepEqual(pages[0].ports, ["SIG"]);
  assert.deepEqual(pages[1].ports, ["SIG"]);
});

test("超单页上限时在同一块内切分，切口两侧的跨页网络各自开端口", () => {
  const pages = planPagedSheets(sampleModel(), 1);
  assert.equal(pages.length, 4);
  assert.deepEqual(pages.map((page) => page.partRefs), [["R1"], ["R2"], ["R3"], ["R4"]]);
  // 切出来的每一片都带整块的网络列表（pages.ts 的既有口径：宁可多给端口，也不漏连），
  // 所以无源的两片都开 SIG、时钟的两片都开 SIG+CLK；VCC/GND 这版没有电源符号，也当端口。
  assert.deepEqual(pages.map((page) => page.ports), [
    ["SIG", "GND", "VCC"],
    ["SIG", "GND", "VCC"],
    ["CLK", "SIG", "GND", "VCC"],
    ["CLK", "SIG", "GND", "VCC"],
  ]);
  assert.equal(new Set(pages.map((page) => page.file)).size, 4, "文件名必须唯一");
});

test("没声明块时按位号前缀归块，仍然每块一页", () => {
  const pages = planPagedSheets({
    projectName: "DEMO",
    parts: [
      { ref: "R1", libId: "Device:R" },
      { ref: "R2", libId: "Device:R" },
    ],
    nets: [{ name: "N1", pins: ["R1.1", "R2.1"] }],
    blocks: [],
  });
  assert.equal(pages.length, 1);
  assert.equal(pages[0].name, "无源与去耦");
  assert.equal(pages[0].file, "PASSIVES_DECOUPLING.kicad_sch");
  assert.deepEqual(pages[0].partRefs, ["R1", "R2"]);
  assert.deepEqual(pages[0].ports, [], "同页内的网络不占端口");
});

test("块声明了主器件型号时，文件名以型号开头（S293）", () => {
  const pages = planPagedSheets({
    ...sampleModel(),
    blocks: [
      { name: "无源", primary: "STM32F103C8T6" },
      { name: "时钟" },
    ],
  });
  assert.deepEqual(pages.map((page) => page.file), ["STM32F103C8T6_PASSIVES.kicad_sch", "CLOCK.kicad_sch"]);
});

test("两块撞成同一个英文名时，后一页按 _2 顺延，文件名仍唯一（S293）", () => {
  const pages = planPagedSheets({
    projectName: "DEMO",
    parts: [
      { ref: "R1", libId: "Device:R", block: "POWER" },
      { ref: "R2", libId: "Device:R", block: "power" },
    ],
    nets: [{ name: "N1", pins: ["R1.1", "R2.1"] }],
    blocks: [{ name: "POWER" }, { name: "power" }],
  });
  assert.equal(pages.length, 2);
  assert.deepEqual(pages.map((page) => page.file), ["POWER.kicad_sch", "POWER_2.kicad_sch"]);
});
