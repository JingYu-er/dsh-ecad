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
import { choosePcbSource, designRequiresRuntime, netlistAcceptance } from "../lib/engine/ecad/design.js";
import { buildBoardFromSchematic, exportSchematicNetlist, fillZones } from "../lib/engine/ecad/pcb/netlist-board.js";
import { planEcadWorkspace } from "../lib/engine/ecad/tsci.js";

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


test("来源选择：有原理图默认网表，没有回退 tscircuit，netlist 强制", () => {
  const dir = scratch();
  try {
    // 用生产的规划函数造 workspace：root 就是 hardware/。手拼 workspace 会掩盖「root 再拼一层 hardware」
    // 这类错位——S268 就是这么发现 auto 在真实布局里永远找不到图、悄悄走旧路的。
    const workspace = planEcadWorkspace(dir, "");
    assert.equal(workspace.root, join(dir, "hardware"));
    assert.equal(choosePcbSource(workspace, undefined), "tscircuit");
    assert.equal(choosePcbSource(workspace, ""), "tscircuit");
    assert.equal(choosePcbSource(workspace, "auto"), "tscircuit");
    assert.equal(choosePcbSource(workspace, "netlist"), "netlist");
    assert.equal(choosePcbSource(workspace, "TSCIRCUIT"), "tscircuit");
    // 标准布局：图直接放在 hardware/ 根，hardware/kicad 还不存在（首次设计就是这样）。
    mkdirSync(workspace.root, { recursive: true });
    writeFileSync(join(workspace.root, "D_NFC.kicad_sch"), "(kicad_sch)\n");
    assert.equal(choosePcbSource(workspace, "auto"), "netlist");
    assert.equal(choosePcbSource(workspace, "tscircuit"), "tscircuit");
    // 未设置按 auto：有原理图就该走网表，不再是「默认 tscircuit」（S261）。
    assert.equal(choosePcbSource(workspace, undefined), "netlist");
    assert.equal(choosePcbSource(workspace, "unknown-value"), "netlist");
    // hardware/schematic 是画出来的手绘层，优先级高于 hardware 根（findSourceSchematic 的第一站）。
    mkdirSync(join(workspace.root, "schematic"), { recursive: true });
    writeFileSync(join(workspace.root, "schematic", "root.kicad_sch"), "(kicad_sch)\n");
    assert.equal(choosePcbSource(workspace, "auto"), "netlist");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});


test("来源选择：只有手写模型也算有图，auto 不走旧路（S280）", () => {
  const dir = scratch();
  try {
    const workspace = planEcadWorkspace(dir, "");
    mkdirSync(join(workspace.root, "schematic"), { recursive: true });
    writeFileSync(join(workspace.root, "schematic", "source.project.json"), '{ "projectName": "x", "parts": [], "nets": [] }\n');
    // 还没有 .kicad_sch：设计时由 source 流水线先出图再走同一条网表路，所以这里必须判成 netlist。
    assert.equal(choosePcbSource(workspace, undefined), "netlist");
    assert.equal(choosePcbSource(workspace, "auto"), "netlist");
    // 显式 tscircuit 仍然优先：有人要旧路就给他旧路。
    assert.equal(choosePcbSource(workspace, "tscircuit"), "tscircuit");
    // 建板前不再要求 tscircuit 运行时：否则 ecad_design 会在这一步早退（S280）。
    assert.equal(designRequiresRuntime(workspace), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});


test("回退策略：显式 netlist 的失败要报错，auto 宁可回退也不交付缺件板", () => {
  assert.equal(netlistAcceptance({ explicit: true, ok: false, skipped: 0 }), "reject");
  assert.equal(netlistAcceptance({ explicit: false, ok: false, skipped: 0 }), "fallback");
  assert.equal(netlistAcceptance({ explicit: false, ok: true, skipped: 2 }), "fallback");
  assert.equal(netlistAcceptance({ explicit: true, ok: true, skipped: 2 }), "accept");
  assert.equal(netlistAcceptance({ explicit: false, ok: true, skipped: 0 }), "accept");
});


test("P4 前置：tscircuit 只在旧路动态加载，网表路不引入", () => {
  const text = readFileSync(new URL("../lib/engine/ecad/design.js", import.meta.url), "utf8");
  assert.equal(/from "\.\/tsci\.js"/u.test(text), false, "design.js 不应静态 import tsci.js");
  assert.match(text, /await import\("\.\/tsci\.js"\)/u);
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

test("填铜：只传板文件，失败时把 stderr 末行带出来", async () => {
  const dir = scratch();
  try {
    const pcbFile = join(dir, "board.kicad_pcb");
    writeFileSync(pcbFile, "(kicad_pcb)\n");
    const ok = fakeSubprocess(() => ({ stdout: "FILLED\n" }));
    assert.deepEqual(await fillZones({ subprocess: ok, python: "C:/KiCad/bin/python.exe", pcbFile }), { ok: true, error: "" });
    assert.equal(ok.calls[0].argv[1].endsWith("pcbnew-fill.py"), true);
    assert.deepEqual(ok.calls[0].argv.slice(2), [pcbFile]);

    const bad = fakeSubprocess(() => ({ exitCode: 1, stderr: "line one\nzone fill failed" }));
    const failed = await fillZones({ subprocess: bad, python: "C:/KiCad/bin/python.exe", pcbFile });
    assert.equal(failed.ok, false);
    assert.match(failed.error, /zone fill failed/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
