/**
 * 手写工程模型（source）：三张表直接进写出器，不经过任何 EDA 工具的中间产物。
 *
 * 为什么要这一层：emit.ts 的 EmitModel 只有 buildEmitModel() 一个生产者，而它的入参
 * 必须从 .kicad_sch 回读出来——图纸只能被「改」，不能从零被「造」。把「人写的表」与
 * 「写图模型」之间的映射单列一层，才能让同一个数据源既出原理图、又出 PCB，不必先有图。
 *
 * 与 04-双引擎方案.md 的对应：页/器件/网络三张表；端点是「位号.引脚号」，与 netlist.ts
 * 的 pinEndpoint 同一种写法。这里不碰文件系统语义（除了读 source 文件），纯映射 + 自检，
 * 方便在单测里对夹具断言。
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { EmitBlock, EmitModel, EmitNet, EmitPaper, EmitPart } from "./emit.js";

/** 模型版本号。字段只增不改：老工程的 source 文件升级后仍能读。 */
export const SOURCE_SCHEMA_VERSION = 1;

/** source 文件的候选名，按优先级排列；第一个命中的就是要用的那份。 */
export const SOURCE_FILE_CANDIDATES = [
  "source.project.json",
  "schematic.source.json",
  "source.json",
] as const;

export interface SourcePart {
  /** 位号，如 U1 / R3；同一工程内唯一，也是块与网络的引用键。 */
  readonly ref: string;
  /** 符号库编号，形如 Device:R / MCU_ST_STM32F1:STM32F103C8Tx。 */
  readonly libId: string;
  /** 值，如 10k / 100nF / STM32F103C8T6；generic 器件必填。 */
  readonly value?: string;
  /** 封装，形如 Package_QFP:LQFP-48_7x7mm_P0.5mm；PCB 侧靠它找库。 */
  readonly footprint?: string;
  /** 所属功能块名；省略时写出器按位号前缀推断。 */
  readonly block?: string;
  /** 厂商型号；IC/连接器给这一个就够，值可以留空。 */
  readonly mpn?: string;
  /** 同一颗料的别名（厂商第二编号、替代料、旧编号）；只进清单，不进图纸。 */
  readonly aliases?: readonly string[];
  /** 采购编号（立创 C 号之类）；BOM 与备料靠它，图上不画。 */
  readonly supplierCode?: string;
  readonly angle?: 0 | 90 | 180 | 270;
}

export interface SourceNet {
  /** 网络名。电源网常是 GND / +3V3 这类短名，信号网随意。 */
  readonly name: string;
  /** 端点，统一「位号.引脚号」。 */
  readonly pins: readonly string[];
  /**
   * 只有一个引脚、且该引脚确实不接：标 noConnect 而不是造一个假网络。
   * 这类网络不写进原理图（写出器只画两端以上的网络），但会留下诊断记录。
   */
  readonly noConnect?: boolean;
  /**
   * 未用脚但保留可接出：单端点也画，标签写成 PA0_SPARE 这种名字。
   *
   * 与 noConnect 的区别就是「留不留接线位」：noConnect 只打一个叉（板子做好了没法补），
   * spare 画一段引线加标签（扩展板焊一根线就能用）。两者都只允许单端点。
   */
  readonly spare?: boolean;
}

export interface SourceBlock {
  readonly name: string;
  /** 一行说明，画在块标题下面；空串就是只画标题。 */
  readonly description?: string;
  /**
   * 这一页的主器件型号（S293）：只影响子页文件名，进 `HT7533-3_POWER_SUPPLY.kicad_sch`。
   * 不写就只写模块名——型号不从 BOM 猜，猜错比不写更误导。
   */
  readonly primary?: string;
  /** 显式列出的器件；省略时由器件的 block 字段归块。 */
  readonly parts?: readonly string[];
  /** 块在纸上的落点与尺寸（mm）。给了就按它排，不给由写出器按格子启发式摆。 */
  readonly origin?: readonly [number, number];
  readonly size?: readonly [number, number];
}

export interface SourceProject {
  /** 缺省按 1 处理。 */
  readonly schema?: number;
  readonly projectName: string;
  readonly title?: string;
  readonly paper?: EmitPaper;
  readonly parts: readonly SourcePart[];
  readonly nets: readonly SourceNet[];
  readonly blocks?: readonly SourceBlock[];
  /** 电源网络 → 电源符号库编号（power:GND 之类）。 */
  readonly powerNets?: Readonly<Record<string, string>>;
  /** 这一页要对外开的层次端口（跨页网络名）。 */
  readonly ports?: readonly string[];
  /** 要挂 PWR_FLAG 的网络名：电源输入脚没有驱动源时，ERC 靠它闭环（不是连接，是声明）。 */
  readonly powerFlags?: readonly string[];
  readonly pagination?: { readonly maxPartsPerPage?: number };
}

export type SourceSeverity = "error" | "warning";

export interface SourceDiagnostic {
  readonly severity: SourceSeverity;
  /** 稳定的机器码，如 source.part.duplicate；测试与面板按它断言，不按中文。 */
  readonly code: string;
  readonly message: string;
  /** 出问题的位号 / 网络名 / 字段路径，便于定位。 */
  readonly where?: string;
}

export interface ParsedSource {
  readonly project: SourceProject | null;
  readonly diagnostics: readonly SourceDiagnostic[];
}

/** 端点的两半：从右侧第一个点分开（BGA 的 A1.2 这种引脚号本身带点）。 */
export function splitEndpoint(endpoint: string): { ref: string; pin: string } | null {
  const index = endpoint.lastIndexOf(".");
  if (index <= 0 || index === endpoint.length - 1) return null;
  return { ref: endpoint.slice(0, index), pin: endpoint.slice(index + 1) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string").map((item) => item.trim());
}

function pair(value: unknown): readonly [number, number] | undefined {
  if (!Array.isArray(value) || value.length !== 2) return undefined;
  const [x, y] = value;
  if (typeof x !== "number" || typeof y !== "number") return undefined;
  return [x, y];
}

/** 位号前缀：block 省略时靠它归块，与 emit.ts 的推断表同一套规则。 */
function refPrefix(ref: string): string {
  const match = /^([A-Za-z_#]+)/u.exec(ref);
  return match === null ? "" : (match[1] ?? "");
}

/**
 * 解析 source 文本。
 *
 * 为什么宽进：手写 JSON 漏字段是常态，报错要指向「哪个字段缺」而不是「JSON 不合法」；
 * 结构不对时返回 project=null + 诊断，让调用方决定是停下还是把问题列给人看。
 */
export function parseSourceProject(text: string, origin = "source"): ParsedSource {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return {
      project: null,
      diagnostics: [
        {
          severity: "error",
          code: "source.json.invalid",
          message: origin + " 不是合法 JSON：" + (error instanceof Error ? error.message : String(error)),
          where: origin,
        },
      ],
    };
  }
  if (!isRecord(raw)) {
    return {
      project: null,
      diagnostics: [
        { severity: "error", code: "source.shape.not_object", message: origin + " 顶层必须是对象", where: origin },
      ],
    };
  }

  const diagnostics: SourceDiagnostic[] = [];
  const schema = typeof raw.schema === "number" ? raw.schema : SOURCE_SCHEMA_VERSION;
  if (schema > SOURCE_SCHEMA_VERSION) {
    diagnostics.push({
      severity: "warning",
      code: "source.schema.newer",
      message: "source 版本 " + schema + " 比本插件支持的 " + SOURCE_SCHEMA_VERSION + " 新，未识别字段会被忽略",
      where: origin,
    });
  }

  const parts: SourcePart[] = [];
  const rawParts = Array.isArray(raw.parts) ? raw.parts : [];
  for (const [index, item] of rawParts.entries()) {
    if (!isRecord(item)) {
      diagnostics.push({
        severity: "error",
        code: "source.part.shape",
        message: "parts[" + index + "] 不是对象",
        where: "parts[" + index + "]",
      });
      continue;
    }
    parts.push({
      ref: asString(item.ref),
      libId: asString(item.libId),
      value: asString(item.value) === "" ? undefined : asString(item.value),
      footprint: asString(item.footprint) === "" ? undefined : asString(item.footprint),
      block: asString(item.block) === "" ? undefined : asString(item.block),
      mpn: asString(item.mpn) === "" ? undefined : asString(item.mpn),
      aliases: asStringArray(item.aliases).length === 0 ? undefined : asStringArray(item.aliases),
      supplierCode: asString(item.supplierCode) === "" ? undefined : asString(item.supplierCode),
      angle: item.angle === 90 || item.angle === 180 || item.angle === 270 ? item.angle : item.angle === 0 ? 0 : undefined,
    });
  }

  const nets: SourceNet[] = [];
  const rawNets = Array.isArray(raw.nets) ? raw.nets : [];
  for (const [index, item] of rawNets.entries()) {
    if (!isRecord(item)) {
      diagnostics.push({
        severity: "error",
        code: "source.net.shape",
        message: "nets[" + index + "] 不是对象",
        where: "nets[" + index + "]",
      });
      continue;
    }
    nets.push({
      name: asString(item.name),
      pins: asStringArray(item.pins),
      noConnect: item.noConnect === true,
      spare: item.spare === true,
    });
  }

  const blocks: SourceBlock[] = [];
  const rawBlocks = Array.isArray(raw.blocks) ? raw.blocks : [];
  for (const [index, item] of rawBlocks.entries()) {
    if (!isRecord(item)) {
      diagnostics.push({
        severity: "error",
        code: "source.block.shape",
        message: "blocks[" + index + "] 不是对象",
        where: "blocks[" + index + "]",
      });
      continue;
    }
    blocks.push({
      name: asString(item.name),
      description: asString(item.description) === "" ? undefined : asString(item.description),
      primary: asString(item.primary) === "" ? undefined : asString(item.primary),
      parts: asStringArray(item.parts).length === 0 ? undefined : asStringArray(item.parts),
      origin: pair(item.origin),
      size: pair(item.size),
    });
  }

  const powerNets: Record<string, string> = {};
  if (isRecord(raw.powerNets)) {
    for (const [name, libId] of Object.entries(raw.powerNets)) {
      const value = asString(libId);
      if (value !== "") powerNets[name] = value;
    }
  }

  const powerFlags = asStringArray(raw.powerFlags);

  const project: SourceProject = {
    schema,
    projectName: asString(raw.projectName),
    title: asString(raw.title) === "" ? undefined : asString(raw.title),
    paper: typeof raw.paper === "string" ? (raw.paper as EmitPaper) : undefined,
    parts,
    nets,
    blocks,
    powerNets: Object.keys(powerNets).length === 0 ? undefined : powerNets,
    ports: asStringArray(raw.ports).length === 0 ? undefined : asStringArray(raw.ports),
    powerFlags: powerFlags.length === 0 ? undefined : powerFlags,
    // 空对象 {} 也是一条声明：按功能块分页（一块一页）；maxPartsPerPage 只管一块内部再怎么切。
    pagination: isRecord(raw.pagination)
      ? (typeof raw.pagination.maxPartsPerPage === "number" ? { maxPartsPerPage: raw.pagination.maxPartsPerPage } : {})
      : undefined,
  };

  const problems = validateSourceProject(project);
  return { project, diagnostics: [...diagnostics, ...problems] };
}

/**
 * 模型自检：五条硬规则，全部是「画到纸上就改不动」的错误。
 *
 * 1. 位号非空且唯一；libId 是 Lib:Name。
 * 2. 每个端点写法合法，且位号确实在 parts 里。
 * 3. 每个引脚在所有网络里恰好出现一次（重复 = 短路或写漏，都不可接受）。
 * 4. 每个网络至少两个端点，除非显式 noConnect。
 * 5. 每个器件至少有 value 或 mpn；块与端口引用的器件/网络必须存在。
 */
export function validateSourceProject(project: SourceProject): SourceDiagnostic[] {
  const diagnostics: SourceDiagnostic[] = [];
  const push = (severity: SourceSeverity, code: string, message: string, where?: string): void => {
    diagnostics.push(where === undefined ? { severity, code, message } : { severity, code, message, where });
  };

  if (project.projectName.trim() === "") push("error", "source.project.name", "projectName 为空");

  const byRef = new Map<string, SourcePart>();
  for (const part of project.parts) {
    if (part.ref === "") {
      push("error", "source.part.ref_empty", "有器件位号为空");
      continue;
    }
    if (byRef.has(part.ref)) push("error", "source.part.duplicate", "位号重复：" + part.ref, part.ref);
    else byRef.set(part.ref, part);
    if (!part.libId.includes(":")) {
      push("error", "source.part.lib_id", part.ref + " 的 libId 不是 Lib:Name 形式：" + part.libId, part.ref);
    }
    const value = part.value ?? "";
    const mpn = part.mpn ?? "";
    if (part.supplierCode !== undefined && part.supplierCode.trim() === "") {
      push("error", "source.part.supplier_code", part.ref + " 的 supplierCode 是空串", part.ref);
    }
    for (const alias of part.aliases ?? []) {
      if (alias.trim() === "") push("error", "source.part.alias", part.ref + " 的 aliases 里有空串", part.ref);
    }
    if (value === "" && mpn === "") {
      push("error", "source.part.no_value", part.ref + " 既没有 value 也没有 mpn", part.ref);
    }
    if (part.block !== undefined && !project.blocks?.some((block) => block.name === part.block)) {
      push("warning", "source.part.block_unknown", part.ref + " 的 block「" + part.block + "」没有在 blocks 里声明", part.ref);
    }
  }

  // 同一颗料填了两个位号时，采购会把数量买成两倍；别名撞车则让「这颗是替代料」失效。两条都只告警，
  // 因为多颗同型号（两颗 100nF）本来就合法，撞车要靠人看清单确认。
  const seenSupplier = new Map<string, string>();
  const seenAlias = new Map<string, string>();
  for (const part of project.parts) {
    if (part.supplierCode !== undefined) {
      const previous = seenSupplier.get(part.supplierCode);
      if (previous !== undefined) {
        push("warning", "source.part.supplier_duplicate", part.ref + " 与 " + previous + " 用了同一个 supplierCode：" + part.supplierCode, part.ref);
      } else {
        seenSupplier.set(part.supplierCode, part.ref);
      }
    }
    for (const alias of part.aliases ?? []) {
      const previous = seenAlias.get(alias);
      if (previous !== undefined) {
        push("warning", "source.part.alias_duplicate", part.ref + " 与 " + previous + " 用了同一个别名：" + alias, part.ref);
      } else {
        seenAlias.set(alias, part.ref);
      }
    }
  }

  const seenPin = new Map<string, string>();
  for (const net of project.nets) {
    if (net.name === "") {
      push("error", "source.net.name", "有网络名为空");
      continue;
    }
    if (net.pins.length === 0) {
      push("error", "source.net.empty", "网络 " + net.name + " 没有任何端点", net.name);
      continue;
    }
    if (net.pins.length < 2 && net.noConnect !== true && net.spare !== true) {
      push("error", "source.net.single", "网络 " + net.name + " 只有 1 个端点；确实不接请写 noConnect: true，要留接线位写 spare: true", net.name);
    }
    if (net.spare === true && net.pins.length > 1) {
      push("warning", "source.net.spare_multi", "网络 " + net.name + " 标了 spare 却有 " + String(net.pins.length) + " 个端点，按普通网络画", net.name);
    }
    for (const endpoint of net.pins) {
      const split = splitEndpoint(endpoint);
      if (split === null) {
        push("error", "source.net.endpoint", "网络 " + net.name + " 的端点写法坏了：" + endpoint, net.name);
        continue;
      }
      if (!byRef.has(split.ref)) {
        push("error", "source.net.unknown_ref", "网络 " + net.name + " 引用了不存在的位号：" + split.ref, net.name);
        continue;
      }
      if (split.pin.trim() === "") {
        push("error", "source.net.pin_empty", "网络 " + net.name + " 的端点没有引脚号：" + endpoint, net.name);
        continue;
      }
      const previous = seenPin.get(endpoint);
      if (previous !== undefined) {
        push("error", "source.pin.multi_net", endpoint + " 同时出现在「" + previous + "」与「" + net.name + "」", net.name);
      } else {
        seenPin.set(endpoint, net.name);
      }
    }
    if (net.noConnect === true && net.pins.length > 1) {
      push("warning", "source.net.nc_multi", "网络 " + net.name + " 标了 noConnect 却有 " + net.pins.length + " 个端点", net.name);
    }
  }

  for (const block of project.blocks ?? []) {
    if (block.name === "") push("error", "source.block.name", "有功能块名字为空");
    for (const ref of block.parts ?? []) {
      if (!byRef.has(ref)) push("error", "source.block.unknown_ref", "块「" + block.name + "」声明了不存在的器件：" + ref, block.name);
    }
    if ((block.origin === undefined) !== (block.size === undefined)) {
      push("warning", "source.block.partial_box", "块「" + block.name + "」只给了 origin/size 中的一个，位置会被忽略", block.name);
    }
  }

  const netNames = new Set(project.nets.map((net) => net.name));
  for (const name of Object.keys(project.powerNets ?? {})) {
    if (!netNames.has(name)) push("error", "source.power_net.unknown", "powerNets 指向不存在的网络：" + name, name);
  }
  for (const port of project.ports ?? []) {
    if (!netNames.has(port)) push("error", "source.port.unknown", "ports 指向不存在的网络：" + port, port);
  }
  for (const name of project.powerFlags ?? []) {
    if (!netNames.has(name)) push("error", "source.power_flag.unknown", "powerFlags 指向不存在的网络：" + name, name);
  }
  // noConnect 的语义是「这一只脚空着」，接了两个以上端点还标 noConnect 就是自相矛盾：
  // 图上要么画线、要么打叉，不能两样都写。
  for (const net of project.nets) {
    if (net.noConnect === true && net.pins.length > 1) {
      push("error", "source.net.no_connect_multi", "网络「" + net.name + "」标了 noConnect 却接了 " + String(net.pins.length) + " 个端点", net.name);
    }
  }

  return diagnostics;
}

export function hasErrors(diagnostics: readonly SourceDiagnostic[]): boolean {
  return diagnostics.some((diagnostic) => diagnostic.severity === "error");
}

/** 给人和给工具两用的一行式清单：错误在前、带机器码，方便 grep 与面板折叠。 */
export function formatDiagnostics(diagnostics: readonly SourceDiagnostic[]): string {
  if (diagnostics.length === 0) return "source 自检通过";
  const order: Record<SourceSeverity, number> = { error: 0, warning: 1 };
  return [...diagnostics]
    .sort((left, right) => order[left.severity] - order[right.severity])
    .map((item) => item.severity.toUpperCase() + " [" + item.code + "] " + item.message)
    .join("\n");
}

/**
 * source → 写图模型。
 *
 * 两个决定：
 * - 器件没写 block 时这里不猜，交给 emit.ts 的位号前缀表；两处都猜就会有两套答案。
 * - 单端点且 noConnect 的网络照样进 EmitModel，但带 noConnect 标记：写出器必须在那个引脚上
 *   落 (no_connect …)。只在诊断里记一笔的话，图上就少一个叉，ERC 仍按「脚没接」报错——
 *   诊断与图纸必须是同一个口径。
 */
export function sourceToEmitModel(project: SourceProject): EmitModel {
  const parts: EmitPart[] = project.parts.map((part) => {
    const value = part.value ?? part.mpn ?? part.libId.slice(part.libId.indexOf(":") + 1);
    const partBase = {
      ref: part.ref,
      libId: part.libId,
      value,
      ...(part.footprint === undefined ? {} : { footprint: part.footprint }),
      ...(part.block === undefined ? {} : { block: part.block }),
      ...(part.angle === undefined ? {} : { angle: part.angle }),
      ...(part.mpn === undefined ? {} : { mpn: part.mpn }),
      ...(part.aliases === undefined ? {} : { aliases: [...part.aliases] }),
      ...(part.supplierCode === undefined ? {} : { supplierCode: part.supplierCode }),
    };
    return partBase as EmitPart;
  });

  const nets: EmitNet[] = project.nets
    .filter((net) => net.pins.length >= 2 || (net.pins.length === 1 && (net.noConnect === true || net.spare === true)))
    .map((net) => {
      if (net.pins.length !== 1) return { name: net.name, pins: [...net.pins] };
      if (net.noConnect === true) return { name: net.name, pins: [...net.pins], noConnect: true };
      if (net.spare === true) return { name: net.name, pins: [...net.pins], spare: true };
      return { name: net.name, pins: [...net.pins] };
    });

  const blocks: EmitBlock[] = (project.blocks ?? []).map((block) => ({
    name: block.name,
    description: block.description ?? "",
    ...(block.primary === undefined ? {} : { primary: block.primary }),
    ...(block.parts === undefined ? {} : { parts: [...block.parts] }),
    ...(block.origin === undefined ? {} : { origin: [...block.origin] as [number, number] }),
    ...(block.size === undefined ? {} : { size: [...block.size] as [number, number] }),
  }));

  return {
    projectName: project.projectName,
    title: project.title ?? project.projectName,
    // 纸张只在人显式写了 project.paper 时才定死；否则交给写出器按「这一页的实际内容」选。
    // 分页时每页器件数差得很远，按整工程器件数给所有子页同一张纸，小页会空成一片。
    ...(project.paper === undefined ? {} : { paper: project.paper }),
    parts,
    nets,
    blocks,
    ...(project.powerNets === undefined ? {} : { powerNets: project.powerNets }),
    ...(project.ports === undefined ? {} : { ports: project.ports }),
    ...(project.powerFlags === undefined ? {} : { powerFlags: project.powerFlags }),
    // 器件有十几件以上、又分了功能块时按块分页：一张图里塞六个模块，标题与说明会被挤没，
    // 跨页网络也没有页标签可挂。小例子（<12 件）仍出一页，方便教学与快照测试。
    ...(project.pagination === undefined
      ? (parts.length >= 12 && blocks.length >= 2 ? { pagination: {} } : {})
      : { pagination: project.pagination }),
  };
}

/** 手写模型的查找目录：先工程根，再手绘层 hardware/schematic（与 .kicad_sch 的查找顺序一致）。 */
const SOURCE_DIR_CANDIDATES = [".", "hardware/schematic", "hardware"] as const;

/** 找工程里的 source 文件；没有就是「这个工程还没有手写模型」。 */
export function findSourceFile(projectDir: string): string | null {
  // hardware/schematic 是本插件别处（draw.ts / netgate.ts / brief.ts）认的手绘层，
  // 手写模型放在同一处，人就不必记两套位置。
  for (const dir of SOURCE_DIR_CANDIDATES) {
    for (const name of SOURCE_FILE_CANDIDATES) {
      const candidate = join(projectDir, dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

export interface ReadSourceResult {
  readonly file: string;
  readonly project: SourceProject | null;
  readonly diagnostics: readonly SourceDiagnostic[];
}

/** 读工程里的 source；没有就返回 null（调用方据此走老路或提示先写模型）。 */
export function readSourceProject(projectDir: string): ReadSourceResult | null {
  const file = findSourceFile(projectDir);
  if (file === null) return null;
  const parsed = parseSourceProject(readFileSync(file, "utf8"), file);
  return { file, project: parsed.project, diagnostics: parsed.diagnostics };
}
