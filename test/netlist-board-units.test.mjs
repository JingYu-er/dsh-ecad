/**
 * netlist-board 的单元测试（S255）：网表建板这条链路的参数拼装与结果解析。
 *
 * 不起真进程：用假的 subprocess 记录 argv、按剧本写产物。真链路（kicad-cli → pcbnew）
 * 由 scripts/pcb-from-netlist.mjs 与 docs/pcb-from-netlist.md 覆盖，这里只保证
 * 「设计流水线调用它时，命令和返回值不会错」。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { choosePcbSource, netlistAcceptance } from "../lib/engine/ecad/design.js";
import { buildBoardFromSchematic, exportSchematicNetlist } from "../lib/engine/ecad/pcb/netlist-board.js";
import { fillZones } from "../lib/engine/ecad/pcb/zone-fill.js";
import { findSourceFile } from "../lib/engine/schematic/source.js";
import { ECAD_DIRS, planEcadWorkspace } from "../lib/engine/ecad/workspace.js";

const FIXTURE = new URL("./fixtures/kicad-10-d-nfc/pcb-netlist.net", import.meta.url);

function fakeSubprocess(script) {
  const calls = [];
  return {
    calls,
    spawn(spec) {
      calls.push(spec);
      const text = script(spec, calls.length - 1);
      return {
        done: Promise.resolve({ exitCode: text.exitCode ?? 0, signal: null }),
        collected: {
          stdout: { readFrom: () => ({ text: text.stdout ?? "" }) },
          stderr: { readFrom: () => ({ text: text.stderr ?? "" }) },
        },
      };
    },
  };
}

function toolchain() {
  return {
    root: "C:/KiCad",
    kicadCli: "C:/KiCad/bin/kicad-cli.exe",
    python: "C:/KiCad/bin/python.exe",
    footprintDir: "C:/KiCad/share/footprints",
    symbolDir: "C:/KiCad/share/symbols",
    model3dDir: "C:/KiCad/share/3dmodels",
    bun: "bun",
    env: { PATH: "C:/KiCad/bin" },
    notes: [],
  };
}

function scratch() {
  return mkdtempSync(join(tmpdir(), "dsh-netlist-board-"));
}


test("来源判定：只剩网表，配置成 tscircuit 明确报错（S290）", () => {
  const dir = scratch();
  try {
    // 用生产的规划函数造 workspace：root 就是 hardware/。手拼 workspace 会掩盖「root 再拼一层 hardware」
    // 这类错位——S268 就是这么发现 auto 在真实布局里永远找不到图、悄悄走旧路的。
    // 来源判定只剩「放行 / 拒绝旧配置」：建板唯一的路是原理图导网表（S290）。
    assert.deepEqual(choosePcbSource(undefined), { ok: true });
    assert.deepEqual(choosePcbSource(""), { ok: true });
    assert.deepEqual(choosePcbSource("auto"), { ok: true });
    assert.deepEqual(choosePcbSource("netlist"), { ok: true });
    assert.deepEqual(choosePcbSource("unknown-value"), { ok: true });
    // 旧配置写 tscircuit 时明确报错，不静默换到一条已经不存在的基础设施。
    for (const value of ["tscircuit", "TSCIRCUIT", " tscircuit "]) {
      const rejected = choosePcbSource(value);
      assert.equal(rejected.ok, false);
      assert.match(rejected.error, /已移除/u);
      assert.match(rejected.error, /原理图/u);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});


test("工作区规划：目录只剩四个，手写模型仍是有效来源（S280 / S290）", () => {
  const dir = scratch();
  try {
    const workspace = planEcadWorkspace(dir, "");
    assert.equal(workspace.root, join(dir, "hardware"));
    assert.deepEqual(ECAD_DIRS, ["schematic", "kicad", "libs", "out"]);
    assert.equal(ECAD_DIRS.includes("circuit"), false, "tscircuit 的 circuit/ 不再创建（S290）");
    assert.equal(workspace.schematicDir, join(workspace.root, "schematic"));
    assert.equal(workspace.kicadDir, join(workspace.root, "kicad"));
    // 只有手写模型（还没有 .kicad_sch）也算有源：设计时先出图，再走同一条网表建板路。
    mkdirSync(workspace.schematicDir, { recursive: true });
    writeFileSync(join(workspace.schematicDir, "source.project.json"), '{ "projectName": "x", "parts": [], "nets": [] }\n');
    assert.equal(findSourceFile(workspace.projectDir), join(workspace.schematicDir, "source.project.json"));
    // 手写模型工程也只有网表一条建板路。
    assert.deepEqual(choosePcbSource("auto"), { ok: true });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});


test("验收策略：失败或缺件一律拒绝，只有干净结果才采用（S290）", () => {
  assert.equal(netlistAcceptance({ explicit: true, ok: false, skipped: 0 }), "reject");
  assert.equal(netlistAcceptance({ explicit: false, ok: false, skipped: 0 }), "reject");
  assert.equal(netlistAcceptance({ explicit: false, ok: true, skipped: 2 }), "reject");
  assert.equal(netlistAcceptance({ explicit: true, ok: true, skipped: 2 }), "reject");
  // 手写模型也没有第二条路可退：缺件就拒绝，补封装后重跑。
  assert.equal(netlistAcceptance({ ok: true, skipped: 3, handwritten: true }), "reject");
  assert.equal(netlistAcceptance({ ok: true, skipped: 0, handwritten: true }), "accept");
  assert.equal(netlistAcceptance({ explicit: false, ok: true, skipped: 0 }), "accept");
  assert.equal(netlistAcceptance({ explicit: true, ok: true, skipped: 0 }), "accept");
});


test("P4 前置：design.js 不再引用 tscircuit，建板只走网表（S290）", () => {
  const text = readFileSync(new URL("../lib/engine/ecad/design.js", import.meta.url), "utf8");
  assert.equal(/tsci\.js/u.test(text), false, "tscircuit 已整条移除：design.js 不应再引用 tsci.js");
  assert.equal(/ensureEcadRuntime|ecadRuntimeDir/u.test(text), false, "建板不再有运行时前置");
  assert.match(text, /buildBoardFromSchematic\(/u, "建板必须走原理图网表");
  assert.match(text, /tscircuit/iu, "旧配置仍需被识别并报错");
});

test("导网表：按 kicad-cli 的参数顺序，输出缺失时报错", async () => {
  const dir = scratch();
  try {
    const outNet = join(dir, "board.net");
    const fake = fakeSubprocess(() => ({ stdout: "ok" }));
    const missing = await exportSchematicNetlist({
      subprocess: fake, toolchain: toolchain(), schematicFile: join(dir, "board.kicad_sch"), outNet,
    });
    assert.equal(missing.ok, false);
    assert.match(missing.error, /没有生成网表/);
    assert.deepEqual(fake.calls[0].argv, [
      "C:/KiCad/bin/kicad-cli.exe", "sch", "export", "netlist", "-o", outNet, join(dir, "board.kicad_sch"),
    ]);
    assert.equal(fake.calls[0].cwd, dir);

    const fake2 = fakeSubprocess(() => ({ exitCode: 1, stdout: "", stderr: "boom" }));
    writeFileSync(join(dir, "x.net"), "(nets)\n");
    const failed = await exportSchematicNetlist({
      subprocess: fake2, toolchain: toolchain(), schematicFile: join(dir, "board.kicad_sch"), outNet: join(dir, "x.net"),
    });
    assert.equal(failed.ok, false);
    assert.match(failed.error, /退出码 1/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("建板：kicad-cli 写网表、pcbnew 写板与 PCB_REPORT，结果按报告解析", async () => {
  const dir = scratch();
  try {
    const pcbFile = join(dir, "board.kicad_pcb");
    writeFileSync(join(dir, "board.kicad_sch"), "(kicad_sch)\n");
    const netlistText = readFileSync(FIXTURE, "utf8");
    const fake = fakeSubprocess((spec) => {
      if (spec.argv[1] === "sch") {
        writeFileSync(spec.argv[5], netlistText, "utf8");
        return {};
      }
      writeFileSync(spec.argv[3], "(kicad_pcb)\n", "utf8");
      return {
        stdout: "PCB_REPORT " + JSON.stringify({
          placed: 43, nets: 33, padsAssigned: 126,
          skipped: [{ ref: "J1", reason: "no footprint" }],
          board: { widthMm: 99.285, heightMm: 112.206 },
        }) + "\n",
      };
    });
    const report = await buildBoardFromSchematic({
      subprocess: fake, toolchain: toolchain(),
      schematicFile: join(dir, "board.kicad_sch"),
      outPcb: pcbFile,
      embeddedBoards: [join(dir, "old.kicad_pcb")],
    });
    assert.equal(report.ok, true, report.error);
    assert.equal(report.placed, 43);
    assert.equal(report.nets, 33);
    assert.equal(report.padsAssigned, 126);
    assert.deepEqual(report.skipped, ["J1：no footprint"]);
    assert.deepEqual(report.board, { widthMm: 99.285, heightMm: 112.206 });
    assert.equal(report.netlistFile, pcbFile + ".net");
    assert.equal(report.planFile, pcbFile + ".plan.json");

    const build = fake.calls[1];
    assert.equal(build.argv[0], "C:/KiCad/bin/python.exe");
    assert.equal(build.argv[1].endsWith("pcbnew-build.py"), true);
    assert.equal(build.argv[2], report.planFile);
    assert.equal(build.argv[3], pcbFile);
    assert.deepEqual(build.argv.slice(4, 6), ["--footprints", "C:/KiCad/share/footprints"]);
    assert.equal(build.argv[6], "--repack");
    // 不存在的旧板不该传给 pcbnew：它在 pcbnew 里表现为「加载失败」，不如不传。
    assert.deepEqual(build.argv.slice(7), []);
    assert.equal(fake.calls[0].exitCode ?? 0, 0);
    const plan = JSON.parse(readFileSync(report.planFile, "utf8"));
    assert.ok(plan.components.length > 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});



test("建板：给了旧板摆放就沿用摆放，不再按外形重排", async () => {
  const dir = scratch();
  try {
    const pcbFile = join(dir, "board.kicad_pcb");
    writeFileSync(join(dir, "board.kicad_sch"), "(kicad_sch)\n");
    const oldBoard = join(dir, "old.kicad_pcb");
    writeFileSync(oldBoard, "(kicad_pcb)\n");
    const netlistText = readFileSync(FIXTURE, "utf8");
    const fake = fakeSubprocess((spec) => {
      if (spec.argv[1] === "sch") { writeFileSync(spec.argv[5], netlistText, "utf8"); return {}; }
      writeFileSync(spec.argv[3], "(kicad_pcb)\n", "utf8");
      return { stdout: "PCB_REPORT " + JSON.stringify({ placed: 43, nets: 33, padsAssigned: 126, skipped: [], board: {} }) + "\n" };
    });
    const report = await buildBoardFromSchematic({
      subprocess: fake, toolchain: toolchain(),
      schematicFile: join(dir, "board.kicad_sch"),
      outPcb: pcbFile,
      embeddedBoards: [oldBoard],
      placementFrom: oldBoard,
    });
    assert.equal(report.ok, true, report.error);
    const build = fake.calls[1];
    assert.equal(build.argv.includes("--repack"), false, "沿用摆放时不能重排，否则位置还是被改掉");
    const at = build.argv.indexOf("--placement-from");
    assert.ok(at > 0);
    assert.equal(build.argv[at + 1], oldBoard);
    // 同一份旧板同时作为封装兜底与摆放来源：两条参数都该在，职责不同。
    assert.ok(build.argv.includes("--embedded"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("建板：pcbnew 起不来时给出原因，不返回半成品", async () => {
  const dir = scratch();
  try {
    const pcbFile = join(dir, "board.kicad_pcb");
    writeFileSync(join(dir, "board.kicad_sch"), "(kicad_sch)\n");
    const netlistText = readFileSync(FIXTURE, "utf8");
    const fake = fakeSubprocess((spec) => {
      if (spec.argv[1] === "sch") { writeFileSync(spec.argv[5], netlistText, "utf8"); return {}; }
      return { exitCode: 2, stderr: "Traceback: boom" };
    });
    const report = await buildBoardFromSchematic({
      subprocess: fake, toolchain: toolchain(), schematicFile: join(dir, "board.kicad_sch"), outPcb: pcbFile,
    });
    assert.equal(report.ok, false);
    assert.match(report.error, /退出码 2/);
    assert.match(report.error, /Traceback/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("填铜：走 pcbnew 脚本并读回结果文件，失败时把 stderr 末行带出来", async () => {
  const dir = scratch();
  try {
    const pcbFile = join(dir, "board.kicad_pcb");
    writeFileSync(pcbFile, "(kicad_pcb)\n");
    const ok = fakeSubprocess((spec) => {
      writeFileSync(spec.argv[3], JSON.stringify({ zones: 2, filled: true, error: "" }), "utf8");
      return {};
    });
    const filled = await fillZones(ok, toolchain(), pcbFile);
    assert.deepEqual(filled, {
      ok: true, error: "", zones: 2, filled: true, notes: ["已重铺 2 个铺铜区并写回板子"],
    });
    const call = ok.calls[0];
    assert.equal(call.argv[0], "C:/KiCad/bin/python.exe");
    assert.equal(call.argv[1].endsWith("zone_fill.py"), true);
    assert.equal(call.argv[3].endsWith("zone_fill.result.json"), true);
    assert.deepEqual(JSON.parse(readFileSync(call.argv[2], "utf8")), { boardFile: pcbFile });
    assert.equal(call.cwd, dir);

    const bad = fakeSubprocess(() => ({ exitCode: 1, stderr: "line one\nzone fill failed" }));
    const failed = await fillZones(bad, toolchain(), pcbFile);
    assert.equal(failed.ok, false);
    assert.match(failed.error, /铺铜填充失败/u);
    assert.match(failed.error, /zone fill failed/);

    // 没有 KiCad 自带 python 时不硬跑，直接说明覆铜可能是空心的。
    const noPython = await fillZones(fakeSubprocess(() => ({})), { ...toolchain(), python: "" }, pcbFile);
    assert.equal(noPython.ok, false);
    assert.match(noPython.error, /没有 KiCad 自带的 python/u);
    assert.equal(noPython.notes.length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
