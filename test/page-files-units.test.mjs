/**
 * 子页文件名（S293）：命名规则学华秋 export/ 目录，逐条钉住别在重构里走样。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { englishBlockName, englishSlug } from "../lib/engine/schematic/block-names.js";
import { pageFileBase, sanitizePlaceholder, sanitizeToken, uniquePageFile } from "../lib/engine/schematic/page-files.js";

test("有主器件型号时：<型号>_<英文模块名>，连字符保留（S293）", () => {
  assert.equal(pageFileBase({ blockName: "电源", primary: "TP4056X-42-ESOP8", hasParts: true }), "TP4056X-42-ESOP8_POWER_SUPPLY");
  assert.equal(pageFileBase({ blockName: "主控", primary: "STM32F411CEU6", hasParts: true }), "STM32F411CEU6_MCU");
});

test("没声明型号时只写模块名——不猜器件（S293）", () => {
  assert.equal(pageFileBase({ blockName: "时钟", hasParts: true }), "CLOCK");
  assert.equal(pageFileBase({ blockName: "无源与去耦", hasParts: true }), "PASSIVES_DECOUPLING");
});

test("空页走 placeholder_<中文块名>，中文与空格原样保留（S293）", () => {
  assert.equal(pageFileBase({ blockName: "SWD 调试下载接口", hasParts: false }), "placeholder_SWD 调试下载接口");
  assert.equal(pageFileBase({ blockName: "3.7V 锂电池", hasParts: false }), "placeholder_3.7V 锂电池");
});

test("非法字符压成下划线：路径分隔符不能进文件名（S293）", () => {
  assert.equal(sanitizeToken("A/B:C"), "A_B_C");
  assert.equal(sanitizePlaceholder("A/B:C"), "A_B_C");
});

test("重名按 _2、_3 顺延并带扩展名（S293）", () => {
  const used = new Set();
  assert.equal(uniquePageFile("POWER", used), "POWER.kicad_sch");
  assert.equal(uniquePageFile("POWER", used), "POWER_2.kicad_sch");
  assert.equal(uniquePageFile("POWER", used), "POWER_3.kicad_sch");
});

test("英文模块名压成文件名片段：& 之类的符号不进文件名（S293）", () => {
  assert.equal(englishSlug("接口与连接"), "INTERFACES_CONNECTORS");
  assert.equal(englishSlug(""), "MODULE");
});

test("常见功能块有英文名：输入/音频不再落回 MODULE（S293）", () => {
  assert.equal(englishBlockName("输入"), "INPUT");
  assert.equal(englishBlockName("音频"), "AUDIO");
  assert.equal(englishBlockName("串口"), "UART");
  assert.equal(englishBlockName("神秘块"), "MODULE");
});
