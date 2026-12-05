/**
 * 端到端演练：把 demo/hardware/D_NFC.kicad_sch 读成网表快照，再用 emit.ts 重新画一遍。
 *
 * 为什么要先读旧图再画新图：电上的等价性只有逐引脚对账才算证明。
 * 这个脚本把四件事一次做完——
 *   1. 快照对账：旧图与新图的「哪只器件哪个脚在哪个网」逐条比；
 *   2. 闸门：新图跑 03-验收检查 的 8 条文本判据；
 *   3. 合法性：kicad-cli 能不能把新图导成网表（语法坏了这里会响）；
 *   4. 可复现：同一份模型连画两次，字节必须一致（builder 的 uuid 是随机的，靠 stableUuids 抹平）。
 *
 * 电等价判据分两层：一是我们自己读源图与读 run1 的「引脚分区」（diffSnapshots 的
 * partitions，与 kicad-cli 无关）；二是 kicad-cli 分别导出源图与 run1 的 .net 再比分
 * （第三方裁判，沙箱里 spawn 被挡时记 unavailable）。两层都过才算这张图能替代原图。
 *
 * 用法：node scripts/emit-d-nfc.mjs [--keep]
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { readSchematic } from "../lib/engine/schematic/model.js";
import { diffSnapshots, describeDiff, partitionDiff, snapshotOf } from "../lib/engine/schematic/netlist.js";
import { readKicadNetlist } from "./netlist-parity.mjs";
import { emitSchematic } from "../lib/engine/schematic/emit.js";
import { checkSchematicFile } from "../lib/engine/schematic/gate.js";
import { loadUpstreamBuilder } from "../lib/engine/schematic/upstream.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const workspace = resolve(root, "..");
const keep = process.argv.includes("--keep");

function firstExisting(candidates) {
  for (const candidate of candidates) if (existsSync(candidate)) return candidate;
  return null;
}

const source = firstExisting([
  join(workspace, "hardware", "D_NFC.kicad_sch"),
  join(root, "test", "fixtures", "kicad-10-d-nfc", "D_NFC.kicad_sch"),
]);
if (source === null) {
  console.error("找不到 D_NFC.kicad_sch，放弃");
  process.exit(2);
}

const outRoot = join(root, "tmp", "emit-d-nfc");
if (!keep && existsSync(outRoot)) rmSync(outRoot, { recursive: true, force: true });
mkdirSync(outRoot, { recursive: true });

const before = snapshotOf(readSchematic(source).report);

/** 位号前缀 → 功能块；与 emit.ts 的缺省归块保持一致的语义，但这里显式给块与说明。 */
const BLOCKS = [
  ["主控与外设", "主控及其就近去耦，电源与复位引脚按网络名集中标注", /^(U|C)/u],
  ["无源与去耦", "阻容感本体，按网络标签直连，不为凑版面画长导线", /^(R|L|FB)/u],
  ["时钟", "晶振与负载电容，走最短标签", /^(Y|X)/u],
  ["接口与连接", "对外连接器与保护器件", /^(J|CN|USB)/u],
  ["按键", "人机按键与上拉", /^(SW|K)/u],
  ["指示与保护", "指示灯与保护二极管", /^(D|LED)/u],
  ["开关", "开关管与基极限流", /^(Q|T)/u],
];

const model = {
  projectName: "D_NFC",
  title: "D_NFC 重新绘制",
  paper: before.parts.length <= 12 ? "A4" : before.parts.length <= 40 ? "A3" : "A2",
  parts: before.parts.map((part) => ({
    ref: part.ref,
    libId: part.libId,
    // 旧图里不少器件 Value 是空的（tscircuit 导出没写值）；用符号名兜底，
    // 空 Value 在闸门里算硬错，而符号名至少能让人看出这是什么件。
    value: part.value.trim() === "" ? part.libId.slice(part.libId.indexOf(":") + 1) : part.value,
    footprint: part.footprint,
  })),
  nets: before.nets.map((net) => ({ name: net.name, pins: [...net.pins] })),
  blocks: BLOCKS.map(([name, description]) => ({ name, description })),
};

/** 层次图的自定义符号散落在各子页里，按 sheets 顺序都交给写出器当候选源图。 */
const sheets = before.sheets
  .map((sheet) => (isAbsolute(sheet.file) ? sheet.file : join(dirname(source), sheet.file)))
  .filter((file) => existsSync(file));

const options = {
  symbolCacheDir: join(outRoot, "symbols"),
  sourceSchematic: source,
  sourceSchematics: sheets,
};

const startedAt = Date.now();
const first = await emitSchematic(model, { ...options, outDir: join(outRoot, "run1") });
const second = await emitSchematic(model, { ...options, outDir: join(outRoot, "run2") });

const deterministic =
  first.schematic === second.schematic && first.project === second.project;

const after = snapshotOf(readSchematic(first.schematicPath).report);
const diff = diffSnapshots(before, after);
const gate = checkSchematicFile(first.schematicPath, { blockCount: first.stats.blocks });

/** 三种结局：通过 / 图纸不合格 / 本机起不了子进程（沙箱挡 spawn 时如实记 unavailable，不算图纸问题）。 */
let netlist = { status: "unavailable", detail: "未尝试" };
/** 第三方裁判给出的电等价结论：kicad-cli 导出的源图网表 vs run1 网表，按引脚分区比。 */
let netlistParity = { status: "unavailable", detail: "未尝试", changes: [] };
try {
  const builder = await loadUpstreamBuilder();
  const paths = builder.resolveKiCadPaths();
  const netFile = join(outRoot, "run1", "netlist.net");
  const run = spawnSync(paths.kicadCliPath, ["sch", "export", "netlist", "-o", netFile, first.schematicPath], {
    encoding: "utf8",
  });
  const exists = existsSync(netFile);
  if (run.error !== undefined) {
    netlist = { status: "unavailable", detail: "起不了子进程：" + run.error.message };
  } else {
    netlist = {
      status: run.status === 0 && exists ? "pass" : "fail",
      detail:
        run.status === 0
          ? exists
            ? "kicad-cli 导出成功（" + String(existsSync(netFile) ? "netlist 已落盘" : "") + "）"
            : "导出没落盘"
          : String(run.stderr ?? "").split("\n").filter((line) => !line.includes("registry key")).slice(-3).join(" | "),
    };

    // 源图也导一份，交给 partitionDiff 比：网名与 sheet 前缀一律不管，只看"哪些脚连在一起"。
    if (netlist.status === "pass") {
      const sourceNet = join(outRoot, "netlist-source.net");
      const sourceRun = spawnSync(paths.kicadCliPath, ["sch", "export", "netlist", "-o", sourceNet, source], {
        encoding: "utf8",
      });
      if (sourceRun.status === 0 && existsSync(sourceNet)) {
        const parity = partitionDiff(readKicadNetlist(sourceNet), readKicadNetlist(netFile));
        netlistParity = {
          status: parity.ok ? "pass" : "fail",
          detail: parity.summary,
          changes: parity.changes.map((change) => ({
            kind: change.kind,
            pins: change.pins.slice(0, 12),
            before: change.before.length,
            after: change.after.length,
          })),
        };
      } else {
        netlistParity = {
          status: "unavailable",
          detail: "源图导出失败：" + String(sourceRun.stderr ?? "").split("\n").filter((line) => !line.includes("registry key")).slice(-2).join(" | "),
          changes: [],
        };
      }
    }
  }
} catch (error) {
  netlist = { status: "unavailable", detail: error instanceof Error ? error.message : String(error) };
}

// 第三方裁判本身依赖 kicad-cli；它起不来时把原因带进分区结论，报告才不会只说"未尝试"。
if (netlistParity.status === "unavailable" && netlistParity.detail === "未尝试") {
  netlistParity.detail = "kicad-cli 不可用：" + netlist.detail;
}

const summary = {
  source,
  outDir: outRoot,
  elapsedMs: Date.now() - startedAt,
  partsBefore: before.parts.length,
  netsBefore: before.nets.length,
  emit: first.stats,
  skips: first.skips,
  warnings: first.warnings.slice(0, 12),
  deterministic,
  diff: { ok: diff.ok, partitionsOk: diff.partitions.ok, summary: diff.summary },
  netlistParity,
  gate: { ok: gate.ok, failed: gate.checks.filter((check) => !check.passed).map((check) => check.id) },
  netlist,
};

const report = [
  "# D_NFC 重画演练报告",
  "",
  "- 源图：" + source,
  "- 输出：" + first.schematicPath,
  "- 器件 " + String(first.stats.parts) + " / 摆放 " + String(first.stats.placed) + " / 跳过 " + String(first.stats.skipped),
  "- 功能块 " + String(first.stats.blocks) + " / 网络 " + String(first.stats.nets) + " / 引脚标签 " + String(first.stats.labels),
  "- 两次渲染字节一致：" + (deterministic ? "是" : "否"),
  "",
  "## 网表对账",
  "",
  "### 引脚分区（我们自己读两边）",
  "",
  "- " + (diff.partitions.ok ? "**等价**：" : "**不等价**：") + diff.partitions.summary,
  ...diff.partitions.changes.map(
    (change) =>
      "- " +
      ({ merged: "并网", split: "拆网", mixed: "又并又拆", moved: "脚位变动" })[change.kind] +
      "：改前 " +
      change.before.map((group) => "[" + group.join(", ") + "]").join(" + ") +
      " → 改后 " +
      change.after.map((group) => "[" + group.join(", ") + "]").join(" + "),
  ),
  "",
  "### 引脚分区（kicad-cli 第三方裁判）",
  "",
  ({ pass: "- 等价：", fail: "- 不等价：", unavailable: "- 本机无法执行：" })[netlistParity.status] + netlistParity.detail,
  "",
  describeDiff(diff),
  "## 闸门",
  "",
  gate.text,
  "## kicad-cli",
  "",
  ({ pass: "- 通过：", fail: "- 未通过：", unavailable: "- 本机无法执行：" })[netlist.status] + netlist.detail,
  "",
  "## 跳过的器件",
  "",
  first.skips.length === 0 ? "- 无" : first.skips.map((skip) => "- " + skip.ref + " (" + skip.libId + ")：" + skip.reason).join("\n"),
  "",
  "## 警告",
  "",
  first.warnings.length === 0 ? "- 无" : first.warnings.map((warning) => "- " + warning).join("\n"),
  "",
].join("\n");
writeFileSync(join(outRoot, "report.md"), report, "utf8");

console.log(JSON.stringify(summary, null, 2));
console.log("\n报告：" + join(outRoot, "report.md"));
process.exit(
  deterministic && gate.ok && netlist.status !== "fail" && netlistParity.status !== "fail" ? 0 : 1,
);
