import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { registerSchRedrawTool } from "../lib/tools/sch-redraw.js";
import { hostKicadSkip } from "./fixtures/kicad-host.mjs";

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "kicad-10-d-nfc");

/** 只实现工具注册所需的最小 ctx：显式给 projectDir 时 resolveProjectDir 不会去问宿主服务。 */
function makeContext() {
  const tools = new Map();
  const ctx = { tools: { register: (tool) => tools.set(tool.name, tool) } };
  registerSchRedrawTool(ctx);
  return tools;
}

test("ecad_sch_redraw：夹具重画到临时目录，8 条判据与引脚分区都过", hostKicadSkip("本机没有 KiCad 符号库（CI 跳过）"), async () => {
  const tools = makeContext();
  const tool = tools.get("ecad_sch_redraw");
  assert.ok(tool !== undefined);
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-redraw-"));
  try {
    const value = await tool.execute(
      { projectDir: FIXTURE, outDir, overwrite: true },
      { agent: { id: "test-agent" }, signal: new AbortController().signal },
    );
    assert.equal(value.ok, true, value.message);
    assert.equal(value.stats.parts, 43);
    // J1 是无 unit 的机械符号，本来就不该画出引脚。
    assert.equal(value.stats.skipped, 1);
    assert.equal(value.skips[0].ref, "J1");
    assert.equal(value.gate.ok, true, "8 条判据未过：" + value.gate.failed.join(", "));
    assert.equal(value.parity.ok, true, value.parity.summary);
    assert.ok(fs.existsSync(value.schematicPath));
    assert.ok(fs.existsSync(value.designPlanPath));
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test("ecad_sch_redraw：输出目录已存在且没给 overwrite 时拒绝，不写盘", hostKicadSkip("本机没有 KiCad 符号库（CI 跳过）"), async () => {
  const tools = makeContext();
  const tool = tools.get("ecad_sch_redraw");
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-redraw-"));
  try {
    const value = await tool.execute(
      { projectDir: FIXTURE, outDir },
      { agent: { id: "test-agent" }, signal: new AbortController().signal },
    );
    assert.equal(value.ok, false);
    assert.match(value.message, /已存在/u);
    assert.equal(fs.readdirSync(outDir).length, 0);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});
