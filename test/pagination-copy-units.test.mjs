/**
 * 分页原理图整套搬运（S288）。
 *
 * ecad_design 只搬根图时，根图里 (sheet ... (property "Sheetfile" "xxx_p1.kicad_sch"))
 * 指向的子页就断链，KiCad 打开只剩一页。这里逐条钉住：整套一起搬、名字不改、
 * 旧子页清掉、别的文件不碰、源目录不动、根图认得出来。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { copySchematicSet, pickRootSchematic } from "../lib/engine/ecad/schematic-set.js";

const ROOT = "snake_handheld.kicad_sch";

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "dsh-paging-"));
  const from = join(dir, "schematic");
  const to = join(dir, "kicad");
  mkdirSync(from);
  mkdirSync(to);
  return { dir, from, to };
}

function put(dir, name, text) {
  writeFileSync(join(dir, name), text, "utf8");
}

function names(dir) {
  return readdirSync(dir).sort();
}

test("分页图：根图 + 子页 + .kicad_pro 整套搬过去，名字与内容不改（S288）", () => {
  const { dir, from, to } = scratch();
  try {
    put(from, ROOT, 'ROOT (sheet (property "Sheetfile" "snake_handheld_p1.kicad_sch"))');
    put(from, "snake_handheld_p1.kicad_sch", "PAGE-ONE");
    put(from, "snake_handheld_p2.kicad_sch", "PAGE-TWO");
    put(from, "snake_handheld.kicad_pro", "{}");

    const result = copySchematicSet(from, to, ROOT);

    assert.deepEqual(names(to), [
      "snake_handheld.kicad_pro",
      "snake_handheld.kicad_sch",
      "snake_handheld_p1.kicad_sch",
      "snake_handheld_p2.kicad_sch",
    ]);
    assert.deepEqual([...result.copied].sort(), names(to));
    assert.deepEqual(result.removed, []);
    assert.equal(readFileSync(join(to, "snake_handheld_p1.kicad_sch"), "utf8"), "PAGE-ONE");
    assert.equal(readFileSync(join(to, "snake_handheld_p2.kicad_sch"), "utf8"), "PAGE-TWO");
    assert.equal(readFileSync(join(to, ROOT), "utf8").includes("snake_handheld_p1.kicad_sch"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("换回单页：目标里上一版遗留的 _p* 子页被清掉（S288）", () => {
  const { dir, from, to } = scratch();
  try {
    put(from, ROOT, "SINGLE-PAGE");
    // 上一版是分页图，目标目录里还留着 p1/p2：不删的话 KiCad 仍能从旧文件打开过期分页。
    put(to, "snake_handheld_p1.kicad_sch", "STALE-ONE");
    put(to, "snake_handheld_p2.kicad_sch", "STALE-TWO");

    const result = copySchematicSet(from, to, ROOT);

    assert.deepEqual(result.removed.sort(), ["snake_handheld_p1.kicad_sch", "snake_handheld_p2.kicad_sch"]);
    assert.deepEqual(names(to), [ROOT]);
    assert.equal(readFileSync(join(to, ROOT), "utf8"), "SINGLE-PAGE");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("只清同一套图的子页：别的图与无关文件原样保留（S288）", () => {
  const { dir, from, to } = scratch();
  try {
    put(from, ROOT, "ROOT");
    put(from, "other_p1.kicad_sch", "OTHER-TREE");
    put(to, "other_p1.kicad_sch", "KEEP-ME");
    put(to, "notes.txt", "KEEP-ME-TOO");

    const result = copySchematicSet(from, to, ROOT);

    assert.deepEqual(result.removed, []);
    assert.equal(readFileSync(join(to, "other_p1.kicad_sch"), "utf8"), "KEEP-ME");
    assert.equal(readFileSync(join(to, "notes.txt"), "utf8"), "KEEP-ME-TOO");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("拷贝不动源目录（S288）", () => {
  const { dir, from, to } = scratch();
  try {
    put(from, ROOT, "ROOT");
    put(from, "snake_handheld_p1.kicad_sch", "PAGE-ONE");
    const before = names(from);

    copySchematicSet(from, to, ROOT);

    assert.deepEqual(names(from), before);
    assert.equal(readFileSync(join(from, ROOT), "utf8"), "ROOT");
    assert.equal(readFileSync(join(from, "snake_handheld_p1.kicad_sch"), "utf8"), "PAGE-ONE");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("根图识别：优先 .kicad_pro 同名那张，再退回非 _p 后缀（S288）", () => {
  const { dir, from } = scratch();
  try {
    // 只有 _p1 排在前面也不许被当成根图。
    put(from, "snake_handheld_p1.kicad_sch", "P1");
    put(from, "snake_handheld_p2.kicad_sch", "P2");
    put(from, ROOT, "ROOT");
    assert.equal(pickRootSchematic(from), join(from, ROOT));

    // 多套图并存时，.kicad_pro 同名的那张才是工程入口。
    put(from, "zzz_other.kicad_sch", "OTHER");
    put(from, "snake_handheld.kicad_pro", "{}");
    assert.equal(pickRootSchematic(from), join(from, ROOT));

    // 目录里没有原理图时给空串，由调用方决定怎么报。
    assert.equal(pickRootSchematic(join(dir, "kicad")), "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
