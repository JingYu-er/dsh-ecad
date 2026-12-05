/**
 * source → 原理图写出流水线的单测：纯 lib 层，不调 kicad-cli、不读真实工程。
 *
 * 断言的着力点：
 *   · 正常工程一次走完：产物三件套落盘、验收 8 条过、源端点与网表端点逐一对上
 *   · 坏 source（网络引用了不存在的位号）在写盘前就停：没有源文件以外的任何产物
 *   · 同一输入连跑两次到同一 outDir：第二次仍成功且原理图逐字节一致（uuid 稳定）
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { runSourcePipeline } from "../lib/engine/schematic/source-pipeline.js";

/**
 * 符号库锁到 test/fixtures/symbols：CI 上没装 KiCad，若按官方库名去本机目录找，
 * 四个器件会全部「符号库缺失」→ 本机绿、CI 红的假失败（S281 实测 CI 挂 2 条）。
 * 夹具是我们自己按 .kicad_sym grammar 画的 R / C / Conn_01x04（矩形 + 引脚），
 * 不复制 KiCad 官方库（CC BY-SA，不随包分发）。
 */
const SYMBOL_DIR = fileURLToPath(new URL("./fixtures/symbols", import.meta.url));
process.env.KICAD_SYMBOL_DIR = SYMBOL_DIR;
// 本机子集文件里也有同名符号，不指空会让符号来源随机器变化（dev 与 CI 走不同分支）。
process.env.ECAD_SYMBOL_SUBSET = join(SYMBOL_DIR, "no-such-subset.kicad_sym");

/** 夹具用 KiCad 官方库里一定有的符号，且引脚号就是 1/2/1..4：端点对账才有意义。 */
function demoProject() {
  return {
    schema: 1,
    projectName: "pipe-demo",
    title: "流水线样张",
    parts: [
      { ref: "J1", libId: "Connector_Generic:Conn_01x04", value: "Conn_01x04", block: "接口" },
      { ref: "R1", libId: "Device:R", value: "10k", block: "接口" },
      { ref: "R2", libId: "Device:R", value: "1k", block: "接口" },
      { ref: "C1", libId: "Device:C", value: "100nF", block: "接口" },
    ],
    nets: [
      { name: "NET_A", pins: ["J1.1", "R1.1", "C1.1"] },
      { name: "NET_B", pins: ["J1.2", "R2.1", "C1.2"] },
      { name: "NET_C", pins: ["J1.3", "R1.2"] },
      { name: "NET_D", pins: ["J1.4", "R2.2"] },
    ],
    blocks: [{ name: "接口", description: "连接器与上拉、就近去耦" }],
  };
}

/** 能跑一次完整流水线的临时工程；返回后由各用例自己清理。 */
function makeProject(project) {
  const root = mkdtempSync(join(tmpdir(), "ecad-source-pipeline-"));
  const projectDir = join(root, "proj");
  mkdirSync(projectDir, { recursive: true });
  const file = join(projectDir, "source.project.json");
  writeFileSync(file, JSON.stringify(project, null, 2), "utf8");
  return { root, projectDir, file, outDir: join(root, "out") };
}

test("正常工程：产物三件套落盘、验收通过、端点对账全对", async () => {
  const fixture = makeProject(demoProject());
  try {
    const result = await runSourcePipeline({ projectDir: fixture.projectDir, outDir: fixture.outDir });
    assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
    assert.equal(result.file, fixture.file);

    assert.ok(result.stats, "缺少 stats");
    assert.equal(result.stats.parts, demoProject().parts.length);
    assert.equal(result.stats.placed, demoProject().parts.length);
    assert.deepEqual(result.skips, []);

    assert.ok(result.gate, "缺少验收报告");
    assert.equal(result.gate.ok, true, result.gate.text);

    assert.ok(result.parity, "缺少端点对账");
    assert.equal(result.parity.ok, true, result.parity.summary);
    assert.deepEqual(result.parity.missing, []);
    assert.deepEqual(result.parity.extra, []);

    for (const file of [result.schematicPath, result.projectPath, result.designPlanPath]) {
      assert.equal(typeof file, "string");
      assert.ok(existsSync(file), "产物不存在：" + file);
    }
    assert.ok(result.schematicPath.endsWith(".kicad_sch"));
    assert.ok(result.schematicPath.startsWith(fixture.outDir));
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("坏 source：网络引用了不存在的位号 → ok:false 且一个产物都不写", async () => {
  const project = demoProject();
  project.nets = [...project.nets, { name: "NET_BAD", pins: ["R9.1", "J1.3"] }];
  const fixture = makeProject(project);
  try {
    const result = await runSourcePipeline({ projectDir: fixture.projectDir, outDir: fixture.outDir });
    assert.equal(result.ok, false);
    assert.ok(
      result.diagnostics.some((item) => item.severity === "error" && item.code === "source.net.unknown_ref"),
      "应报出引用不存在的位号：" + JSON.stringify(result.diagnostics),
    );
    // 半张图比没有图更难收拾：自检失败时连输出目录都不该建。
    assert.equal(existsSync(fixture.outDir), false, "不该创建输出目录：" + fixture.outDir);
    assert.equal(result.schematicPath, undefined);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("同一输入连跑两次：第二次仍成功且原理图逐字节一致", async () => {
  const fixture = makeProject(demoProject());
  try {
    const first = await runSourcePipeline({ projectDir: fixture.projectDir, outDir: fixture.outDir });
    assert.equal(first.ok, true, JSON.stringify(first.diagnostics));
    const before = readFileSync(first.schematicPath);

    const second = await runSourcePipeline({ projectDir: fixture.projectDir, outDir: fixture.outDir });
    assert.equal(second.ok, true, JSON.stringify(second.diagnostics));
    const after = readFileSync(second.schematicPath);

    assert.equal(second.schematicPath, first.schematicPath);
    assert.ok(before.equals(after), "两次写出的原理图字节不一致，uuid 没有稳定下来");
    assert.equal(second.parity.ok, true, second.parity.summary);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});
