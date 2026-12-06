/**
 * 电源标志与 no-connect 的单测：判据落在写出的 .kicad_sch 文本上（不跑对账，避免夹具符号干扰回读）。
 *
 * 断言的着力点：
 *   · powerFlags 声明的网络真的落了一只 PWR_FLAG，并且标签就是那个网名
 *   · 已经被 Power output 引脚驱动的网络不挂标志（挂了 ERC 会报 pin_to_pin）
 *   · noConnect 的单端网络落 (no_connect …)，不是被静默丢掉
 *   · 声明指向不存在的网络 / noConnect 网络接了多个端点 → 写盘前就报错
 *   · 手写模型缺封装时判定为 reject，不回退 tscircuit
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { netlistAcceptance } from "../lib/engine/ecad/design.js";
import { emitSchematic } from "../lib/engine/schematic/emit.js";
import { readSourceProject, sourceToEmitModel } from "../lib/engine/schematic/source.js";
import { runSourcePipeline } from "../lib/engine/schematic/source-pipeline.js";

const SYMBOL_DIR = fileURLToPath(new URL("./fixtures/symbols", import.meta.url));
process.env.KICAD_SYMBOL_DIR = SYMBOL_DIR;
process.env.ECAD_SYMBOL_SUBSET = join(SYMBOL_DIR, "no-such-subset.kicad_sym");

function fixtureProject(extra) {
  return {
    schema: 1,
    projectName: "flags-demo",
    title: "电源标志样张",
    parts: [
      { ref: "J1", libId: "Connector_Generic:Conn_01x04", value: "Conn_01x04", block: "接口" },
      { ref: "R1", libId: "Device:R", value: "10k", block: "接口" },
      { ref: "U1", libId: "power:LDO", value: "LDO", block: "电源" },
    ],
    nets: [
      { name: "+5V", pins: ["J1.1", "R1.1"] },
      { name: "+3V3", pins: ["U1.2", "R1.2"] },
      { name: "GND", pins: ["U1.3", "J1.2"] },
      { name: "NC_A", pins: ["J1.4"], noConnect: true },
    ],
    powerFlags: ["+5V", "+3V3"],
    blocks: [
      { name: "电源", description: "稳压与去耦" },
      { name: "接口", description: "连接器与上拉" },
    ],
    ...extra,
  };
}

function makeProject(project) {
  const root = mkdtempSync(join(tmpdir(), "ecad-source-flags-"));
  const projectDir = join(root, "proj");
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(join(projectDir, "source.project.json"), JSON.stringify(project, null, 2), "utf8");
  return { root, projectDir, outDir: join(root, "out") };
}

test("powerFlags 落 PWR_FLAG、已驱动网络跳过、noConnect 落 no_connect", async () => {
  const fixture = makeProject(fixtureProject({}));
  try {
    const read = readSourceProject(fixture.projectDir);
    assert.equal(read.diagnostics.length, 0, JSON.stringify(read.diagnostics));
    const model = sourceToEmitModel(read.project);
    const emitted = await emitSchematic(model, {
      outDir: fixture.outDir,
      symbolCacheDir: join(fixture.outDir, "symbols"),
    });
    assert.equal(emitted.stats.placed, 3, JSON.stringify(emitted.skips));
    const text = readFileSync(emitted.schematicPath, "utf8");

    const flags = text.match(/\(lib_id "power:PWR_FLAG"\)/gu) ?? [];
    assert.equal(flags.length, 1, "+5V 应挂一只 PWR_FLAG、+3V3 被 U1.VO 驱动不该挂：\n" + text.slice(0, 2000));
    assert.ok(text.includes("(no_connect"), "单端 noConnect 网络应落 (no_connect …)");
    assert.ok(text.includes('"+5V"'), "标志旁应有 +5V 标签");
    assert.ok(
      emitted.warnings.some((line) => line.includes("+3V3") && line.includes("PWR_FLAG")),
      "应说明 +3V3 为什么不挂标志：" + JSON.stringify(emitted.warnings),
    );
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("powerFlags 指向不存在的网络 → 写盘前报 source.power_flag.unknown", async () => {
  const fixture = makeProject(fixtureProject({ powerFlags: ["NOPE"] }));
  try {
    const result = await runSourcePipeline({ projectDir: fixture.projectDir, outDir: fixture.outDir });
    assert.equal(result.ok, false);
    assert.ok(
      result.diagnostics.some((item) => item.code === "source.power_flag.unknown"),
      JSON.stringify(result.diagnostics),
    );
    assert.equal(existsSync(fixture.outDir), false);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("noConnect 网络接了多个端点 → 写盘前报 source.net.no_connect_multi", async () => {
  const project = fixtureProject({});
  project.nets = project.nets.map((net) =>
    net.name === "NC_A" ? { name: "NC_A", pins: ["J1.4", "J1.3"], noConnect: true } : net,
  );
  const fixture = makeProject(project);
  try {
    const result = await runSourcePipeline({ projectDir: fixture.projectDir, outDir: fixture.outDir });
    assert.equal(result.ok, false);
    assert.ok(
      result.diagnostics.some((item) => item.code === "source.net.no_connect_multi"),
      JSON.stringify(result.diagnostics),
    );
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("手写模型缺封装判定 reject：不整条回退 tscircuit", () => {
  assert.equal(netlistAcceptance({ ok: true, skipped: 2, explicit: false, handwritten: true }), "reject");
  assert.equal(netlistAcceptance({ ok: false, skipped: 0, explicit: false, handwritten: true }), "reject");
  assert.equal(netlistAcceptance({ ok: true, skipped: 2, explicit: false }), "fallback");
  assert.equal(netlistAcceptance({ ok: false, skipped: 0, explicit: false }), "fallback");
  assert.equal(netlistAcceptance({ ok: true, skipped: 0, explicit: false }), "accept");
});
