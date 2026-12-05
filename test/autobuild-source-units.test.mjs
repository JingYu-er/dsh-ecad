#!/usr/bin/env node
/**
 * 回合末自动构建的入口守卫（S259）。
 *
 * 为什么读编译产物而不是源码：源码里两个条件摆在哪行都会被格式化与转译，
 * 真正决定 Node 行为的是 lib 里的字节；这条守卫要守的是「走网表建板时不再
 * 要求 tscircuit 运行时」这个行为约定，而不是某段文本的排版。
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

check("自动构建先问来源，再问依赖", () => {
  const sourceAt = text.indexOf("choosePcbSource(");
  assert.ok(sourceAt >= 0, "autobuild 必须通过 choosePcbSource 判定来源");
  const cliAt = text.indexOf("cli.mjs");
  assert.ok(cliAt >= 0, "依赖探测应仍在（旧路需要它）");
  assert.ok(sourceAt < cliAt, "来源判定必须写在依赖探测之前，否则网表模式仍会被拦下");
});

check("依赖缺失只在 tscircuit 模式下拦截", () => {
  assert.match(text, /tscircuit"[^;]*?&&[^;]*?cli\.mjs|cli\.mjs[^;]*?tscircuit"/u, "依赖检查应与 tscircuit 判定同条件");
});

console.log("autobuild-source-units: pass " + passed + " / fail 0");
