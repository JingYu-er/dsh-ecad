/**
 * 从手写 source JSON 直接写出 KiCad 原理图，全程不碰 tscircuit。
 *
 * 为什么要有这个命令行：source 模型是新的「工程源」，改一行 JSON 就要重出一张图。
 * 走插件工具层要起一次会话、还要先有一张原图可供对账，而这条路径根本没有原图；
 * 命令行让「改 source → 重出图 → 导网表」能在一次 shell 里跑完，测试也才能把它当黑盒。
 *
 * 用法：node scripts/emit-from-source.mjs --project <dir> [--out <dir>] [--force] [--json]
 * 退出码：0=写出成功；1=source 自检有 error / 写出失败 / 输出目录已存在；2=用法错误。
 */
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

import { emitSchematic } from "../lib/engine/schematic/emit.js";
import {
  formatDiagnostics,
  hasErrors,
  readSourceProject,
  sourceToEmitModel,
} from "../lib/engine/schematic/source.js";

/** 产物落在工程目录下的固定子目录：与用户手绘图（hardware/schematic）分开，删起来不心疼。 */
const DEFAULT_OUT_DIRNAME = "schematic-from-source";

const USAGE = [
  "用法：node scripts/emit-from-source.mjs --project <dir> [--out <dir>] [--force] [--json]",
  "  --project <dir>  source 工程目录（含 source.project.json / schematic.source.json / source.json）",
  "  --out <dir>      产物目录，缺省 <project>/" + DEFAULT_OUT_DIRNAME,
  "  --force          产物目录已存在时先删掉上次产物（*.kicad_sch / *.kicad_pro / design-plan.md / symbols/）再写",
  "  --json           只输出一行机器可读 JSON（失败时也是 JSON）",
].join("\n");

function parseArgs(argv) {
  const args = { project: "", out: "", force: false, json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--json") { args.json = true; continue; }
    if (token === "--force") { args.force = true; continue; }
    if (token === "--help" || token === "-h") return { help: true };
    const eq = token.indexOf("=");
    const name = eq < 0 ? token : token.slice(0, eq);
    const value = eq < 0 ? undefined : token.slice(eq + 1);
    if (name === "--project" || name === "--out") {
      const next = value ?? argv[index + 1];
      if (next === undefined || next.startsWith("--")) return { error: name + " 缺少目录参数" };
      if (value === undefined) index += 1;
      if (name === "--project") args.project = next;
      else args.out = next;
      continue;
    }
    return { error: "不认识的参数：" + token };
  }
  return args;
}

/** source 里被写出器主动丢掉、但用户必须看见的网络（单端点或 noConnect），否则会以为图漏了东西。 */
function droppedNets(project) {
  return project.nets
    .filter((net) => net.noConnect === true || net.pins.length < 2)
    .map((net) => ({
      name: net.name,
      pins: [...net.pins],
      reason: net.noConnect === true ? "noConnect" : "single-pin",
    }));
}

/** 同一份结论两种出口：人读的文本与机器读的 JSON，字段名保持一致，避免测试另造一套判据。 */
function report(payload, json) {
  if (json) {
    process.stdout.write(JSON.stringify(payload) + "\n");
    return;
  }
  const lines = [];
  if (payload.ok) {
    lines.push("source 工程：" + payload.file);
    lines.push("项目 " + payload.project + "  器件 " + String(payload.stats.parts) + "  落图 " + String(payload.stats.placed) + "  跳过 " + String(payload.stats.skipped));
    lines.push("网络 " + String(payload.stats.nets) + "  标签 " + String(payload.stats.labels) + "  功能块 " + String(payload.stats.blocks));
    lines.push("原理图：" + payload.schematicPath);
    lines.push("工程文件：" + payload.projectPath);
    lines.push("设计计划：" + payload.designPlanPath);
    lines.push("source 自检：" + (payload.diagnostics.length === 0 ? "通过" : formatDiagnostics(payload.diagnostics)));
    if (payload.skips.length > 0) {
      for (const skip of payload.skips) lines.push("跳过器件 " + skip.ref + "（" + skip.libId + "）：" + skip.reason);
    }
    if (payload.warnings.length > 0) {
      for (const warning of payload.warnings) lines.push("警告：" + warning);
    }
    for (const note of payload.notes) lines.push(note);
  } else {
    lines.push(payload.message);
    for (const line of payload.detail ?? []) lines.push(line);
  }
  process.stdout.write(lines.join("\n") + "\n");
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.help === true) {
    process.stdout.write(USAGE + "\n");
    return 0;
  }
  if (parsed.error !== undefined) {
    process.stderr.write(parsed.error + "\n" + USAGE + "\n");
    return 2;
  }
  if (parsed.project === "") {
    process.stderr.write(USAGE + "\n");
    return 2;
  }

  const projectDir = resolve(parsed.project);
  const found = readSourceProject(projectDir);
  if (found === null) {
    report({ ok: false, stage: "locate", projectDir, message: "没有 source 工程文件：" + projectDir + " 里找不到 source.project.json / schematic.source.json / source.json", diagnostics: [] }, parsed.json);
    return 1;
  }

  // error 级诊断就不该走到写出器：它会先过一遍模型自检再抛一个与用户输入无关的错，
  // 那样用户看不到「哪条网络写坏了」。
  if (hasErrors(found.diagnostics)) {
    report({ ok: false, stage: "source", file: found.file, projectDir, message: "source 自检未通过", detail: formatDiagnostics(found.diagnostics).split("\n"), diagnostics: found.diagnostics }, parsed.json);
    return 1;
  }
  if (found.project === null) {
    report({ ok: false, stage: "source", file: found.file, projectDir, message: "source 解析失败", detail: formatDiagnostics(found.diagnostics).split("\n"), diagnostics: found.diagnostics }, parsed.json);
    return 1;
  }

  const project = found.project;
  const outDir = parsed.out === "" ? join(projectDir, DEFAULT_OUT_DIRNAME) : resolve(parsed.out);
  if (existsSync(outDir)) {
    // 只删自己生成的目录，且必须显式 --force：目录里可能有上一次人工改过的图。
    if (!parsed.force) {
      report({ ok: false, stage: "outDir", file: found.file, projectDir, outDir, message: "输出目录已存在：" + outDir + "；确认覆盖请加 --force", diagnostics: found.diagnostics }, parsed.json);
      return 1;
    }
    // 不能整目录删：--out 常常就指向 source.project.json 所在的 hardware/schematic，
    // 整目录 rmSync 会把模型自己删掉（S285 实测：出完图源文件跟着消失，同目录还带走了
    // 外部工具写的缓存）。这里只清上一次的产物，其余文件原样留着。
    const stale = readdirSync(outDir).filter((name) => name.endsWith(".kicad_sch") || name.endsWith(".kicad_pro") || name === "design-plan.md");
    for (const name of stale) rmSync(join(outDir, name), { force: true });
    rmSync(join(outDir, "symbols"), { recursive: true, force: true });
  }

  const model = sourceToEmitModel(project);
  let result;
  try {
    result = await emitSchematic(model, {
      outDir,
      symbolCacheDir: join(outDir, "symbols"),
      preferSubset: true,
    });
  } catch (error) {
    report({ ok: false, stage: "emit", file: found.file, projectDir, outDir, message: "写出失败：" + (error instanceof Error ? error.message : String(error)), diagnostics: found.diagnostics }, parsed.json);
    return 1;
  }

  const notes = droppedNets(project).map((net) =>
    "[skip] 网络 " + net.name + "（" + net.pins.join(", ") + "）不画进图：" + (net.reason === "noConnect" ? "标了 noConnect" : "只有 1 个端点"),
  );
  report({
    ok: true,
    file: found.file,
    projectDir,
    outDir,
    project: project.projectName,
    schematicPath: result.schematicPath,
    projectPath: result.projectPath,
    designPlanPath: result.designPlanPath,
    stats: result.stats,
    skips: result.skips,
    warnings: result.warnings,
    diagnostics: found.diagnostics,
    droppedNets: droppedNets(project),
    notes,
  }, parsed.json);
  return 0;
}

process.exit(await main());
