/**
 * 随包参考符号子集（S287）：子集必须随插件发布，而不是依赖作者机器上的绝对路径。
 *
 * 判据落在解析结果上：默认（没有 env）指向 `assets/reference-symbols.kicad_sym`，
 * `Device:R` 能命中 subset；env 显式给出时仍以 env 为准（测试与特殊工程要用）。
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { findSymbol, subsetSymbolFile } from "../lib/engine/schematic/symbol-map.js";

/** 临时改 env 并在结束时还原；缓存按 env 作用域自动失效，不需要手工清。 */
function withEnv(value, body) {
  const saved = process.env.ECAD_SYMBOL_SUBSET;
  if (value === undefined) delete process.env.ECAD_SYMBOL_SUBSET;
  else process.env.ECAD_SYMBOL_SUBSET = value;
  try {
    return body();
  } finally {
    if (saved === undefined) delete process.env.ECAD_SYMBOL_SUBSET;
    else process.env.ECAD_SYMBOL_SUBSET = saved;
  }
}

test("随包子集文件存在，且至少含本工程用到的常用符号", () => {
  const slash = (value) => value.replace(/\\/gu, "/");
  const file = withEnv(undefined, () => subsetSymbolFile());
  assert.ok(slash(file).endsWith("assets/reference-symbols.kicad_sym"), "默认子集必须指向随包 assets，实际：" + file);
  assert.ok(existsSync(file), "随包子集文件不存在：" + file);
  const text = readFileSync(file, "utf8");
  for (const name of ["R", "C", "AMS1117-3.3", "STM32F030F4Px"]) {
    assert.ok(text.includes('(symbol "' + name + '"'), "随包子集缺符号 " + name);
  }
});

test("没有 env 时 Device:R 命中随包子集，而不是官方库", () => {
  const lookup = withEnv(undefined, () => findSymbol("Device:R"));
  assert.ok(lookup.found, "Device:R 未命中，searched：" + lookup.searched.join(" | "));
  assert.equal(lookup.found.source, "subset");
  assert.ok(lookup.found.libraryPath.replace(/\\/gu, "/").endsWith("assets/reference-symbols.kicad_sym"));
});

test("env ECAD_SYMBOL_SUBSET 仍优先于随包文件", () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-ecad-subset-"));
  try {
    const file = join(dir, "only-mine.kicad_sym");
    writeFileSync(file, [
      '(kicad_symbol_lib (version 20251024) (generator "dsh-ecad-test-fixture") (generator_version "10.0")',
      '  (symbol "OnlyMine" (pin_numbers (hide yes)) (pin_names (offset 1.016)) (exclude_from_sim no) (in_bom yes) (on_board yes)',
      '    (property "Reference" "U" (at 0 0 0) (effects (font (size 1.27 1.27))))',
      '    (property "Value" "OnlyMine" (at 0 -2.54 0) (effects (font (size 1.27 1.27))))',
      '    (property "Footprint" "" (at 0 0 0) (effects (font (size 1.27 1.27)) (hide yes)))',
      '    (property "Datasheet" "" (at 0 0 0) (effects (font (size 1.27 1.27)) (hide yes)))',
      '    (symbol "OnlyMine_0_1" (rectangle (start -2.54 2.54) (end 2.54 -2.54) (stroke (width 0.254) (type default)) (fill (type background))))',
      '    (symbol "OnlyMine_1_1" (pin passive line (at -5.08 0 0) (length 2.54) (name "P1" (effects (font (size 1.27 1.27)))) (number "1" (effects (font (size 1.27 1.27)))))))',
      ")",
    ].join("\n"), "utf8");
    const hit = withEnv(file, () => findSymbol("Demo:OnlyMine"));
    assert.ok(hit.found, "env 指向的子集没被用上，searched：" + hit.searched.join(" | "));
    assert.equal(hit.found.source, "subset");
    assert.equal(hit.found.libraryPath, file);
    // env 生效时随包子集不参与：Device:R 就不该再命中 subset
    const miss = withEnv(file, () => findSymbol("Device:R"));
    assert.notEqual(miss.found?.source, "subset");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});