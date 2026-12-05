/**
 * 快照 → EmitModel：把「读出来的图」变成「能重画的模型」。
 *
 * 为什么单独一层：写图是产品能力，演练脚本与将来的一次性重画共用同一份归块与
 * Value 兜底规则。两份实现迟早会漂——脚本里改了兜底、工具里忘了，同一张图会得出
 * 两个结果，而「哪张才对」只能靠再跑一遍才知道。
 *
 * 这里不碰文件、不调 builder：纯映射，方便在单测里对夹具断言。
 */

import { basename } from "node:path";

import type { EmitModel, EmitPaper } from "./emit.js";
import type { SchematicSnapshot, SnapshotPart } from "./netlist.js";

export interface RedrawOptions {
  /** 工程名；省略时取源图文件名（不含扩展名）。builder 用它当工程与标题。 */
  readonly projectName?: string;
  readonly title?: string;
  /** 省略时按器件数选：<=12 A4、<=40 A3，其余 A2。 */
  readonly paper?: EmitPaper;
}

/** 器件越多图越大；A4 放 12 只、A3 放 40 只是实测能排开的密度，再挤就必须换纸。 */
export function paperFor(partCount: number): EmitPaper {
  if (partCount <= 12) return "A4";
  if (partCount <= 40) return "A3";
  return "A2";
}

/**
 * 空 Value 的兜底：tscircuit 导出的图里不少器件没写值，而「空 Value」在验收判据里
 * 是硬错。用符号名（libId 冒号后半段）兜底——至少能让人看出这是什么件，
 * 比留空更接近「值」的本意。
 */
export function valueOrSymbolName(part: SnapshotPart): string {
  const value = part.value.trim();
  if (value !== "") return value;
  const at = part.libId.indexOf(":");
  return at < 0 ? part.libId : part.libId.slice(at + 1);
}

/** 快照 → 写图模型。功能块与说明由 emit 的位号前缀表推断，这里不重复维护一张表。 */
export function buildEmitModel(snapshot: SchematicSnapshot, options: RedrawOptions = {}): EmitModel {
  const fallbackName = basename(snapshot.rootFile).replace(/\.kicad_sch$/u, "");
  const projectName = options.projectName ?? fallbackName;
  return {
    projectName,
    title: options.title ?? projectName,
    paper: options.paper ?? paperFor(snapshot.parts.length),
    parts: snapshot.parts.map((part) => ({
      ref: part.ref,
      libId: part.libId,
      value: valueOrSymbolName(part),
      footprint: part.footprint,
    })),
    nets: snapshot.nets.map((net) => ({ name: net.name, pins: [...net.pins] })),
    blocks: [],
  };
}
