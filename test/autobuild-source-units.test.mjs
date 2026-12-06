#!/usr/bin/env node
/**
 * 回合末自动构建的入口守卫（S259 / S290）。
 *
 * 为什么读编译产物而不是源码：源码里条件摆在哪行都会被格式化与转译，
 * 真正决定 Node 行为的是 lib 里的字节。S290 起 tscircuit 整条移除，这条守卫
 * 守的变成「自动构建直接走设计流水线，不再判来源、不再探依赖」。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const file = join(root, "lib", "engine", "ecad", "autobuild.js");
const text = readFileSync(file, "utf8");

let passed = 0;

const check = (name, fn) => {
  try {
    fn();
    passed += 1;
    console.log("  ok   " + name);
  } catch (error) {
    console.log("  FAIL " + name);
    throw error;
  }
};

check("自动构建直接走设计流水线，不再问来源", () => {
  assert.ok(text.includes("runEcadDesign("), "建板只剩一条路：直接跑设计流水线");
  assert.equal(text.includes("choosePcbSource("), false, "来源判定（含 tscircuit）已随 S290 移除");
  assert.equal(text.includes("cli.mjs"), false, "依赖探测已随 tscircuit 运行时移除");
});

check("自动构建不再有运行时依赖前置", () => {
  assert.equal(
    /依赖还没装|ensureEcadRuntime|ecadRuntimeDir/u.test(text),
    false,
    "运行时前置条件必须消失，否则网表路仍会被拦下",
  );
  assert.match(text, /circuitDirty\(/u, "触发条件只看源码是否比产物新");
  assert.match(text, /schematicDir/u, "源码扫描认 hardware/schematic（手绘层与手写模型）");
});

console.log("autobuild-source-units: pass " + passed + " / fail 0");
