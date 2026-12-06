/**
 * 从 source JSON 出原理图的端到端验收：判据全部交给外部裁判（kicad-cli），不信我们自己的读图端。
 *
 * 断言的着力点：
 *   · source 里声明的每一条网络，在 kicad-cli 导出的网表里就是同一个网络（网名 + 端点集合都对得上）
 *   · 网表里不存在 source 没声明的「多端网络」——源模型真的决定了电连接，而不是布局顺手连的
 *   · noConnect 的单端网络不进图，但命令行必须把「为什么没画」说清楚
 *   · 同一份 source 重跑一次，产物字节级一致（否则每次重跑都进 diff，评审无法判断改了什么）
 *
 * 缺 kicad-cli 或缺符号库时标记 skip 并说清原因：没有裁判就不给"通过"。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { findSymbol } from "../lib/engine/schematic/symbol-map.js";
import { readKicadNetlist } from "../scripts/netlist-parity.mjs";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(TEST_DIR, "..");
const CLI = path.join(ROOT, "scripts", "emit-from-source.mjs");
const FIXTURE = path.join(TEST_DIR, "fixtures", "source-min");
const SOURCE_FILE = path.join(FIXTURE, "source.project.json");

const source = JSON.parse(readFileSync(SOURCE_FILE, "utf8"));

/** 声明里真正要画进图的网络；单端点/noConnect 的会被写出器丢掉，判据也必须跟着丢。 */
const connectedNets = source.nets.filter((net) => net.noConnect !== true && net.pins.length >= 2);
const declaredPins = connectedNets.flatMap((net) => net.pins).sort();

const KICAD_CLI_CANDIDATES = [
  process.env.KICAD_CLI,
  "D:/app/KiCad/10.0/bin/kicad-cli.exe",
  "C:/Program Files/KiCad/10.0/bin/kicad-cli.exe",
  "C:/Program Files/KiCad/9.0/bin/kicad-cli.exe",
  "kicad-cli",
];

function resolveKicadCli() {
  for (const candidate of KICAD_CLI_CANDIDATES) {
    if (typeof candidate !== "string" || candidate === "") continue;
    const looksLikePath = candidate.includes("/") || candidate.includes("\\");
    if (looksLikePath && !existsSync(candidate)) continue;
    const probe = spawnSync(candidate, ["--version"], { encoding: "utf8", timeout: 60000, windowsHide: true });
    if (probe.status === 0) return candidate;
  }
  return "";
}

const KICAD_CLI = resolveKicadCli();
// 符号库是写出器的前提：缺一个符号只会得到一张缺器件的图，那种"通过"没有意义。
const missingSymbols = source.parts.map((part) => part.libId).filter((libId) => findSymbol(libId).found === null);

const SETUP_PROBLEM = missingSymbols.length > 0
  ? "本机符号库解析不到：" + missingSymbols.join(", ")
  : "";

const NETLIST_PROBLEM = KICAD_CLI === ""
  ? "找不到可用的 kicad-cli（kicad-cli --version 失败），端到端网表对照无法执行"
  : "";

// node:test 把 `skip: ""` 也当成"跳过"，所以没理由时干脆不给这个字段。
function skipIf(reason) {
  return reason === "" ? {} : { skip: reason };
}

if (SETUP_PROBLEM !== "" || NETLIST_PROBLEM !== "") {
  console.warn("[skip] " + [SETUP_PROBLEM, NETLIST_PROBLEM].filter((item) => item !== "").join("；"));
}

const scratchDirs = [];

function scratch(prefix) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
}

function runCli(args) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 300000,
    windowsHide: true,
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function runJson(args) {
  const result = runCli([...args, "--json"]);
  let payload;
  try {
    payload = JSON.parse(result.stdout.trim());
  } catch (error) {
    throw new Error("命令行没有输出可解析的 JSON（exit=" + String(result.status) + "）：" + result.stdout.slice(0, 400) + result.stderr.slice(0, 400));
  }
  return { ...result, payload };
}

/** 逐文件 sha256：只要有一个字节变了就报出来，避免"看起来一样"的假稳定。 */
function snapshotDir(dir) {
  const hashes = new Map();
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else hashes.set(path.relative(dir, full), createHash("sha256").update(readFileSync(full)).digest("hex"));
    }
  };
  walk(dir);
  return hashes;
}

function exportNetlist(schematicPath, outFile) {
  const result = spawnSync(KICAD_CLI, ["sch", "export", "netlist", "-o", outFile, schematicPath], {
    encoding: "utf8",
    timeout: 180000,
    windowsHide: true,
  });
  assert.equal(result.status, 0, "kicad-cli 导网表失败：" + (result.stdout ?? "") + (result.stderr ?? ""));
  assert.ok(existsSync(outFile), "kicad-cli 报成功但没有产出网表：" + outFile);
  return readKicadNetlist(outFile);
}

/** 单层图的网名带 "/" 前缀（KiCad 的层次路径），判据只认最后一段，避免被前缀格式绊住。 */
const netLeaf = (name) => name.split("/").filter((part) => part !== "").pop() ?? name;

let emitted = null;

/** 生成只做一次：多个用例共享同一份产物，跑得慢的是 kicad-cli 而不是我们。 */
function ensureEmitted() {
  if (emitted !== null) return emitted;
  const outDir = path.join(scratch("dsh-ecad-source-out-"), "out");
  const first = runJson(["--project", FIXTURE, "--out", outDir, "--force"]);
  assert.equal(first.status, 0, "命令行失败：" + first.stdout.slice(0, 2000) + first.stderr.slice(0, 1000));
  assert.equal(first.payload.ok, true, "命令行报告失败：" + JSON.stringify(first.payload).slice(0, 1000));
  emitted = { outDir, first: first.payload, before: snapshotDir(outDir) };
  return emitted;
}

after(() => {
  for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
});

test("生成原理图：5 个器件全部落图，产物齐全", skipIf(SETUP_PROBLEM), () => {
  const { outDir, first } = ensureEmitted();
  assert.equal(first.stats.parts, source.parts.length);
  assert.equal(first.stats.placed, source.parts.length);
  assert.equal(first.stats.skipped, 0);
  assert.deepEqual(first.skips, []);
  for (const file of [first.schematicPath, first.projectPath, first.designPlanPath]) {
    assert.ok(existsSync(file), "产物缺失：" + file);
  }
  assert.ok(first.schematicPath.startsWith(outDir));
  assert.ok(readFileSync(first.designPlanPath, "utf8").trim().length > 200, "设计计划短于 200 字，builder 会拒收");
});

test("网表判据：每个声明网络在网表里就是同一个网络（网名 + 端点集合完全相同）", skipIf(SETUP_PROBLEM || NETLIST_PROBLEM), () => {
  const { outDir, first } = ensureEmitted();
  const netFile = path.join(outDir, "check.net");
  const nets = exportNetlist(first.schematicPath, netFile);
  // KiCad 给每个没接的脚单独开一个 unconnected-(...) 网络；那些脚 source 从来没声明过，不算电连接。
  const real = nets.filter((net) => !net.name.startsWith("unconnected-"));

  const actualByName = new Map(real.map((net) => [netLeaf(net.name), net.pins.slice().sort()]));
  for (const net of connectedNets) {
    assert.ok(actualByName.has(net.name), "网表里没有网络 " + net.name + "，实际网络：" + [...actualByName.keys()].join(", "));
    assert.deepEqual(actualByName.get(net.name), net.pins.slice().sort(), "网络 " + net.name + " 的端点与 source 声明不一致");
  }
  assert.equal(actualByName.size, connectedNets.length, "网表里多出了 source 没声明的网络：" + [...actualByName.keys()].filter((name) => !connectedNets.some((net) => net.name === name)).join(", "));

  const actualPins = real.flatMap((net) => net.pins).sort();
  assert.deepEqual(actualPins, declaredPins, "网表端点集合与 source 声明不完全相等");
});

test("noConnect：单端网络不进网表，但命令行给出对应诊断", skipIf(SETUP_PROBLEM || NETLIST_PROBLEM), () => {
  const { outDir, first } = ensureEmitted();
  const ncNets = source.nets.filter((net) => net.noConnect === true || net.pins.length < 2);
  assert.ok(ncNets.length > 0, "样本工程里必须有一条 noConnect 网络才测得到这条判据");
  const ncPins = new Set(ncNets.flatMap((net) => net.pins));

  const nets = exportNetlist(first.schematicPath, path.join(outDir, "check-nc.net"));
  const real = nets.filter((net) => !net.name.startsWith("unconnected-"));
  for (const net of real) {
    for (const pin of net.pins) assert.ok(!ncPins.has(pin), "noConnect 的端点 " + pin + " 出现在了网络 " + net.name + " 里");
  }
  // 引脚确实存在、只是没接：KiCad 会给出 unconnected-(...) 网络，这正好反证它没被连到别处。
  const leftOver = nets.filter((net) => net.name.startsWith("unconnected-")).flatMap((net) => net.pins);
  for (const pin of ncPins) assert.ok(leftOver.includes(pin), "noConnect 端点 " + pin + " 既没连上也没被标成未连接，说明它根本没落图");

  const notes = first.notes.join("\n");
  for (const net of ncNets) assert.ok(notes.includes(net.name), "命令行没有说明网络 " + net.name + " 为什么没画进图：" + notes);
  assert.ok(/noConnect|单端|1 个端点/u.test(notes), "诊断里没写原因：" + notes);
});

test("重跑稳定：同一份 source 写第二次，产物字节级一致", skipIf(SETUP_PROBLEM), () => {
  const { outDir } = ensureEmitted();
  // 基线要现取：前面的网表用例会往同一目录写 check.net / .kicad_prl，
  // 拿第一次写出时的快照比会把「别的用例新增的文件」误报成重跑不稳定。
  const before = snapshotDir(outDir);
  const again = runJson(["--project", FIXTURE, "--out", outDir, "--force"]);
  assert.equal(again.status, 0, "第二次写出失败：" + again.stdout.slice(0, 1000));
  const after = snapshotDir(outDir);
  const changed = [];
  for (const [file, hash] of before) {
    if (!after.has(file)) changed.push(file + "（第二次没产出）");
    else if (after.get(file) !== hash) changed.push(file + "（内容变了）");
  }
  for (const file of after.keys()) if (!before.has(file)) changed.push(file + "（第二次新增）");
  assert.deepEqual(changed, [], "重跑后这些文件不是字节级一致的：" + changed.join("; "));
});

test("source 自检有 error 时拒绝写出，退出码 1", skipIf(SETUP_PROBLEM), () => {
  const badDir = scratch("dsh-ecad-source-bad-");
  writeFileSync(path.join(badDir, "source.project.json"), JSON.stringify({
    projectName: "bad-min",
    parts: [{ ref: "R1", libId: "Device:R", value: "1k" }],
    nets: [{ name: "ONLY_ONE", pins: ["R1.1"] }],
  }, null, 2));
  const run = runJson(["--project", badDir]);
  assert.equal(run.status, 1, "自检没过时必须 exit 1");
  assert.equal(run.payload.ok, false);
  assert.equal(run.payload.stage, "source");
  const codes = run.payload.diagnostics.map((item) => item.code);
  assert.ok(codes.includes("source.net.single"), "诊断里应有 source.net.single，实际：" + codes.join(", "));
  assert.ok(!existsSync(path.join(badDir, "schematic-from-source")), "自检失败时不该产出任何图纸目录");
});

test("输出目录已存在且没给 --force 时拒绝覆盖", skipIf(SETUP_PROBLEM), () => {
  const { outDir } = ensureEmitted();
  const run = runCli(["--project", FIXTURE, "--out", outDir]);
  assert.equal(run.status, 1);
  assert.ok(run.stdout.includes("已存在"), "应提示目录已存在：" + run.stdout.slice(0, 400));
});

test("用法错误（缺 --project）退出码 2", () => {
  const run = runCli([]);
  assert.equal(run.status, 2);
});
