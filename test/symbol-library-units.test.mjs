/**
 * 符号库定位与自建库抽取的单测：只用仓库自带的 D_NFC 夹具 + 本机只读的 KiCad 官方库，
 * 抽出来的库文件写系统临时目录，用完即删。
 *
 * 断言的着力点：
 *   · 顺序：子集 → 官方库 → 源图；前两层命中时不该产生任何缓存文件
 *   · 抽出来的记录名必须是裸名（builder 按 libId 冒号后半段找记录），单元子记录要跟着走
 *   · 同一 libId + 同一份源图反复调用落在同一个文件上（否则整页写出器会写出一堆副本）
 *   · 找不到时给出 null 或 missing，而不是抛错
 *   · 自定义符号的定义在「器件所在子图纸」里；根图纸的 lib_symbols 是空的
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { FIXTURES } from "./fixtures.mjs";
import { atomOf, childrenOf, headOf, parseSexpr } from "../lib/engine/schematic/sexpr.js";
import { extractEmbeddedSymbols, resolveSymbolLibrary } from "../lib/engine/schematic/symbol-library.js";
import { hostKicadSkip } from "./fixtures/kicad-host.mjs";

const PROJECT = path.join(FIXTURES, "kicad-10-d-nfc");
const ROOT_SCH = path.join(PROJECT, "D_NFC.kicad_sch");
/** 器件所在的子图纸：三个自定义符号的 lib_symbols 定义在这里，不在根图纸上。 */
const SHEET_SCH = path.join(PROJECT, "col1.kicad_sch");

/** 每个用例一个独立缓存目录，跑完连目录一起删。 */
function withCache(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-ecad-symbols-"));
  try {
    return body(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** 按 builder 的读法复核：顶层是 kicad_symbol_lib，记录是它的直接子节点。 */
function readLibrary(file) {
  const root = parseSexpr(fs.readFileSync(file, "utf8"));
  assert.equal(headOf(root), "kicad_symbol_lib", "抽出来的文件顶层必须是 kicad_symbol_lib");
  return childrenOf(root, "symbol");
}

test("Device:R 先在参考子集命中，且不产生任何缓存文件", hostKicadSkip("本机没有 KiCad 符号库（CI 跳过）"), () => {
  withCache((cacheDir) => {
    const hit = resolveSymbolLibrary("Device:R", { sourceSchematic: SHEET_SCH, cacheDir });
    assert.ok(hit !== null, "Device:R 应当命中");
    assert.equal(hit.source, "subset");
    assert.equal(hit.symbolName, "R");
    assert.ok(hit.libraryPath.endsWith(".kicad_sym"), "命中路径必须是 .kicad_sym 文件");
    assert.deepEqual(fs.readdirSync(cacheDir), [], "子集已经命中时不该去抽源图");
  });
});

test("Device:LED 子集没有，回落到官方 Device.kicad_sym", hostKicadSkip("本机没有 KiCad 符号库（CI 跳过）"), () => {
  withCache((cacheDir) => {
    const hit = resolveSymbolLibrary("Device:LED", { sourceSchematic: SHEET_SCH, cacheDir });
    assert.ok(hit !== null, "Device:LED 应当命中");
    assert.equal(hit.source, "kicad");
    assert.equal(hit.symbolName, "LED");
    assert.ok(hit.libraryPath.endsWith("Device.kicad_sym"), "应当落在官方 Device.kicad_sym");
  });
});

test("1_Amplifier:ADA4505-1 从源图抽出：记录名是裸名，单元子记录跟着走", () => {
  withCache((cacheDir) => {
    const hit = resolveSymbolLibrary("1_Amplifier:ADA4505-1", { sourceSchematic: SHEET_SCH, cacheDir });
    assert.ok(hit !== null, "自定义符号应当能从源图的 lib_symbols 抽出来");
    assert.equal(hit.source, "embedded");
    assert.equal(hit.symbolName, "ADA4505-1", "记录名必须是 libId 冒号后半段");
    assert.ok(fs.existsSync(hit.libraryPath), "抽出来的文件必须真的落盘");

    const records = readLibrary(hit.libraryPath);
    assert.equal(records.length, 1, "builder 按名字找记录，文件里必须正好一条");
    assert.equal(atomOf(records[0], 1), "ADA4505-1", "记录名要改成裸名，否则 builder 找不到");
    const units = childrenOf(records[0], "symbol").map((node) => atomOf(node, 1));
    assert.ok(units.includes("ADA4505-1_1_1"), "单元子记录必须一起抄进库文件，否则没有引脚");
    assert.ok(
      !fs.readFileSync(hit.libraryPath, "utf8").includes('"1_Amplifier:'),
      "文件里不该残留带库名前缀的记录名",
    );
  });
});

test("同一个 libId 重复调用复用同一个文件", hostKicadSkip("本机没有 KiCad 符号库（CI 跳过）"), () => {
  withCache((cacheDir) => {
    const first = resolveSymbolLibrary("1_other:D_NFC_step", { sourceSchematic: SHEET_SCH, cacheDir });
    assert.ok(first !== null, "D_NFC_step 应当能抽出来");
    const before = fs.statSync(first.libraryPath).mtimeMs;
    const second = resolveSymbolLibrary("1_other:D_NFC_step", { sourceSchematic: SHEET_SCH, cacheDir });
    assert.ok(second !== null);
    assert.equal(second.libraryPath, first.libraryPath, "同一份源图不该写出第二个文件名");
    assert.equal(fs.statSync(second.libraryPath).mtimeMs, before, "内容没变就不该重写，mtime 要原样");
    assert.equal(fs.readdirSync(cacheDir).length, 1, "缓存目录里只应有一份文件");
  });
});

test("源图不存在时返回 null，不抛错", () => {
  withCache((cacheDir) => {
    const missing = path.join(cacheDir, "does-not-exist.kicad_sch");
    const hit = resolveSymbolLibrary("1_other:D_NFC_step", { sourceSchematic: missing, cacheDir });
    assert.equal(hit, null);
    assert.equal(extractEmbeddedSymbols(missing, ["1_other:D_NFC_step"], cacheDir), null);
  });
});

test("批量抽取：命中两个，missing 里留下没定义的名字", () => {
  withCache((cacheDir) => {
    const result = extractEmbeddedSymbols(
      SHEET_SCH,
      ["1_other:D_NFC_step", "NFC_Coil:T_1", "NoSuchLib:Lost"],
      cacheDir,
    );
    assert.ok(result !== null, "有命中就该给出文件");
    assert.deepEqual(result.extracted, ["1_other:D_NFC_step", "NFC_Coil:T_1"]);
    assert.deepEqual(result.missing, ["NoSuchLib:Lost"], "没定义的名字要留给调用方判断");
    const records = readLibrary(result.file);
    assert.deepEqual(
      records.map((node) => atomOf(node, 1)).sort(),
      ["D_NFC_step", "T_1"],
      "两条记录都要写成裸名",
    );
  });
});

test("没有冒号的 libId 直接返回 null", () => {
  withCache((cacheDir) => {
    assert.equal(resolveSymbolLibrary("DeviceLED", { sourceSchematic: SHEET_SCH, cacheDir }), null);
    assert.equal(resolveSymbolLibrary(":R", { sourceSchematic: SHEET_SCH, cacheDir }), null);
    assert.equal(resolveSymbolLibrary("Device:", { sourceSchematic: SHEET_SCH, cacheDir }), null);
  });
});

test("根图纸的 lib_symbols 是空的：拿根图纸抽自定义符号只能得到 null", () => {
  withCache((cacheDir) => {
    // 这条断言是给调用方的口径：sourceSchematic 必须是「器件所在图纸」，
    // 传根图纸会把三个自定义符号全判成找不到。
    assert.equal(extractEmbeddedSymbols(ROOT_SCH, ["1_other:D_NFC_step"], cacheDir), null);
    const hit = resolveSymbolLibrary("1_other:D_NFC_step", { sourceSchematic: ROOT_SCH, cacheDir });
    assert.equal(hit, null);
  });
});
