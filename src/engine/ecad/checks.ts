/**
 * ECAD 检查与导出（S97）：把 kicad-cli 的 ERC / DRC / STEP 包成结构化结果。
 *
 * 为什么用 kicad-cli 而不是 KiCad 的 Python 或 MCP：它随 KiCad 安装、
 * 无需 GUI、无需 IPC、JSON 报告有稳定 schema；本插件已经在用 runCapture
 * 管子进程，不需要再引入一层 MCP 协议。
 */

import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

import type { SubprocessService } from "../../types.js";
import { runCapture } from "../subprocess-runner.js";
import { ecadEnv, type EcadToolchain } from "./toolchain.js";
import { prepareModels3d } from "./models3d.js";

/** 报告里一条边/一个焊盘的落点；有坐标才能在板图上定位。 */
export interface FindingPoint {
  readonly text: string;
  /** 板面坐标（mm）。报告里没给坐标时为 null。 */
  readonly x: number | null;
  readonly y: number | null;
  /** 从描述里认出来的位号（如「F.Cu 上 DS1 的焊盘 41」→ DS1），认不出为空。 */
  readonly ref: string;
  /** 方括号里的网络名（如「[GND]」），没有为空。 */
  readonly net: string;
}

export interface KicadFinding {
  readonly rule: string;
  readonly severity: string;
  readonly message: string;
  /** 涉及的元件/网络描述，最多几项。 */
  readonly items: readonly string[];
  /** 与 items 同序的落点信息；老报告没有坐标时为空数组。 */
  readonly points?: readonly FindingPoint[];
}

/** 一条未连接：两端各有一个落点，能直接照着补。 */
export interface UnconnectedItem {
  readonly net: string;
  readonly from: FindingPoint;
  readonly to: FindingPoint;
}

export interface ReportSummary {
  readonly errors: number;
  readonly warnings: number;
  readonly findings: readonly KicadFinding[];
  /** 未连接的明细（只 DRC 有）：网络名与两端落点。 */
  readonly unconnected?: readonly UnconnectedItem[];
}

export interface KicadReport {
  readonly ok: boolean;
  readonly error: string;
  readonly file: string;
  readonly reportPath: string;
  readonly summary: ReportSummary;
  readonly raw: string;
  /** 判据层面的提醒（例如：tscircuit 导出的原理图不画导线，未连接类规则不可信）。 */
  readonly notes: readonly string[];
}

interface ErcViolation {
  type?: string;
  severity?: string;
  description?: string;
  items?: { description?: string; pos?: { x?: number; y?: number } }[];
}

interface DrcReport {
  violations?: ErcViolation[];
  unconnected_items?: ErcViolation[];
  schematic_parity?: ErcViolation[];
}

interface ErcReport {
  sheets?: { violations?: ErcViolation[] }[];
}

/** 位号：描述里形如「F.Cu 上 DS1 的焊盘 41」「R12 的焊盘」；`net` 名不算位号。 */
const REF_IN_DESCRIPTION = /(?:^|[\s上])?((?:U|R|C|L|D|Q|J|SW|Y|X|FB|TP|F|K|DS|BT|LED|IC)\d{1,4})(?=[\s的]|$)/u;
const NET_IN_DESCRIPTION = /\[([^\]]+)\]/u;

function pointOf(text: string, item: { pos?: { x?: number; y?: number } }): FindingPoint {
  const refMatch = REF_IN_DESCRIPTION.exec(text);
  const netMatch = NET_IN_DESCRIPTION.exec(text);
  const x = typeof item.pos?.x === "number" ? item.pos.x : null;
  const y = typeof item.pos?.y === "number" ? item.pos.y : null;
  return { text, x, y, ref: refMatch === null ? "" : refMatch[1] ?? "", net: netMatch === null ? "" : netMatch[1] ?? "" };
}

function pushFindings(target: KicadFinding[], violation: ErcViolation, fallbackRule: string): void {
  const severity = (violation.severity ?? "error").toLowerCase();
  const all = (violation.items ?? [])
    .map((item) => ({ item, text: item.description ?? "" }))
    .filter((entry) => entry.text !== "");
  const items = all.map((entry) => entry.text).slice(0, 3);
  const points = all.slice(0, 3).map((entry) => pointOf(entry.text, entry.item));
  target.push({
    rule: violation.type ?? fallbackRule,
    severity,
    message: violation.description ?? "",
    items,
    points,
  });
}

function summarize(findings: readonly KicadFinding[]): ReportSummary {
  let errors = 0;
  let warnings = 0;
  const unconnected: UnconnectedItem[] = [];
  for (const finding of findings) {
    if (finding.severity === "error") errors += 1;
    else warnings += 1;
    if (finding.rule !== "unconnected_items" && finding.rule !== "unconnected") continue;
    const points = finding.points ?? [];
    if (points.length < 2) continue;
    const [from, to] = [points[0]!, points[1]!];
    unconnected.push({
      net: from.net !== "" ? from.net : to.net,
      from,
      to,
    });
  }
  return { errors, warnings, findings, unconnected };
}

function tail(text: string, limit = 1200): string {
  return text.length <= limit ? text : text.slice(text.length - limit);
}

/**
 * 删掉上一轮报告。抽出来是为了可测：kicad-cli 超时或崩溃时不写新报告，
 * 目录里残留的旧 `erc.json`/`drc.json` 会被当成这一轮的结果（S290 的错判来源）。
 */
export function clearStaleReport(reportPath: string): void {
  if (reportPath === "") return;
  rmSync(reportPath, { force: true });
}

/**
 * 报告保鲜判定：超时或报告缺失/空白一律返回 ""（= 未刷新），绝不返回上一轮内容。
 *
 * `timedOut` 与「文件在不在」是两道独立的门：进程被杀时文件可能正好是上一轮留下的，
 * 所以先看超时，再看文件；两者都不通过才允许解析。
 */
export function freshReportText(reportPath: string, timedOut: boolean): string {
  if (timedOut || reportPath === "") return "";
  if (!existsSync(reportPath)) return "";
  try {
    const text = readFileSync(reportPath, "utf8");
    return text.trim() === "" ? "" : text;
  } catch {
    return "";
  }
}

/**
 * 跑 `kicad-cli sch erc`。
 *
 * 报告文件名用固定的 `drc/erc.json` 形式落在 `<kicadDir>/checks/`，方便面板与
 * 下一次构建对比；`--severity-error` 只收 error，warning 用 `all` 再跑一次。
 */
export async function runErc(
  subprocess: SubprocessService,
  toolchain: EcadToolchain,
  schematicFile: string,
  signal?: AbortSignal,
): Promise<KicadReport> {
  return runReport(subprocess, toolchain, "sch", "erc", schematicFile, signal);
}

export async function runDrc(
  subprocess: SubprocessService,
  toolchain: EcadToolchain,
  pcbFile: string,
  signal?: AbortSignal,
): Promise<KicadReport> {
  return runReport(subprocess, toolchain, "pcb", "drc", pcbFile, signal);
}

async function runReport(
  subprocess: SubprocessService,
  toolchain: EcadToolchain,
  kind: "sch" | "pcb",
  command: "erc" | "drc",
  file: string,
  signal?: AbortSignal,
): Promise<KicadReport> {
  const empty = { errors: 0, warnings: 0, findings: [] as KicadFinding[] };
  if (toolchain.kicadCli === "") {
    return { ok: false, error: "没有 kicad-cli：装一个 KiCad 10", file, reportPath: "", summary: empty, raw: "", notes: [] };
  }
  const notes: string[] = [];
  const checksDir = join(dirname(file), "checks");
  if (!existsSync(checksDir)) mkdirSync(checksDir, { recursive: true });
  const reportPath = join(checksDir, command + ".json");
  // 先删旧报告再跑：否则超时/崩溃时读到的就是上一轮的结果。
  clearStaleReport(reportPath);

  const argv = [
    toolchain.kicadCli,
    kind,
    command,
    "--format",
    "json",
    "--severity-all",
    "-o",
    reportPath,
    file,
  ];
  const outcome = await runCapture(subprocess, {
    argv,
    cwd: dirname(file),
    env: ecadEnv(toolchain),
    timeoutMs: 120_000,
    maxBytes: 1024 * 1024,
    ...(signal === undefined ? {} : { signal }),
  });

  let raw = "";
  let findings: KicadFinding[] = [];
  const fresh = freshReportText(reportPath, outcome.timedOut);
  if (fresh === "") {
    // 报告没有刷新：这次检查没有结论，不能说「0 错误」，也不能沿用旧报告。
    return {
      ok: false,
      error: command.toUpperCase() + " 超时，报告未刷新：kicad-cli 没有写出 " + reportPath + "（不沿用上一轮结果）",
      file,
      reportPath,
      summary: empty,
      raw: "",
      notes: [...notes, "已删除上一轮报告；本轮没有新报告，结果不可用"],
    };
  }
  try {
    raw = fresh;
    if (raw !== "") {
      if (command === "erc") {
        const parsed = JSON.parse(raw) as ErcReport;
        for (const sheet of parsed.sheets ?? []) {
          for (const violation of sheet.violations ?? []) pushFindings(findings, violation, "erc");
        }
      } else {
        const parsed = JSON.parse(raw) as DrcReport;
        for (const violation of parsed.violations ?? []) pushFindings(findings, violation, "drc");
        for (const violation of parsed.unconnected_items ?? []) pushFindings(findings, violation, "unconnected");
        for (const violation of parsed.schematic_parity ?? []) pushFindings(findings, violation, "parity");
      }
    }
  } catch (error) {
    return {
      ok: false,
      error: "解析 " + command.toUpperCase() + " 报告失败：" + (error instanceof Error ? error.message : String(error)),
      file,
      reportPath,
      summary: empty,
      raw: "",
      notes: [],
    };
  }

  // tscircuit 导出的原理图只放符号与全局标签、不画导线，KiCad 会把「引脚没接线」
  // 判成错误。这类规则在这种原理图上没有意义，降级成提醒并说明原因（S148）。
  const machineSchematic = command === "erc" ? schematicOrigin(file) : "";
  if (command === "erc" && findings.length > 0 && (!schematicHasWires(file) || machineSchematic !== "")) {
    const relaxed = new Set(["pin_not_connected", "power_pin_not_driven"]);
    let relaxedCount = 0;
    findings = findings.map((finding) => {
      if (!relaxed.has(finding.rule)) return finding;
      relaxedCount += 1;
      return { ...finding, severity: "warning" as const };
    });
    if (relaxedCount > 0) {
      notes.push(
        (machineSchematic === ""
          ? "原理图里没有导线（只有符号与标签）"
          : "原理图由 " + machineSchematic + " 生成（不写 no_connect / 电源标志）") +
          "，" + String(relaxedCount) + " 条「引脚未连接/电源未驱动」已按提醒处理",
      );
    }
  }
  if (outcome.spawnError !== null) {
    return { ok: false, error: outcome.spawnError, file, reportPath, summary: empty, raw, notes };
  }
  const ok = outcome.exitCode === 0;
  return {
    ok,
    error: ok ? "" : tail(outcome.stdout + "\n" + outcome.stderr),
    file,
    reportPath,
    summary: summarize(findings),
    raw,
    notes,
  };
}

/** 生成器名字（手画原理图里通常没有 `generator`，或有 eeschema）。 */
function schematicOrigin(file: string): string {
  try {
    const text = readFileSync(file, "utf8");
    if (!/\(generator\s+circuit-json-to-kicad\)/u.test(text)) return "";
    return "circuit-json-to-kicad";
  } catch {
    return "";
  }
}

/** 原理图里有没有导线（`(wire ...)`）。旧版 tscircuit 导出的是「符号 + 标签」，没有导线。 */
function schematicHasWires(file: string): boolean {
  try {
    return /\(wire\s/u.test(readFileSync(file, "utf8"));
  } catch {
    return true;
  }
}

export interface StepExport {
  readonly ok: boolean;
  readonly error: string;
  readonly stepFile: string;
  readonly bytes: number;
  readonly durationMs: number;
  readonly missingModels: readonly string[];
  /** 3D 模型解析结果：找到几个、缺几个、改写了几处路径。 */
  readonly models3d: { readonly resolved: number; readonly missing: number; readonly changed: number } | null;
}

/**
 * 导 STEP：`kicad-cli pcb export step`。
 *
 * 3D 模型缺失不阻断导出（KiCad 只警告），所以把 `Could not add 3D model for X`
 * 抽成清单，交给面板提示，而不是当失败。
 */
export async function exportStep(
  subprocess: SubprocessService,
  toolchain: EcadToolchain,
  pcbFile: string,
  outFile: string,
  signal?: AbortSignal,
  options: { libsDir?: string } = {},
): Promise<StepExport> {
  const started = Date.now();
  if (toolchain.kicadCli === "") {
    return { ok: false, error: "没有 kicad-cli：装一个 KiCad 10", stepFile: "", bytes: 0, durationMs: 0, missingModels: [], models3d: null };
  }
  // 先按四级顺序找 3D 模型：官方目录 → 工程 libs/3d → 缓存；找到的改写成 ${KIPRJMOD} 相对路径。
  const models3d =
    options.libsDir === undefined
      ? null
      : prepareModels3d(pcbFile, { modelRoot: toolchain.model3dDir, libsDir: options.libsDir });
  const modelSummary = models3d === null ? null : { resolved: models3d.used.filter((item) => item.resolved !== "").length, missing: models3d.missing.length, changed: models3d.changed };
  if (!existsSync(dirname(outFile))) mkdirSync(dirname(outFile), { recursive: true });
  const outcome = await runCapture(subprocess, {
    argv: [toolchain.kicadCli, "pcb", "export", "step", "-o", outFile, pcbFile],
    cwd: dirname(pcbFile),
    env: ecadEnv(toolchain),
    timeoutMs: 300_000,
    maxBytes: 512 * 1024,
    ...(signal === undefined ? {} : { signal }),
  });
  const missing: string[] = [];
  for (const line of (outcome.stdout + "\n" + outcome.stderr).split(/\r?\n/u)) {
    const match = /Could not add 3D model for ([^\s.:]+)/u.exec(line);
    if (match !== null) missing.push(match[1] ?? "");
  }
  const ok = outcome.exitCode === 0 && existsSync(outFile);
  let bytes = 0;
  if (ok) {
    try {
      bytes = statSync(outFile).size;
    } catch {
      bytes = 0;
    }
  }
  return {
    ok,
    error: ok ? "" : tail(outcome.stdout + "\n" + outcome.stderr) || "STEP 导出失败",
    stepFile: ok ? outFile : "",
    bytes,
    durationMs: Date.now() - started,
    missingModels: [...new Set(missing)].slice(0, 20),
    models3d: modelSummary,
  };
}

/**
 * 未命名的网络（S98）。
 *
 * tscircuit 不给自动生成的走线起名时，`.kicad_pcb` 里会写成 `.R1 > .pin1 to .C1 > .pin1`
 * 这种由引脚路径拼出来的名字。它在技术上是一个网络，但人看不出电气含义，也进不了网表
 * 对照；这里把它们挑出来，让作者补 `<net name="VDD" />` 与 `trace net="VDD"`。
 */
export function findUnnamedNets(pcbText: string): string[] {
  const found = new Set<string>();
  const pattern = /\(net\s+\d+\s+"([^"]*)"\)/gu;
  let match = pattern.exec(pcbText);
  while (match !== null) {
    const name = match[1] ?? "";
    if (name.startsWith(".") || name.startsWith("Net-(")) found.add(name);
    match = pattern.exec(pcbText);
  }
  return [...found].slice(0, 20);
}
