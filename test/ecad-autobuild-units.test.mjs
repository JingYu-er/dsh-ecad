import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  AUTO_BUILD_MIN_INTERVAL_MS,
  circuitDirty,
  decideAutoBuild,
  readAutoState,
  runAutoBuild,
  writeAutoState,
} from "../lib/engine/ecad/autobuild.js";

function tempRoot(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

// S290：工作区是 hardware/{schematic,kicad,libs,out}，不再有 circuit/。
function fakeWorkspace(root) {
  const workspace = {
    projectDir: join(root, "proj"),
    root: join(root, "proj", "hardware"),
    schematicDir: join(root, "proj", "hardware", "schematic"),
    kicadDir: join(root, "proj", "hardware", "kicad"),
    libsDir: join(root, "proj", "hardware", "libs"),
    outDir: join(root, "proj", "hardware", "out"),
    initialized: true,
  };
  mkdirSync(workspace.schematicDir, { recursive: true });
  mkdirSync(workspace.kicadDir, { recursive: true });
  mkdirSync(workspace.libsDir, { recursive: true });
  return workspace;
}

test("脏判定：没有产物算脏，源码更新算脏，产物更新算干净", () => {
  const { dir, cleanup } = tempRoot("dsh-dirty-");
  try {
    const workspace = fakeWorkspace(dir);
    const empty = circuitDirty(workspace);
    assert.equal(empty.dirty, false);
    assert.equal(empty.reason, "没有电路源码");
    writeFileSync(join(workspace.schematicDir, "board.kicad_sch"), "(kicad_sch)\n");
    const first = circuitDirty(workspace);
    assert.equal(first.dirty, true);
    assert.equal(first.reason, "还没有可用产物");
    writeFileSync(join(workspace.kicadDir, "board.kicad_pcb"), "(kicad_pcb)\n");
    assert.equal(circuitDirty(workspace).dirty, false);
    const later = new Date(Date.now() + 5_000);
    utimesSync(join(workspace.schematicDir, "board.kicad_sch"), later, later);
    const again = circuitDirty(workspace);
    assert.equal(again.dirty, true);
    assert.equal(again.reason, "源码比产物新");
  } finally {
    cleanup();
  }
});

test("脏判定：手写模型放在 hardware/schematic 也算电路源码（S280）", () => {
  const { dir, cleanup } = tempRoot("dsh-dirty-source-");
  try {
    const workspace = fakeWorkspace(dir);
    writeFileSync(join(workspace.schematicDir, "source.project.json"), "{}\n");
    const report = circuitDirty(workspace);
    assert.equal(report.dirty, true);
    assert.equal(report.reason, "还没有可用产物");
  } finally {
    cleanup();
  }
});

test("自动构建决策：干净不跑、同回合不跑、间隔不足不跑", () => {
  const dirty = { dirty: true, reason: "源码比产物新", sourceMtime: 10, productMtime: 5 };
  const clean = { dirty: false, reason: "产物已是最新", sourceMtime: 5, productMtime: 10 };
  const now = 1_000_000;
  assert.equal(decideAutoBuild({ dirty: clean, state: null, now, turn: "s1:1" }).go, false);
  assert.equal(decideAutoBuild({ dirty, state: null, now, turn: "s1:1" }).go, true);
  const state = { lastAttemptAt: now - 1_000, lastOk: false, lastError: "", lastDurationMs: 0, lastTurn: "s1:1" };
  assert.equal(decideAutoBuild({ dirty, state, now, turn: "s1:1" }).go, false);
  const old = { ...state, lastAttemptAt: now - AUTO_BUILD_MIN_INTERVAL_MS - 1 };
  assert.equal(decideAutoBuild({ dirty, state: old, now, turn: "s1:1" }).go, false);
  assert.equal(decideAutoBuild({ dirty, state: old, now, turn: "s1:2" }).go, true);
});

test("自动构建：通过后挂待导出标记，导出动作清掉（S137）", () => {
  const dir = mkdtempSync(join(tmpdir(), "ecad-state-"));
  const base = { lastAttemptAt: 1, lastOk: true, lastError: "", lastDurationMs: 5, lastTurn: "t1", pendingExport: true };
  writeAutoState(dir, base);
  assert.equal(readAutoState(dir).pendingExport, true);
  writeAutoState(dir, { ...base, pendingExport: false });
  assert.equal(readAutoState(dir).pendingExport, false);
  rmSync(dir, { recursive: true, force: true });
});

test("状态文件读写往返；没有原理图时如实报错并记下失败", async () => {
  const { dir, cleanup } = tempRoot("dsh-state-");
  try {
    const workspace = fakeWorkspace(dir);
    // 只放一个 .kicad_sym（算电路源码、但既不是 .kicad_sch 也不是手写模型）：
    // 触发一次自动构建，同时保证设计流水线停在「找不到原理图」而不是去起子进程。
    writeFileSync(join(workspace.libsDir, "symbols.kicad_sym"), "(kicad_symbol_lib)\n");
    assert.equal(readAutoState(workspace.projectDir), null);
    writeAutoState(workspace.projectDir, { lastAttemptAt: 42, lastOk: true, lastError: "", lastDurationMs: 7, lastTurn: "s1:1" });
    const state = readAutoState(workspace.projectDir);
    assert.equal(state?.lastAttemptAt, 42);
    assert.equal(state?.lastOk, true);
    // S290：没有「运行时还没装」这种前置条件了，缺的只有原理图本身。
    const result = await runAutoBuild({ subprocess: {}, toolchain: { bun: "bun" }, workspace, turn: "s2:1" });
    assert.equal(result.ran, true);
    assert.equal(result.ok, false);
    assert.match(result.error, /找不到原理图/u);
    const after = readAutoState(workspace.projectDir);
    assert.equal(after?.lastOk, false);
    assert.match(after?.lastError ?? "", /找不到原理图/u);
  } finally {
    cleanup();
  }
});
