/**
 * 从手写 source JSON 直接写出 KiCad 原理图，全程不碰 tscircuit。
 *
 * 为什么要有这个命令行：source 模型是新的「工程源」，改一行 JSON 就要重出一张图。
 * 走插件工具层要起一次会话、还要先有一张原图可供对账，而这条路径根本没有原图；
 * 命令行让「改 source → 重出图 → 导网表」能在一次 shell 里跑完，测试也才能把它当黑盒。
 *
 * 这一层只做「参数 → 目录策略 → 讲结论」：写出、8 条验收、端点对账都在
 * runSourcePipeline 里（S290 审计 A1）。以前这里自己拼 emitSchematic 并直接判 ok:true，
 * 于是 CLI 说成功、工具说失败，同一个工程两种结论。
 *
 * 用法：node scripts/emit-from-source.mjs --project <dir> [--out <dir>] [--force] [--json]
 * 退出码：0=写出且过验收；1=写不出 / source 自检不过 / 验收或对账不过 / 输出目录已存在；2=用法错误。
 */
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

import { lintSchematic } from "../lib/engine/schematic/lint.js";
import { readSchematic } from "../lib/engine/schematic/model.js";
import { runSourcePipeline } from "../lib/engine/schematic/source-pipeline.js";
import { formatDiagnostics, readSourceProject } from "../lib/engine/schematic/source.js";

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

/** 失败阶段只影响人读的提示；成功与否只看流水线的 ok（它已含 8 条验收与端点对账）。 */
function stageOf(diagnostics) {
  const codes = diagnostics.map((item) => item.code);
  if (codes.includes("source.missing")) return "locate";
  if (codes.includes("source.emit_failed") || codes.includes("source.readback_failed")) return "emit";
  if (codes.includes("source.gate_failed") || codes.includes("source.parity")) return "gate";
  return "source";
}

const STAGE_PREFIX = {
  locate: "没有 source 工程文件",
  source: "source 自检未通过",
  emit: "写出失败",
  gate: "验收或端点对账未通过",
};

/** 一句人话结论 + 诊断原文；JSON 与文本出口共用同一份内容。 */
function failureOf(stage, diagnostics) {
  const first = diagnostics.find((item) => item.severity === "error") ?? diagnostics[0];
  const prefix = STAGE_PREFIX[stage] ?? "写出未通过";
  return {
    message: first === undefined ? prefix : prefix + "：" + first.message,
    detail: formatDiagnostics(diagnostics).split("\n").filter((line) => line.trim().length > 0),
  };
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
  const outDir = parsed.out === "" ? join(projectDir, DEFAULT_OUT_DIRNAME) : resolve(parsed.out);
  // 只读一次 source，用于「项目名 / 被丢掉的网络」这类展示信息；成功与否不从这里来。
  const found = readSourceProject(projectDir);

  if (existsSync(outDir)) {
    // 只删自己生成的目录，且必须显式 --force：目录里可能有上一次人工改过的图。
    if (!parsed.force) {
      report({ ok: false, stage: "outDir", file: found === null ? "" : found.file, projectDir, outDir, message: "输出目录已存在：" + outDir + "；确认覆盖请加 --force", diagnostics: found === null ? [] : found.diagnostics }, parsed.json);
      return 1;
    }
    // 不能整目录删：--out 常常就指向 source.project.json 所在的 hardware/schematic，
    // 整目录 rmSync 会把模型自己删掉（S285 实测：出完图源文件跟着消失，同目录还带走了
    // 外部工具写的缓存）。这里只清上一次的产物，其余文件原样留着。
    const stale = readdirSync(outDir).filter((name) => name.endsWith(".kicad_sch") || name.endsWith(".kicad_pro") || name === "design-plan.md");
    for (const name of stale) rmSync(join(outDir, name), { force: true });
    rmSync(join(outDir, "symbols"), { recursive: true, force: true });
  }

  let result;
  try {
    result = await runSourcePipeline({ projectDir, outDir, preferSubset: true });
  } catch (error) {
    // 流水线已尽量把失败变成 diagnostics；这里接的是它自己抛的意外（IO / 解析崩）。
    report({ ok: false, stage: "emit", file: "", projectDir, outDir, message: "写出失败：" + (error instanceof Error ? error.message : String(error)), diagnostics: [] }, parsed.json);
    return 1;
  }

  const project = found === null ? null : found.project;
  const nets = project === null ? [] : droppedNets(project);
  const notes = nets.map((net) =>
    "[skip] 网络 " + net.name + "（" + net.pins.join(", ") + "）不画进图：" + (net.reason === "noConnect" ? "标了 noConnect" : "只有 1 个端点"),
  );
  // 验收与对账也讲给人听：失败时它们就是 detail 里那几条 error 的来源。
  if (result.gate !== undefined) {
    const failed = result.gate.checks.filter((check) => !check.passed).map((check) => check.id);
    notes.push("验收 8 条：" + (result.gate.ok ? "通过" : "未通过（" + failed.join("、") + "）"));
  }
  if (result.parity !== undefined) notes.push("端点对账：" + result.parity.summary);
  // 第三道闸：电气完整性（去耦 / 晶振负载 / 上拉 / 未用脚 / 电源驱动 / BOM）。
  // 读的是刚写出来的那张图而不是模型：模型说「接了电容」和图上有电容不是一回事。
  let lint = null;
  if (result.ok && typeof result.schematicPath === "string" && result.schematicPath !== "") {
    try {
      const report = lintSchematic(readSchematic(result.schematicPath).report);
      lint = { ok: report.ok, summary: report.summary };
      notes.push("电路完整性 lint：" + (report.ok
        ? "通过（fail 0 / warn " + String(report.summary.warn) + "）"
        : "未通过（fail " + String(report.summary.fail) + " / warn " + String(report.summary.warn) + "）"));
      for (const finding of report.findings) {
        if (finding.severity === "info") continue;
        notes.push("[lint:" + finding.severity + "] " + finding.rule + "  " + finding.message);
      }
    } catch (error) {
      notes.push("电路完整性 lint 跑不起来：" + (error instanceof Error ? error.message : String(error)));
    }
  }

  const stage = result.ok ? undefined : stageOf(result.diagnostics);
  const payload = {
    ok: result.ok,
    file: result.file ?? (found === null ? "" : found.file),
    projectDir,
    outDir,
    project: project === null ? "" : project.projectName,
    schematicPath: result.schematicPath ?? "",
    projectPath: result.projectPath ?? "",
    designPlanPath: result.designPlanPath ?? "",
    stats: result.stats ?? null,
    skips: result.skips ?? [],
    warnings: result.warnings,
    diagnostics: result.diagnostics,
    droppedNets: nets,
    lint,
    notes,
  };
  if (stage !== undefined) {
    // 失败时补 stage/message/detail；成功时不加这些键，保持 --json 的既有形状。
    payload.stage = stage;
    const failure = failureOf(stage, result.diagnostics);
    payload.message = failure.message;
    payload.detail = failure.detail;
  }
  report(payload, parsed.json);
  return result.ok ? 0 : 1;
}

process.exit(await main());
