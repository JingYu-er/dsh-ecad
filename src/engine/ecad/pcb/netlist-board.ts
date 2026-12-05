/**
 * 网表建板（S255）：从一份原理图直接生成 PCB，不再经过 tscircuit。
 *
 * 为什么单独一层：P2 的实验脚本能建板，但设计流水线只会调 `runTsciBuild`。
 * 要切默认，得有一条和 tscircuit 并列的编排：kicad-cli 导网表 → 解析成 plan →
 * pcbnew 建板（重排 + 赋网）→ 布线（调用方决定）→ 填铜。
 *
 * 这里只做前三步与填铜，布线仍由 `runKrtAutoroute` 负责——那一步与 tscircuit
 * 路径共用，切默认时行为才一致。
 *
 * 只读原理图，只写调用方指定的 pcb/net/plan 三个文件，不碰工程其它内容。
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { SubprocessService } from "../../../types.js";
import { runCapture } from "../../subprocess-runner.js";
import type { EcadToolchain } from "../toolchain.js";
import { parseKicadNetlist, planBoard } from "./board-plan.js";

const HERE = dirname(fileURLToPath(import.meta.url));
/** 脚本与源码同级放在仓库根；这里按模块位置反推，避免依赖 cwd。 */
const SCRIPT_BUILD = resolve(HERE, "../../../../scripts/pcbnew-build.py");
const SCRIPT_FILL = resolve(HERE, "../../../../scripts/pcbnew-fill.py");

export interface NetlistBoardRequest {
  readonly subprocess: SubprocessService;
  readonly toolchain: EcadToolchain;
  readonly schematicFile: string;
  /** 输出 .kicad_pcb；同目录会留下 .net 与 .plan.json 作为可复核的中间产物。 */
  readonly outPcb: string;
  /** 旧板文件：库缺封装时按位号克隆，跨机器不依赖 fp-lib-table。 */
  readonly embeddedBoards?: readonly string[];
  /** 旧板文件：沿用其摆放（位置/角度/正反面），让切来源不改变布局；缺省按封装外形重排。 */
  readonly placementFrom?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface NetlistBoardReport {
  readonly ok: boolean;
  readonly error: string;
  readonly pcbFile: string;
  readonly netlistFile: string;
  readonly planFile: string;
  readonly placed: number;
  readonly skipped: readonly string[];
  readonly nets: number;
  readonly padsAssigned: number;
  readonly board: { widthMm: number; heightMm: number };
  readonly seconds: number;
  readonly notes: readonly string[];
}

function lastLine(text: string): string {
  return text.split(/\r?\n/u).filter((line) => line.trim() !== "").slice(-1)[0] ?? "";
}

/** kicad-cli 导网表。参数顺序与手工命令一致：`sch export netlist -o OUT SCH`。 */
export async function exportSchematicNetlist(request: {
  subprocess: SubprocessService;
  toolchain: EcadToolchain;
  schematicFile: string;
  outNet: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{ ok: boolean; error: string }> {
  const result = await runCapture(request.subprocess, {
    argv: [request.toolchain.kicadCli, "sch", "export", "netlist", "-o", request.outNet, request.schematicFile],
    cwd: dirname(request.schematicFile),
    env: request.toolchain.env,
    timeoutMs: request.timeoutMs ?? 180_000,
    maxBytes: 1024 * 1024,
    signal: request.signal,
  });
  if (result.spawnError !== null) return { ok: false, error: "kicad-cli 起不来：" + result.spawnError };
  if (result.exitCode !== 0) {
    return { ok: false, error: "导网表失败（退出码 " + String(result.exitCode) + "）：" + lastLine(result.stderr) };
  }
  if (!existsSync(request.outNet)) return { ok: false, error: "kicad-cli 报告成功，但没有生成网表文件" };
  return { ok: true, error: "" };
}

/**
 * 从原理图建板。中间产物（.net / .plan.json）刻意与输出放在一起：
 * 板子出问题时，先看 plan 的落位与跳过清单，比直接读 s-expr 快得多。
 */
export async function buildBoardFromSchematic(request: NetlistBoardRequest): Promise<NetlistBoardReport> {
  const started = Date.now();
  const notes: string[] = [];
  const netlistFile = request.outPcb + ".net";
  const planFile = request.outPcb + ".plan.json";
  const empty: NetlistBoardReport = {
    ok: false,
    error: "",
    pcbFile: "",
    netlistFile,
    planFile,
    placed: 0,
    skipped: [],
    nets: 0,
    padsAssigned: 0,
    board: { widthMm: 0, heightMm: 0 },
    seconds: 0,
    notes,
  };
  if (!existsSync(request.schematicFile)) {
    return { ...empty, error: "找不到原理图：" + request.schematicFile };
  }

  const exported = await exportSchematicNetlist({
    subprocess: request.subprocess,
    toolchain: request.toolchain,
    schematicFile: request.schematicFile,
    outNet: netlistFile,
    ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
    ...(request.signal === undefined ? {} : { signal: request.signal }),
  });
  if (!exported.ok) return { ...empty, error: exported.error };

  const netlist = parseKicadNetlist(readFileSync(netlistFile, "utf8"));
  if (netlist.parts.length === 0) {
    return { ...empty, error: "网表里没有器件，原理图可能是空的或未标注位号" };
  }
  const plan = planBoard(netlist, { project: netlist.parts[0]?.sheet ?? "" });
  writeFileSync(planFile, JSON.stringify(plan, null, 2), "utf8");

  const argv = [
    request.toolchain.python,
    SCRIPT_BUILD,
    planFile,
    request.outPcb,
    "--footprints",
    request.toolchain.footprintDir,
    ...(request.placementFrom === undefined || request.placementFrom === ""
      ? ["--repack"]
      : ["--placement-from", request.placementFrom]),
  ];
  // 旧板按位号兜底：官方库没有的自定义封装只能从已存在的板子里克隆。
  for (const board of request.embeddedBoards ?? []) {
    if (existsSync(board)) argv.push("--embedded", board);
  }
  const built = await runCapture(request.subprocess, {
    argv,
    cwd: dirname(SCRIPT_BUILD),
    env: request.toolchain.env,
    timeoutMs: request.timeoutMs ?? 600_000,
    maxBytes: 4 * 1024 * 1024,
    ...(request.signal === undefined ? {} : { signal: request.signal }),
  });
  const reportLine = built.stdout.split(/\r?\n/u).find((line) => line.startsWith("PCB_REPORT ")) ?? "";
  let parsed: Record<string, unknown> = {};
  if (reportLine !== "") {
    try {
      parsed = JSON.parse(reportLine.slice("PCB_REPORT ".length)) as Record<string, unknown>;
    } catch {
      notes.push("pcbnew 报告无法解析，按退出码判断");
    }
  }
  const ok = built.exitCode === 0 && built.spawnError === null && existsSync(request.outPcb);
  if (!ok) {
    const reason = built.spawnError !== null
      ? "pcbnew 起不来：" + built.spawnError
      : "建板失败（退出码 " + String(built.exitCode) + "）：" + (lastLine(built.stderr) || "没有输出");
    return { ...empty, error: reason };
  }
  const placed = typeof parsed["placed"] === "number" ? parsed["placed"] : 0;
  const skipList = Array.isArray(parsed["skipped"])
    ? (parsed["skipped"] as { ref?: string; reason?: string }[]).map((item) => String(item.ref ?? "") + "：" + String(item.reason ?? ""))
    : [];
  for (const skip of skipList) notes.push("跳过 " + skip);
  const board = (parsed["board"] ?? {}) as { widthMm?: number; heightMm?: number };
  return {
    ok: true,
    error: "",
    pcbFile: request.outPcb,
    netlistFile,
    planFile,
    placed,
    skipped: skipList,
    nets: typeof parsed["nets"] === "number" ? parsed["nets"] : 0,
    padsAssigned: typeof parsed["padsAssigned"] === "number" ? parsed["padsAssigned"] : 0,
    board: { widthMm: Number(board.widthMm ?? 0), heightMm: Number(board.heightMm ?? 0) },
    seconds: Math.round((Date.now() - started) / 100) / 10,
    notes,
  };
}

/**
 * 重铺铜：KRT 的平面步骤只画 zone 边界，不填铜。不补这一步，布线器报 0 open，
 * kicad-cli 仍会把 GND 焊盘算成未连接（S254 实测 7 条）。
 */
export async function fillZones(request: {
  subprocess: SubprocessService;
  python: string;
  pcbFile: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{ ok: boolean; error: string }> {
  if (!existsSync(SCRIPT_FILL)) return { ok: false, error: "缺少 scripts/pcbnew-fill.py" };
  const result = await runCapture(request.subprocess, {
    argv: [request.python, SCRIPT_FILL, request.pcbFile],
    cwd: dirname(SCRIPT_FILL),
    timeoutMs: request.timeoutMs ?? 120_000,
    maxBytes: 512 * 1024,
    ...(request.signal === undefined ? {} : { signal: request.signal }),
  });
  if (result.spawnError !== null) return { ok: false, error: "填铜脚本起不来：" + result.spawnError };
  if (result.exitCode !== 0) return { ok: false, error: "填铜失败：" + lastLine(result.stderr) };
  return { ok: true, error: "" };
}
