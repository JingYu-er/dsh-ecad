/**
 * 中间产物归位（S293）：认哪些是中间产物、默认只算不搬、搬进 .work/、写成品说明、
 * 手写 README 不覆盖、.bak 默认不删。逐条只验一件事。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { WORK_DIR, isIntermediateArtifact, planSweep, sweepIntermediates } from "../lib/engine/ecad/workdir.js";

function scratch() {
  return mkdtempSync(join(tmpdir(), "dsh-workdir-"));
}

function put(dir, name, text = "x") {
  writeFileSync(join(dir, name), text, "utf8");
}

function names(dir) {
  return readdirSync(dir).sort();
}

test("认得中间产物：候选板、布线中间步、备份（S293）", () => {
  for (const name of [
    "board.norm.kicad_pcb",
    "board.auto.kicad_pcb",
    "board.own.kicad_pcb",
    "board.own-plane.kicad_pcb",
    "board.kicad_pcb.bak",
    "board.kicad_pcb.autoroute",
    "board-backup.kicad_pcb",
    "board_backup",
  ]) {
    assert.equal(isIntermediateArtifact(name), true, name + " 应该算中间产物");
  }
  for (const name of ["board.kicad_pcb", "board.kicad_sch", "README.md", ".kicad_dru", "notes.txt", WORK_DIR]) {
    assert.equal(isIntermediateArtifact(name), false, name + " 不该动");
  }
});

test("默认只算不搬：文件一个都不动（S293）", () => {
  const dir = scratch();
  try {
    put(dir, "board.kicad_pcb");
    put(dir, "board.norm.kicad_pcb");
    put(dir, "notes.txt");
    const plan = planSweep(dir);
    assert.deepEqual(plan.moved, ["board.norm.kicad_pcb"]);
    assert.deepEqual(plan.kept, ["board.kicad_pcb", "notes.txt"]);
    const result = sweepIntermediates(dir);
    assert.equal(result.ok, true);
    assert.deepEqual(result.moved, ["board.norm.kicad_pcb"]);
    assert.deepEqual(names(dir), ["board.kicad_pcb", "board.norm.kicad_pcb", "notes.txt"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("apply 才动：中间产物进 .work/，成品与用户文件留在原地（S293）", () => {
  const dir = scratch();
  try {
    put(dir, "board.kicad_pcb", "FINAL");
    put(dir, "board.norm.kicad_pcb");
    put(dir, "board-backup.kicad_pcb");
    mkdirSync(join(dir, "board.kicad_pcb.autoroute"));
    put(join(dir, "board.kicad_pcb.autoroute"), "step01_place.kicad_pcb");
    put(dir, "notes.txt");

    const result = sweepIntermediates(dir, { apply: true });

    assert.equal(result.ok, true);
    assert.deepEqual([...result.moved].sort(), ["board-backup.kicad_pcb", "board.kicad_pcb.autoroute", "board.norm.kicad_pcb"]);
    assert.deepEqual(names(dir), [WORK_DIR, "README.md", "board.kicad_pcb", "notes.txt"]);
    assert.deepEqual(names(join(dir, WORK_DIR)), ["board-backup.kicad_pcb", "board.kicad_pcb.autoroute", "board.norm.kicad_pcb"]);
    assert.equal(readFileSync(join(dir, "board.kicad_pcb"), "utf8"), "FINAL");
    // 成品说明里要指明打开哪一个，否则人还是得猜。
    const readme = readFileSync(join(dir, "README.md"), "utf8");
    assert.equal(readme.includes("board.kicad_pcb"), true);
    assert.equal(readme.includes(".work/"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("再跑一次是幂等的：没有可搬的就只重写说明（S293）", () => {
  const dir = scratch();
  try {
    put(dir, "board.kicad_pcb");
    put(dir, "board.norm.kicad_pcb");
    sweepIntermediates(dir, { apply: true });
    const again = sweepIntermediates(dir, { apply: true });
    assert.equal(again.ok, true);
    assert.deepEqual(again.moved, []);
    assert.notEqual(again.readme, "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("目录里有手写 README 时不覆盖，只报原因（S293）", () => {
  const dir = scratch();
  try {
    put(dir, "board.kicad_pcb");
    put(dir, "README.md", "# 我自己的说明\n");
    const result = sweepIntermediates(dir, { apply: true });
    assert.equal(result.readme, "");
    assert.equal(result.readmeSkipped.includes("README.md"), true);
    assert.equal(readFileSync(join(dir, "README.md"), "utf8"), "# 我自己的说明\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test(".bak 默认一份不删，给 keepBackups 才按最新 N 份轮转（S293）", () => {
  const dir = scratch();
  try {
    put(dir, "board.kicad_pcb");
    mkdirSync(join(dir, WORK_DIR));
    put(join(dir, WORK_DIR), "a.kicad_pcb.bak");
    put(join(dir, WORK_DIR), "b.kicad_pcb.bak");
    put(join(dir, WORK_DIR), "c.kicad_pcb.bak");

    sweepIntermediates(dir, { apply: true });
    assert.deepEqual(names(join(dir, WORK_DIR)), ["a.kicad_pcb.bak", "b.kicad_pcb.bak", "c.kicad_pcb.bak"]);

    sweepIntermediates(dir, { apply: true, keepBackups: 1 });
    assert.deepEqual(names(join(dir, WORK_DIR)), ["c.kicad_pcb.bak"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("目录不存在时报清楚，不假装成功（S293）", () => {
  const result = sweepIntermediates(join(tmpdir(), "dsh-workdir-missing-" + String(Date.now())));
  assert.equal(result.ok, false);
  assert.notEqual(result.error, "");
});
