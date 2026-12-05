/**
 * 唯一写入口：把「器件 / 网络 / 功能块」三张表交给 vendored 华秋 builder，一次画出整页原理图。
 *
 * 为什么要有这一层：
 * - 旧路径是 tscircuit 生成 → postprocess 打补丁，补丁每次都要跟上游产物对赌；这里改成
 *   从模型直接写，写出来的结果只取决于模型与模板，重跑可复现。
 * - builder 的 uuid 来自 randomUUID()，同一份模型两次渲染字节不同；DoD 要求重跑字节一致，
 *   所以写出前把所有 uuid 换成按「项目名 + 出现顺序」派生的稳定值（见 stableUuids）。
 * - 分页是阶段 4 的事（pages.ts）；这里只保证同一页内每个功能块各自成框、引脚标签按网络署名。
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { resolveSymbolLibrary } from "./symbol-library.js";
import {
  VENDORED_TEMPLATES,
  loadUpstreamBuilder,
  type UpstreamPoint,
  type UpstreamRegion,
  type UpstreamSchematic,
} from "./upstream.js";

/** 版图常数全部取 1.27 的整数倍：builder 的栅格检查会拒绝半格坐标。 */
const GRID_MM = 1.27;
const CELL_W = 38.1;
const CELL_H = 25.4;
const MARGIN = 7.62;
const HEADER = 7.62;
const BLOCK_GAP = 12.7;
const COLUMN_GAP = 19.05;
const MAX_COLS = 4;
const LABEL_LEN = 5.08;
const MIN_PITCH = 2.54;
const MIN_LEAD = MIN_PITCH;
/**
 * 引出线只准占用自己那一格的一半，并给邻格留一格栅格。
 * 为什么：builder 的成组挂标签会把同一侧所有引线对齐到「该侧最宽网名」决定的同一条基线
 * （length 与网名字宽取大），而器件是按 CELL_W 的列距摆的，于是两只相邻器件的基线可能落到
 * 同一个 x 上——两条不同网络的水平引线共线相接，KiCad 和我们的读图端都会把它们当成同一个网络
 * （实测 VCC 就是这样被并进 GND 的）。把基线夹在自己格内，这种共线在几何上就不可能成立。
 */
const LEAD_HALF_CELL = CELL_W / 2 - MIN_PITCH;

/** 图纸尺寸（mm），横向摆放。 */
const PAPER_SIZE: Readonly<Record<string, UpstreamPoint>> = {
  A4: [297, 210],
  A3: [420, 297],
  A2: [594, 420],
  A1: [841, 594],
  A0: [1189, 841],
};

export type EmitPaper = "A4" | "A3" | "A2" | "A1" | "A0";

export interface EmitPart {
  readonly ref: string;
  /** 符号库编号，形如 Device:R / MCU_ST_STM32F1:STM32F103C8Tx。 */
  readonly libId: string;
  readonly value?: string;
  readonly footprint?: string;
  /** 所属功能块名；省略时按位号前缀归块。 */
  readonly block?: string;
  readonly angle?: 0 | 90 | 180 | 270;
}

export interface EmitNet {
  readonly name: string;
  /** 端点统一写成「位号.引脚号」，与 netlist.ts 的 pinEndpoint 同一种写法。 */
  readonly pins: readonly string[];
}

export interface EmitBlock {
  readonly name: string;
  /** 一行说明，会画在块标题下面；空串就只画标题。 */
  readonly description: string;
  readonly parts?: readonly string[];
}

export interface EmitModel {
  readonly projectName: string;
  readonly title?: string;
  readonly paper?: EmitPaper;
  readonly parts: readonly EmitPart[];
  readonly nets: readonly EmitNet[];
  readonly blocks: readonly EmitBlock[];
  /** 电源网络 → 电源符号库编号（power:GND 之类）；只对这些网络把标签换成电源符号。 */
  readonly powerNets?: Readonly<Record<string, string>>;
}

export interface EmitOptions {
  /** 产物目录：.kicad_sch / .kicad_pro / design-plan.md 都写这里。 */
  readonly outDir: string;
  /** 华秋模板目录（frame-style.json 所在处）；省略时用仓库内锁定副本。 */
  readonly templateDir?: string;
  /** 从源图抽内嵌符号时的落盘目录。 */
  readonly symbolCacheDir: string;
  /** 符号库都找不到时的兜底源图：从它的 lib_symbols 里抽切片。 */
  readonly sourceSchematic?: string;
  /** 层次原理图的各子页：自定义符号的定义分散在这些文件的符号缓存里。 */
  readonly sourceSchematics?: readonly string[];
  /** 设计计划落盘路径；缺省 <outDir>/design-plan.md。 */
  readonly designPlanPath?: string;
  readonly preferSubset?: boolean;
  readonly paper?: EmitPaper;
  /** 电源符号库文件（power.kicad_sym）；不给就保留普通标签。 */
  readonly powerLibraryPath?: string;
}

export interface EmitSkip {
  readonly ref: string;
  readonly libId: string;
  readonly reason: string;
}

export interface EmitStats {
  readonly parts: number;
  readonly placed: number;
  readonly skipped: number;
  readonly blocks: number;
  readonly nets: number;
  readonly labels: number;
  readonly powerSymbols: number;
}

export interface EmitResult {
  readonly schematicPath: string;
  readonly projectPath: string;
  readonly designPlanPath: string;
  readonly schematic: string;
  readonly project: string;
  readonly stats: EmitStats;
  readonly skips: readonly EmitSkip[];
  readonly warnings: readonly string[];
}

/** 拆「位号.引脚号」；引脚号本身可能带点（BGA 的 A1.2），所以从右侧第一个点分开。 */
export function splitEndpoint(endpoint: string): { ref: string; pin: string } | null {
  const index = endpoint.lastIndexOf(".");
  if (index <= 0 || index === endpoint.length - 1) return null;
  return { ref: endpoint.slice(0, index), pin: endpoint.slice(index + 1) };
}

/** 位号自然序：R2 排在 R10 前面，块内摆位才是人读的顺序。 */
export function compareRef(left: string, right: string): number {
  const pattern = /^([A-Za-z_#]+)(\d*)(.*)$/u;
  const a = pattern.exec(left);
  const b = pattern.exec(right);
  if (a === null || b === null) return left < right ? -1 : left > right ? 1 : 0;
  const prefixA = a[1] ?? "";
  const prefixB = b[1] ?? "";
  if (prefixA !== prefixB) return prefixA < prefixB ? -1 : 1;
  const numberA = a[2] === "" ? Number.NaN : Number(a[2]);
  const numberB = b[2] === "" ? Number.NaN : Number(b[2]);
  if (Number.isNaN(numberA) !== Number.isNaN(numberB)) return Number.isNaN(numberA) ? 1 : -1;
  if (numberA !== numberB) return numberA < numberB ? -1 : 1;
  const restA = a[3] ?? "";
  const restB = b[3] ?? "";
  return restA < restB ? -1 : restA > restB ? 1 : 0;
}

/** 位号前缀 → 默认功能块。没声明的块会自动消失，所以这里宁多勿少。 */
const BLOCK_BY_PREFIX: Readonly<Record<string, string>> = {
  U: "主控与外设",
  C: "无源与去耦",
  R: "无源与去耦",
  L: "无源与去耦",
  FB: "无源与去耦",
  Y: "时钟",
  X: "时钟",
  J: "接口与连接",
  CN: "接口与连接",
  USB: "接口与连接",
  SW: "按键",
  K: "按键",
  D: "指示与保护",
  LED: "指示与保护",
  Q: "开关",
  T: "开关",
};

const BLOCK_DESCRIPTION: Readonly<Record<string, string>> = {
  主控与外设: "主控及其就近去耦，电源与复位引脚按网络名集中标注",
  无源与去耦: "阻容感本体，按网络标签直连，不为凑版面画长导线",
  时钟: "晶振与负载电容，走最短标签",
  接口与连接: "对外连接器与保护器件",
  按键: "人机按键与上拉",
  指示与保护: "指示灯与保护二极管",
  开关: "开关管与基极限流",
  未分块: "没有归入功能块的器件，集中放在最后一框",
};

/** 按位号前缀猜块名；猜不到就进「未分块」。 */
function inferBlock(ref: string): string {
  const match = /^([A-Za-z_#]+)/u.exec(ref);
  const prefix = match === null ? "" : (match[1] ?? "");
  const direct = BLOCK_BY_PREFIX[prefix];
  if (direct !== undefined) return direct;
  const twoChar = prefix.slice(0, 2);
  const fallback = BLOCK_BY_PREFIX[twoChar];
  return fallback ?? "未分块";
}

interface BlockPlan {
  readonly name: string;
  readonly description: string;
  parts: EmitPart[];
  cols: number;
  rows: number;
  size: UpstreamPoint;
  origin: UpstreamPoint;
}

/** 器件归块：声明过的块保持模型里的顺序，没声明的块按出现顺序追加。 */
function groupBlocks(model: EmitModel, paper: EmitPaper): BlockPlan[] {
  // 单块宽度的上限按图纸算：块比图纸还宽时，怎么排都会压出框外，只能减少列数。
  const paperWidth = (PAPER_SIZE[paper] ?? PAPER_SIZE.A4 ?? [297, 210])[0] ?? 297;
  const maxCols = Math.max(1, Math.min(MAX_COLS, Math.floor((paperWidth - 40 - MARGIN * 2) / CELL_W)));
  const order: string[] = [];
  const descriptions = new Map<string, string>();
  const members = new Map<string, EmitPart[]>();
  for (const block of model.blocks) {
    if (!members.has(block.name)) {
      members.set(block.name, []);
      order.push(block.name);
      descriptions.set(block.name, block.description);
    }
  }
  const declared = new Map<string, string>();
  for (const block of model.blocks) {
    for (const ref of block.parts ?? []) declared.set(ref, block.name);
  }
  for (const part of model.parts) {
    const name = part.block ?? declared.get(part.ref) ?? inferBlock(part.ref);
    let list = members.get(name);
    if (list === undefined) {
      list = [];
      members.set(name, list);
      order.push(name);
      if (!descriptions.has(name)) descriptions.set(name, BLOCK_DESCRIPTION[name] ?? "");
    }
    list.push(part);
  }
  const plans: BlockPlan[] = [];
  for (const name of order) {
    const parts = (members.get(name) ?? []).slice().sort((left, right) => compareRef(left.ref, right.ref));
    if (parts.length === 0) continue;
    const cols = Math.min(maxCols, parts.length <= 2 ? 1 : parts.length <= 6 ? 2 : parts.length <= 12 ? 3 : MAX_COLS);
    const rows = Math.ceil(parts.length / cols);
    plans.push({
      name,
      description: descriptions.get(name) ?? "",
      parts,
      cols,
      rows,
      size: [MARGIN * 2 + cols * CELL_W, HEADER + MARGIN + rows * CELL_H],
      origin: [0, 0],
    });
  }
  return plans;
}

/**
 * 逐块装箱：横向摆，摆满一行换下一层货架。
 *
 * 早先的写法是「一列竖着排、排不下换列」，块一多就会顶到图纸右侧而没有任何提示；
 * 货架式布局先保证「同一层的块底边对齐」，人看图时行是直的，溢出只会发生在纵向，
 * 也就能用一个 overflow 标志如实报出来。
 */
function packBlocks(plans: BlockPlan[], paper: EmitPaper): { plans: BlockPlan[]; overflow: boolean } {
  const size = PAPER_SIZE[paper] ?? PAPER_SIZE.A4 ?? [297, 210];
  const maxHeight = (size[1] ?? 210) - 20;
  const maxWidth = (size[0] ?? 297) - 20;
  let cursorX = 10;
  let cursorY = 10;
  let shelfHeight = 0;
  let overflow = false;
  for (const plan of plans) {
    const width = plan.size[0];
    const height = plan.size[1];
    if (cursorX > 10 && cursorX + width > maxWidth) {
      cursorX = 10;
      cursorY += shelfHeight + BLOCK_GAP;
      shelfHeight = 0;
    }
    plan.origin = [cursorX, cursorY];
    cursorX += width + COLUMN_GAP;
    shelfHeight = Math.max(shelfHeight, height);
    if (cursorY + height > maxHeight) overflow = true;
  }
  return { plans, overflow };
}

/** 设计计划：builder 拿它当硬门（>200 字、有 # 与 ## 标题、sha256 固定），所以必须自己生成。 */
export function buildDesignPlan(model: EmitModel): string {
  const lines: string[] = [];
  lines.push("# " + model.projectName + " 原理图设计计划");
  lines.push("");
  lines.push("## 项目");
  lines.push("");
  lines.push("- 项目名：" + model.projectName);
  lines.push("- 图纸标题：" + (model.title ?? model.projectName));
  lines.push("- 器件数：" + String(model.parts.length));
  lines.push("- 网络数：" + String(model.nets.length));
  lines.push("- 功能块数：" + String(model.blocks.length));
  lines.push("");
  lines.push("这份计划由 emit.ts 从网表模型直接生成：功能块的自述、器件归属、网络的引脚数都在下面，");
  lines.push("builder 用它校验「图纸是按计划画的」，改模型而不改计划会被它拒绝。");
  lines.push("");
  lines.push("## 功能块");
  lines.push("");
  for (const plan of groupBlocks(model, model.paper ?? "A4")) {
    lines.push("### " + plan.name);
    lines.push("");
    lines.push((plan.description === "" ? BLOCK_DESCRIPTION[plan.name] ?? "" : plan.description) || "（未写说明）");
    lines.push("");
    lines.push("- 器件：" + plan.parts.map((part) => part.ref).join("、"));
    lines.push("");
  }
  lines.push("## 网络");
  lines.push("");
  for (const net of model.nets) {
    lines.push("- " + net.name + "：" + String(net.pins.length) + " 个引脚");
  }
  lines.push("");
  return lines.join("\n");
}

const UUID_RE = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/gu;

function uuidFrom(seed: string): string {
  const hex = createHash("sha256").update(seed).digest("hex");
  return (
    hex.slice(0, 8) + "-" + hex.slice(8, 12) + "-" + hex.slice(12, 16) + "-" +
    hex.slice(16, 20) + "-" + hex.slice(20, 32)
  );
}

/**
 * 把随机 uuid 换成稳定值。
 *
 * 换法必须「多份文本共用一张表」：图纸与工程文件里引用同一个 uuid，各换各的会把引用打断。
 * 顺序敏感是故意的——同一份模型渲染出来的出现顺序一致，映射就一致，两次写出的字节也就一致。
 */
export function stableUuids(texts: readonly string[], seed: string): string[] {
  const map = new Map<string, string>();
  return texts.map((text) =>
    text.replace(UUID_RE, (found) => {
      const known = map.get(found);
      if (known !== undefined) return known;
      const next = uuidFrom(seed + ":" + String(map.size));
      map.set(found, next);
      return next;
    }),
  );
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 模型自检：位号重复、端点写法坏了、块声明指向不存在的器件——这些错误画到纸上就改不动了。 */
export function validateModel(model: EmitModel): string[] {
  const problems: string[] = [];
  if (model.projectName.trim() === "") problems.push("projectName 为空");
  const seen = new Set<string>();
  for (const part of model.parts) {
    if (part.ref.trim() === "") problems.push("有器件位号为空");
    if (seen.has(part.ref)) problems.push("位号重复：" + part.ref);
    seen.add(part.ref);
    if (!part.libId.includes(":")) problems.push(part.ref + " 的 libId 不是 Lib:Name 形式：" + part.libId);
  }
  for (const block of model.blocks) {
    for (const ref of block.parts ?? []) {
      if (!seen.has(ref)) problems.push("块「" + block.name + "」声明了不存在的器件：" + ref);
    }
  }
  for (const net of model.nets) {
    if (net.name.trim() === "") problems.push("有网络名为空");
    for (const endpoint of net.pins) {
      const split = splitEndpoint(endpoint);
      if (split === null) problems.push("网络 " + net.name + " 的端点写法坏了：" + endpoint);
    }
  }
  return problems;
}

/**
 * 找符号库：先按常规三层找（子集 → 官方库），都没有再从候选源图里抽内嵌符号。
 *
 * 为什么需要多个源图：层次原理图的符号缓存分散在各子页里，根图里只有根图自己的那几条；
 * 只给根图会让自定义器件（运放、NFC 线圈）统统变成「符号库缺失」而被跳过。
 */
function resolveAnySymbol(libId: string, options: EmitOptions) {
  const base = {
    cacheDir: options.symbolCacheDir,
    preferSubset: options.preferSubset !== false,
  };
  const direct = resolveSymbolLibrary(libId, base);
  if (direct !== null) return direct;
  const candidates: string[] = [];
  if (options.sourceSchematic !== undefined) candidates.push(options.sourceSchematic);
  for (const candidate of options.sourceSchematics ?? []) candidates.push(candidate);
  for (const sourceSchematic of candidates) {
    const found = resolveSymbolLibrary(libId, { ...base, sourceSchematic });
    if (found !== null) return found;
  }
  return null;
}

/**
 * 从模型整页写出。
 *
 * 顺序是固定的：建计划 → 建图 → 逐块摆符号 → 逐符号挂引脚标签 → 电源标签换符号 → 渲染 → 稳定化 → 落盘。
 * 任何一步失败都抛错，不写半张图。
 */
export async function emitSchematic(model: EmitModel, options: EmitOptions): Promise<EmitResult> {
  const problems = validateModel(model);
  if (problems.length > 0) throw new Error("模型自检未通过：" + problems.join("；"));

  const paper: EmitPaper = model.paper ?? options.paper ?? (model.parts.length > 40 ? "A3" : "A4");
  const title = model.title ?? model.projectName;
  const builder = await loadUpstreamBuilder();
  const snap = (value: number): number => builder.snapGrid(value);

  mkdirSync(options.outDir, { recursive: true });
  const designPlanPath = options.designPlanPath ?? join(options.outDir, "design-plan.md");
  const planText = buildDesignPlan(model);
  if (planText.trim().length < 200) throw new Error("设计计划短于 200 字，builder 会拒收");
  writeFileSync(designPlanPath, planText, "utf8");
  const designPlan = builder.readDesignPlan(designPlanPath);

  const powerNets = model.powerNets ?? {};
  const sch: UpstreamSchematic = new builder.Schematic({
    designPlan: { path: designPlan.path, sha256: designPlan.sha256 },
    projectName: model.projectName,
    templateDir: options.templateDir ?? VENDORED_TEMPLATES,
    paper,
    title,
    ...(Object.keys(powerNets).length > 0 ? { requiredPowerSymbols: { ...powerNets } } : {}),
  });

  const warnings: string[] = [];
  const skips: EmitSkip[] = [];
  // offset = 区域原点的绝对坐标：region.pin() 给局部坐标，锚定标签基线时要换算回同一个空间。
  const placements = new Map<
    string,
    { region: UpstreamRegion; origin: UpstreamPoint; offset: UpstreamPoint }
  >();
  const packed = packBlocks(groupBlocks(model, paper), paper);
  if (packed.overflow) warnings.push("内容宽于 " + paper + " 图框：部分功能块可能压在框外");

  let placed = 0;
  for (const plan of packed.plans) {
    const region = sch.region({
      name: plan.name,
      description: plan.description === "" ? BLOCK_DESCRIPTION[plan.name] ?? "" : plan.description,
      origin: [snap(plan.origin[0]), snap(plan.origin[1])],
      size: [snap(plan.size[0]), snap(plan.size[1])],
    });
    plan.parts.forEach((part, index) => {
      const column = index % plan.cols;
      const row = Math.floor(index / plan.cols);
      const local: UpstreamPoint = [
        snap(MARGIN + column * CELL_W),
        snap(HEADER + MARGIN + row * CELL_H),
      ];
      const resolution = resolveAnySymbol(part.libId, options);
      if (resolution === null) {
        skips.push({ ref: part.ref, libId: part.libId, reason: "符号库缺失" });
        return;
      }
      try {
        region.addSymbol({
          libraryPath: resolution.libraryPath,
          libId: part.libId,
          reference: part.ref,
          at: local,
          ...(part.value === undefined || part.value === "" ? {} : { value: part.value }),
          ...(part.footprint === undefined || part.footprint === "" ? {} : { footprint: part.footprint }),
          ...(part.angle === undefined ? {} : { angle: part.angle }),
        });
      } catch (error) {
        skips.push({ ref: part.ref, libId: part.libId, reason: messageOf(error) });
        return;
      }
      const origin = region.at(local);
      placements.set(part.ref, {
        region,
        origin,
        offset: [origin[0] - local[0], origin[1] - local[1]],
      });
      placed += 1;
    });
  }

  interface PinSlot {
    pin: string;
    net: string;
    /** 区域局部坐标（builder 的写图接口全用局部坐标）。 */
    local: UpstreamPoint;
    /** 绝对坐标，只用来算间距；两种坐标不能混着比。 */
    absolute: UpstreamPoint;
  }
  interface SideEntry {
    region: UpstreamRegion;
    origin: UpstreamPoint;
    offset: UpstreamPoint;
    left: PinSlot[];
    right: PinSlot[];
  }
  const byRef = new Map<string, SideEntry>();
  for (const net of model.nets) {
    for (const endpoint of net.pins) {
      const split = splitEndpoint(endpoint);
      if (split === null) continue;
      const placedPart = placements.get(split.ref);
      if (placedPart === undefined) continue;
      let point: UpstreamPoint;
      try {
        point = placedPart.region.pin(split.ref, split.pin);
      } catch (error) {
        warnings.push(split.ref + "." + split.pin + " 引脚不存在，跳过网络 " + net.name + "：" + messageOf(error));
        continue;
      }
      let entry = byRef.get(split.ref);
      if (entry === undefined) {
        entry = {
          region: placedPart.region,
          origin: placedPart.origin,
          offset: placedPart.offset,
          left: [],
          right: [],
        };
        byRef.set(split.ref, entry);
      }
      // region.pin() 给的是局部坐标，origin 是绝对坐标；必须先换算到同一空间再判左右。
      // 混着比会把「右侧引脚」全判成左侧，引出线横穿符号本体、和对面引线重叠成同一网络。
      const absolute = placedPart.region.at(point);
      const side = absolute[0] >= placedPart.origin[0] ? entry.right : entry.left;
      side.push({ pin: split.pin, net: net.name, local: point, absolute });
    }
  }

  /** 与 builder 同一套口径：标签文字压在导线上需要的长度 = 字数 × 栅格 + 边距。 */
  const labelTextSpan = (net: string): number => Array.from(net).length * 1.27 + 2.54;
  const allSlots = [...byRef.values()].flatMap((entry) => [...entry.left, ...entry.right]);
  /**
   * 单只脚允许的引线长度，同时受两个约束：
   * - 自己那一格：不许伸进邻格的领地（见 LEAD_HALF_CELL）；
   * - 同排更外侧的脚：内圈的脚往外拉线会横穿外圈的脚，等于把两个网络焊在一起
   *   （符号里把 VDD/VDDA 画在同一个 y 上的情况很常见）。长度栅格对齐，0 表示不放引线、标签贴脚。
   */
  const leadLengthFor = (slot: PinSlot, direction: "left" | "right", origin: UpstreamPoint): number => {
    const sign = direction === "right" ? 1 : -1;
    let room =
      direction === "right"
        ? origin[0] + LEAD_HALF_CELL - slot.absolute[0]
        : slot.absolute[0] - (origin[0] - LEAD_HALF_CELL);
    for (const other of allSlots) {
      if (other === slot) continue;
      if (Math.abs(other.absolute[1] - slot.absolute[1]) > 1e-6) continue;
      const delta = (other.absolute[0] - slot.absolute[0]) * sign;
      if (delta <= 0) continue;
      room = Math.min(room, delta - MIN_PITCH);
    }
    const desired = Math.max(LABEL_LEN, labelTextSpan(slot.net));
    return Math.max(0, snap(Math.min(desired, room)));
  };

  let labels = 0;
  for (const [ref, entry] of byRef) {
    const directions = ["left", "right"] as const;
    for (const direction of directions) {
      const pins = entry[direction];
      if (pins.length === 0) continue;
      const sign = direction === "right" ? 1 : -1;
      // 成组挂标签要求同一侧共用一条基线，所以长度取整侧最紧的那只脚——不能像原来那样
      // 取最宽网名，否则一只脚的宽网名会把整侧引线一起拉长，伸到相邻器件头上。
      const sharedLead = Math.min(...pins.map((slot) => leadLengthFor(slot, direction, entry.origin)));
      if (sharedLead > 0) {
        const edge =
          direction === "right"
            ? Math.max(...pins.map((slot) => slot.absolute[0]))
            : Math.min(...pins.map((slot) => slot.absolute[0]));
        try {
          const attached = builder.attachPinLabels(entry.region, {
            reference: ref,
            pins: pins.slice().sort((left, right) => compareRef(left.pin, right.pin)),
            direction,
            length: LABEL_LEN,
            alignAt: snap(edge + sign * sharedLead - entry.offset[0]),
            minPitch: MIN_PITCH,
            textPosition: "overWire",
          });
          labels += attached.items.length;
          for (const warning of attached.warnings) {
            warnings.push(ref + " 引脚标签警告：" + warning.code);
          }
          continue;
        } catch (error) {
          warnings.push(ref + " 的 " + direction + " 侧成组标签失败，改逐脚兜底：" + messageOf(error));
        }
      }
      // 逐脚兜底：给每只脚单独拉一小段引出线再放标签，电上等价，画面上会挤一点。
      // 这里也必须按 leadLengthFor 夹住长度，否则叠脚的脚会被前一只脚的引线短路。
      for (const slot of pins) {
        try {
          const lead = leadLengthFor(slot, direction, entry.origin);
          if (lead <= 0) {
            entry.region.label(slot.net, slot.local);
            labels += 1;
            continue;
          }
          const end: UpstreamPoint = [snap(slot.local[0] + sign * lead), slot.local[1]];
          entry.region.wire({ reference: ref, pin: slot.pin }, end);
          entry.region.label(slot.net, end);
          labels += 1;
        } catch (inner) {
          warnings.push(ref + "." + slot.pin + " 逐脚兜底也失败：" + messageOf(inner));
        }
      }
    }
  }

  let powerSymbols = 0;
  const replaceable = Object.keys(powerNets).filter((name) => model.nets.some((net) => net.name === name));
  if (options.powerLibraryPath !== undefined && replaceable.length > 0) {
    const nets: Record<string, string> = {};
    for (const name of replaceable) {
      const libId = powerNets[name];
      if (libId !== undefined) nets[name] = libId;
    }
    try {
      const planned = sch.planPowerPlacements({
        libraryPath: options.powerLibraryPath,
        nets,
        clearanceMm: MIN_PITCH,
        maxMoveMm: 12.7,
      });
      const replaced = sch.replacePowerLabels({
        libraryPath: options.powerLibraryPath,
        nets,
        placements: planned.placements,
      });
      powerSymbols = replaced.length;
    } catch (error) {
      warnings.push("电源标签未能换成电源符号（保留标签）：" + messageOf(error));
    }
  }

  const rendered = sch.render();
  const texts = stableUuids([rendered.schematic, rendered.project], model.projectName);
  const schematic = texts[0] ?? "";
  const project = texts[1] ?? "";
  const schematicPath = join(options.outDir, model.projectName + ".kicad_sch");
  const projectPath = join(options.outDir, model.projectName + ".kicad_pro");
  writeFileSync(schematicPath, schematic, "utf8");
  writeFileSync(projectPath, project, "utf8");

  return {
    schematicPath,
    projectPath,
    designPlanPath,
    schematic,
    project,
    stats: {
      parts: model.parts.length,
      placed,
      skipped: skips.length,
      blocks: packed.plans.length,
      nets: model.nets.length,
      labels,
      powerSymbols,
    },
    skips,
    warnings,
  };
}
