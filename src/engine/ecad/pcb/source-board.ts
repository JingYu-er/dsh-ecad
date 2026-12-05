/**
 * source 模型 → 板子落位输入（S282）。
 *
 * 为什么要有这一层：pcb_place 过去只认两种事实源——tscircuit 的 circuit.json，或 kicad-cli
 * 从 .kicad_sch 导出的网表。两条路都要求「先有 tscircuit 产物 / 先有原理图」，而本阶段要脱掉的
 * 正是这层依赖。source 模型本身已经写清了器件与网络，再绕回原理图导网表等于把 PCB 侧重新绑死；
 * 所以这里只做一次纯映射：三张表 → PcbNetlist（planBoard 的入参），并把「哪些件落不了板、
 * 为什么」变成诊断，而不是异常或静默丢件——少一颗件却报成功是最难查的一类问题。
 */

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

import type { EmitModel } from "../../schematic/emit.js";
import { splitEndpoint } from "../../schematic/source.js";
import type { SourceProject } from "../../schematic/source.js";
import { locateEcadToolchain } from "../toolchain.js";
import { planBoard, type BoardPlan, type BoardNet, type NetlistPart, type PcbNetlist, type PlanBoardOptions } from "./board-plan.js";

export type BoardSourceSeverity = "error" | "warning";

/** 与 source.ts 的诊断同形（severity/code/message/where），面板与测试都按 code 断言。 */
export interface BoardSourceDiagnostic {
  readonly severity: BoardSourceSeverity;
  /** 稳定的机器码，如 pcb.source.part.no_footprint。 */
  readonly code: string;
  readonly message: string;
  /** 出问题的位号 / 网络名，便于定位。 */
  readonly where?: string;
}

/** 落位输入 + 诊断：netlist 可以原样交给 planBoard，不需要再转一手。 */
export interface BoardSource {
  readonly source: "source" | "model";
  readonly project: string;
  readonly netlist: PcbNetlist;
  readonly diagnostics: readonly BoardSourceDiagnostic[];
  /** 有合法 Lib:Name 封装、planBoard 会真正排布的件数。 */
  readonly placeable: number;
  /** 没写封装或封装写坏的件数；planBoard 会把它们放进 skipped。 */
  readonly unplaceable: number;
}

export interface BoardSourceOptions {
  /** 封装库根（KiCad 的 share/kicad/footprints）；省略时按本机 KiCad 安装探测。 */
  readonly footprintRoot?: string;
  /**
   * 换掉「封装在不在库里」的判断，供上层用自己的库索引（工程库 / fp-lib-table）。
   * 返回 null 表示这一颗判断不了——调用方不要用 false 敷衍，否则会把缺库报成缺件。
   */
  readonly footprintExists?: (library: string, name: string) => boolean | null;
  /** 完全不查封装库（离网或只要映射结果时用）；此时不会产出 not_found 诊断。 */
  readonly checkFootprints?: boolean;
}

interface RawPart {
  readonly ref: string;
  readonly value: string;
  readonly footprint: string;
}

interface RawNet {
  readonly name: string;
  readonly pins: readonly string[];
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** 原理图写出器在没有 value / mpn 时拿 libId 的 Name 段当值；板子沿用同一段，免得两边显示不同的文本。 */
function libIdTail(libId: string): string {
  const colon = libId.indexOf(":");
  return colon >= 0 ? libId.slice(colon + 1) : libId;
}

/**
 * 运行时守卫而不是信任类型：source 文件是人手写的，字段写错是常态；
 * 这里宁可当坏数据丢掉字段，也不让一个 undefined 把整条落位链炸掉。
 */
function readParts(raw: unknown): RawPart[] {
  if (!Array.isArray(raw)) return [];
  const out: RawPart[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    // value 与 mpn 二选一；都没有时沿用写出器那套 libId 兜底，否则同一颗件在原理图上有值、在板上空白。
    out.push({
      ref: text(record.ref),
      value: text(record.value) || text(record.mpn) || libIdTail(text(record.libId)),
      footprint: text(record.footprint),
    });
  }
  return out;
}

function readNets(raw: unknown): RawNet[] {
  if (!Array.isArray(raw)) return [];
  const out: RawNet[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    const pins = Array.isArray(record.pins)
      ? record.pins.filter((pin): pin is string => typeof pin === "string").map((pin) => pin.trim())
      : [];
    out.push({ name: text(record.name), pins });
  }
  return out;
}

/** 「Lib:Name」拆两半；没有冒号或冒号在首尾都算写坏，planBoard 同样会跳过。 */
function splitFootprint(footprint: string): { library: string; name: string } | null {
  const colon = footprint.indexOf(":");
  if (colon <= 0 || colon === footprint.length - 1) return null;
  return { library: footprint.slice(0, colon), name: footprint.slice(colon + 1) };
}

/** 焊盘号可能是 1 / A1 / 12 混排，按数值优先排，保证同输入同输出。 */
function comparePin(left: string, right: string): number {
  const a = Number.parseInt(left, 10);
  const b = Number.parseInt(right, 10);
  if (Number.isFinite(a) && Number.isFinite(b) && a !== b) return a - b;
  return left < right ? -1 : left > right ? 1 : 0;
}

/** 探测失败不是错误：退化成「这次判断不了」的诊断，落位照旧继续。 */
function discoverFootprintRoot(): string {
  try {
    return locateEcadToolchain().toolchain?.footprintDir ?? "";
  } catch {
    return "";
  }
}

type FootprintProbe = (library: string, name: string) => boolean | null;

interface ProbeSetup {
  /** null = 这次不查库（调用方明确关掉，或本机没装 KiCad）。 */
  readonly probe: FootprintProbe | null;
  readonly root: string;
  /** 没有库可查时是否要告诉人：明确关掉的不说，探测不到的要提醒「本次未校验封装」。 */
  readonly notify: boolean;
}

function makeProbe(options: BoardSourceOptions): ProbeSetup {
  if (options.checkFootprints === false) return { probe: null, root: "", notify: false };
  if (options.footprintExists !== undefined) {
    return { probe: options.footprintExists, root: text(options.footprintRoot), notify: false };
  }
  const root = text(options.footprintRoot !== undefined ? options.footprintRoot : discoverFootprintRoot()).replace(/\\/gu, "/").replace(/\/+$/u, "");
  if (root === "" || !existsSync(root)) return { probe: null, root, notify: true };
  // 每个库目录只读一次：一颗板子上百个封装，逐颗 stat 会把落位变慢到没法用。
  const libraries = new Map<string, Set<string> | null>();
  const probe: FootprintProbe = (library, name) => {
    let files = libraries.get(library);
    if (files === undefined) {
      const dir = join(root, library + ".pretty");
      try {
        files = existsSync(dir)
          ? new Set(
              readdirSync(dir)
                .filter((entry) => entry.endsWith(".kicad_mod"))
                .map((entry) => entry.slice(0, -".kicad_mod".length)),
            )
          : null;
      } catch {
        files = null;
      }
      libraries.set(library, files);
    }
    // 库目录不存在 ≠ 判断不了：就是这个库没装，报 not_found 才能让人去补库。
    if (files === null) return false;
    return files.has(name);
  };
  return { probe, root, notify: false };
}

interface AssembleInput {
  readonly source: BoardSource["source"];
  readonly project: string;
  readonly parts: readonly RawPart[];
  readonly nets: readonly RawNet[];
  readonly options: BoardSourceOptions;
}

/**
 * 两个入口共用的装配：器件表 + 网络表 → PcbNetlist + 诊断。
 * 不抛异常是硬要求——调用方拿到的永远是一份可用的（可能是空的）netlist 加一串问题。
 */
function assemble(input: AssembleInput): BoardSource {
  const diagnostics: BoardSourceDiagnostic[] = [];
  const push = (severity: BoardSourceSeverity, code: string, message: string, where?: string): void => {
    diagnostics.push(where === undefined ? { severity, code, message } : { severity, code, message, where });
  };

  const byRef = new Map<string, NetlistPart>();
  for (const part of input.parts) {
    if (part.ref === "") {
      push("error", "pcb.source.part.ref_empty", "有器件位号为空：没有位号就无法对应封装与网络");
      continue;
    }
    if (byRef.has(part.ref)) {
      push("error", "pcb.source.part.duplicate", "位号重复：" + part.ref + "，只保留第一颗", part.ref);
      continue;
    }
    byRef.set(part.ref, { ref: part.ref, value: part.value, footprint: part.footprint, pins: [] });
  }
  if (byRef.size === 0) push("error", "pcb.source.part.none", "模型里没有器件：无法生成落位输入");

  const nets: BoardNet[] = [];
  const netByName = new Map<string, BoardNet>();
  for (const net of input.nets) {
    if (net.name === "") {
      push("warning", "pcb.source.net.name", "有网络名为空，已跳过");
      continue;
    }
    const existing = netByName.get(net.name);
    if (existing !== undefined) {
      // 同名网络在 KiCad 里就是同一条网，分开写会让同一个焊盘被赋两次网；合并比覆盖安全。
      push("warning", "pcb.source.net.duplicate", "网络重名：" + net.name + "，端点已并入同一条网络", net.name);
    }
    const target: BoardNet = existing ?? { name: net.name, code: String(nets.length + 1), pins: [] };
    let accepted = 0;
    for (const endpoint of net.pins) {
      const split = splitEndpoint(endpoint);
      if (split === null) {
        push("error", "pcb.source.pin.endpoint", "网络 " + net.name + " 的端点写法坏了：" + endpoint + "（应写成 位号.引脚号）", net.name);
        continue;
      }
      const part = byRef.get(split.ref);
      if (part === undefined) {
        push("error", "pcb.source.pin.unknown_ref", "网络 " + net.name + " 引用了不存在的位号：" + split.ref, net.name);
        continue;
      }
      // 同一个焊盘只能属于一条网：重复出现时保留先来的，避免后一条把网名悄悄改掉。
      if (target.pins.some((pin) => pin.ref === split.ref && pin.number === split.pin)) continue;
      target.pins.push({ ref: split.ref, number: split.pin });
      part.pins.push({ ref: part.ref, number: split.pin, net: net.name });
      accepted += 1;
    }
    if (existing === undefined) {
      if (accepted === 0) push("warning", "pcb.source.net.no_pins", "网络 " + net.name + " 没有可用端点，已跳过", net.name);
      else {
        netByName.set(net.name, target);
        nets.push(target);
      }
    }
  }

  const parts = [...byRef.values()];
  for (const part of parts) part.pins.sort((left, right) => comparePin(left.number, right.number));

  const setup = makeProbe(input.options);
  let placeable = 0;
  let unplaceable = 0;
  let unknown = 0;
  let checked = 0;
  for (const part of parts) {
    if (part.footprint === "") {
      unplaceable += 1;
      push("warning", "pcb.source.part.no_footprint", part.ref + " 没写 footprint：落板时会被跳过，在 source 里补一个 Lib:Name", part.ref);
      continue;
    }
    const split = splitFootprint(part.footprint);
    if (split === null) {
      unplaceable += 1;
      push("warning", "pcb.source.footprint.malformed", part.ref + " 的 footprint「" + part.footprint + "」不是 Lib:Name 形式：落板时会被跳过", part.ref);
      continue;
    }
    placeable += 1;
    if (setup.probe === null) continue;
    const exists = setup.probe(split.library, split.name);
    if (exists === null) {
      unknown += 1;
      continue;
    }
    checked += 1;
    if (!exists) {
      push(
        "warning",
        "pcb.source.footprint.not_found",
        part.ref + " 的封装 " + part.footprint + " 在封装库里找不到（" + setup.root + "）：pcbnew 打开板子会报 lib_footprint_issues",
        part.ref,
      );
    }
  }
  if (setup.notify && placeable > 0) {
    push(
      "warning",
      "pcb.source.footprint_check_skipped",
      "没找到 KiCad 封装库目录：本次没有校验 " + String(placeable) + " 颗件的封装是否存在，缺库问题会推后到打开板子时才暴露",
    );
  }
  if (unknown > 0 && checked === 0) {
    push("warning", "pcb.source.footprint_check_skipped", "封装库检查没有给出结论：" + String(unknown) + " 颗件的封装是否存在未校验");
  }

  return {
    source: input.source,
    project: input.project,
    netlist: { parts, nets },
    diagnostics,
    placeable,
    unplaceable,
  };
}

/** 手写工程模型 → 落位输入。封装按 Lib:Name 原样传出，不在这里猜库。 */
export function buildBoardSourceFromProject(project: SourceProject, options: BoardSourceOptions = {}): BoardSource {
  const raw = project as unknown as { projectName?: unknown; parts?: unknown; nets?: unknown } | null;
  return assemble({
    source: "source",
    project: text(raw?.projectName),
    parts: readParts(raw?.parts),
    nets: readNets(raw?.nets),
    options,
  });
}

/**
 * 写图模型 → 落位输入。
 * 为什么要这条入口：分页、端口改名等上游加工都在 EmitModel 上做；PCB 侧要吃的是同一份加工结果，
 * 否则同一次构建里原理图和板子会按两份不同的器件表落位。
 */
export function buildBoardSourceFromModel(model: EmitModel, options: BoardSourceOptions = {}): BoardSource {
  const raw = model as unknown as { projectName?: unknown; parts?: unknown; nets?: unknown } | null;
  return assemble({
    source: "model",
    project: text(raw?.projectName),
    parts: readParts(raw?.parts),
    nets: readNets(raw?.nets),
    options,
  });
}

/** 一步拿到板计划：pcb_place 只要这一行，不必自己记得把 netlist 与 project 传对。 */
export function planBoardFromSource(source: BoardSource, options: PlanBoardOptions = {}): BoardPlan {
  const project = options.project ?? (source.project === "" ? undefined : source.project);
  return planBoard(source.netlist, { ...options, project });
}
