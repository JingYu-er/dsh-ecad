import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ensureEcadRuntime, runtimeReady } from "../lib/engine/ecad/runtime.js";

// P4（S262）：插件不再代装 730 MB 的 tscircuit。这里用「一调用就失败」的假 subprocess 作证：
// 就算 mode=auto，也不该再去跑 npm install。
function fakeSubprocess() {
  const calls = [];
  return {
    calls,
    spawn(argv, options) {
      calls.push({ argv, options });
      let resolveDone;
      const done = new Promise((resolve) => { resolveDone = resolve; });
      resolveDone({ exitCode: 0, signal: null, spawnError: "", stdoutText: "", stderrText: "", durationMs: 0 });
      return { done, stdout: { readFrom: () => "" }, stderr: { readFrom: () => "" } };
    },
  };
}

test("ensureEcadRuntime：auto 也不再装依赖，只给手工命令", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-runtime-p4-"));
  try {
    const subprocess = fakeSubprocess();
    const r = await ensureEcadRuntime({ subprocess, dir, mode: "auto", timeoutMs: 1_000 });
    assert.equal(r.ok, false);
    assert.equal(r.installed, false);
    assert.match(r.error, /不再代装/u);
    assert.match(r.error, /npm\.cmd|npm/u);
    assert.equal(subprocess.calls.length, 0, "不该再跑 npm install");
    assert.deepEqual(r.notes, ["已跳过安装（P4）"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ensureEcadRuntime：已有 tscircuit/cli.mjs 时直接就绪，不装", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-runtime-p4-ok-"));
  try {
    mkdirSync(join(dir, "node_modules", "tscircuit"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "tscircuit", "cli.mjs"), "// stub\n", "utf8");
    const subprocess = fakeSubprocess();
    const r = await ensureEcadRuntime({ subprocess, dir, mode: "auto" });
    assert.equal(runtimeReady(dir), true);
    assert.equal(r.ok, true);
    assert.equal(r.installed, false);
    assert.equal(subprocess.calls.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
