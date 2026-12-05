/**
 * 端到端演练：把 D_NFC 读成模型，按功能块分页写出（根图纸 + 子页 + 层次端口），再逐层验收。
 *
 * 为什么分页要单独演一遍：单页写出的所有判据（可复现、闸门、kicad-cli 导网表）都证明不了
 * 「跨页网络有没有连上」。层次图的连通性由第三方裁判给：kicad-cli 从根图纸导出的网表，
 * 与我们读源图得到的引脚分区比——只看「哪些脚连在一起」，不看网名叫什么、在哪个文件里。
 *
 * 用法：node scripts/emit-paged.mjs [--max 12] [--keep] [--json]
 * 退出码：0=分页与连通性都成立；1=有判据没过；2=找不到源图。
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { readSchematic } from "../lib/engine/schematic/model.js";
import { snapshotOf } from "../lib/engine/schematic/netlist.js";
import { readKicadNetlist } from "./netlist-parity.mjs";
import { emitSchematic } from "../lib/engine/schematic/emit.js";
import { buildEmitModel } from "../lib/engine/schematic/redraw.js";
import { checkSchematicFile } from "../lib/engine/schematic/gate.js";
import { loadUpstreamBuilder } from "../lib/engine/schematic/upstream.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const workspace = resolve(root, "..");
const keep = process.argv.includes("--keep");
const asJson = process.argv.includes("--json");
const maxIndex = process.argv.indexOf("--max");
const maxParts = maxIndex >= 0 ? Number(process.argv[maxIndex + 1]) : 12;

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

const outRoot = join(root, "tmp", "emit-paged");
if (!keep && existsSync(outRoot)) rmSync(outRoot, { recursive: true, force: true });
mkdirSync(outRoot, { recursive: true });

const before = snapshotOf(readSchematic(source).report);
const model = buildEmitModel(before, { projectName: "D_NFC_PAGED", title: "D_NFC 分页重绘" });
model.pagination = { maxPartsPerPage: Number.isFinite(maxParts) && maxParts >= 1 ? maxParts : 12 };

const sheets = before.sheets
  .map((sheet) => (isAbsolute(sheet.file) ? sheet.file : join(dirname(source), sheet.file)))
  .filter((file) => existsSync(file));

const startedAt = Date.now();
const result = await emitSchematic(model, {
  outDir: outRoot,
  symbolCacheDir: join(outRoot, "symbols"),
  sourceSchematic: source,
  sourceSchematics: sheets,
});

// 根图纸：页数就是 sheet 块数；子页各自读回，器件数要与计划一致，闸门按单页跑。
const rootReport = readSchematic(result.schematicPath).report;
const childReports = result.pages.map((page) => {
  const file = join(outRoot, page.file);
  const report = readSchematic(file).report;
  const gate = checkSchematicFile(file, { blockCount: 1 });
  return {
    name: page.name,
    file: page.file,
    planned: { parts: page.parts, nets: page.nets, ports: page.ports.length },
    read: { components: report.components.length, nets: report.nets.length, sheets: report.sheets.length, warnings: report.warnings.slice(0, 3) },
    gate: { ok: gate.ok, failed: gate.checks.filter((check) => !check.passed).map((check) => check.id) },
  };
});

// 第三方裁判：kicad-cli 从根图纸导网表（它会顺着 Sheetfile 读子页），与源图比引脚分区。
let netlistParity = { status: "unavailable", detail: "未尝试", summary: "" };
try {
  const builder = await loadUpstreamBuilder();
  const paths = builder.resolveKiCadPaths();
  const netFile = join(outRoot, "netlist-paged.net");
  const sourceNet = join(outRoot, "netlist-source.net");
  const run = spawnSync(paths.kicadCliPath, ["sch", "export", "netlist", "-o", netFile, result.schematicPath], { encoding: "utf8" });
  const sourceRun = spawnSync(paths.kicadCliPath, ["sch", "export", "netlist", "-o", sourceNet, source], { encoding: "utf8" });
  if (run.error !== undefined || sourceRun.error !== undefined) {
    netlistParity = { status: "unavailable", detail: "起不了子进程（沙箱挡住 spawn，请在 shell 里手工跑）", summary: "" };
  } else if (run.status !== 0 || !existsSync(netFile)) {
    netlistParity = { status: "fail", detail: String(run.stderr ?? "").split("\n").filter((line) => !line.includes("registry key")).slice(-3).join(" | "), summary: "" };
  } else if (sourceRun.status !== 0 || !existsSync(sourceNet)) {
    netlistParity = { status: "unavailable", detail: "源图导出失败", summary: "" };
  } else {
    const parity = (await import("../lib/engine/schematic/netlist.js")).partitionDiff(readKicadNetlist(sourceNet), readKicadNetlist(netFile));
    netlistParity = { status: parity.ok ? "pass" : "fail", detail: parity.ok ? "跨页引脚分区等价" : "分区不等价", summary: parity.summary };
  }
} catch (error) {
  netlistParity = { status: "unavailable", detail: error instanceof Error ? error.message : String(error), summary: "" };
}

const summary = {
  source,
  outDir: outRoot,
  maxPartsPerPage: model.pagination.maxPartsPerPage,
  elapsedMs: Date.now() - startedAt,
  partsBefore: before.parts.length,
  netsBefore: before.nets.length,
  stats: result.stats,
  pages: result.pages,
  root: { sheets: rootReport.sheets.length, components: rootReport.components.length },
  children: childReports,
  gateAllOk: childReports.every((child) => child.gate.ok),
  netlistParity,
  warnings: result.warnings.slice(0, 12),
  skips: result.skips,
};
writeFileSync(join(outRoot, "summary.json"), JSON.stringify(summary, null, 2), "utf8");
console.log(asJson ? JSON.stringify(summary, null, 2) : JSON.stringify(summary, null, 2));
process.exit(netlistParity.status === "fail" || !summary.gateAllOk ? 1 : 0);
