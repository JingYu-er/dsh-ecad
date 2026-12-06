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
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { resolveSymbolLibrary, sliceSymbolRecord } from "./symbol-library.js";
import {
  VENDORED_TEMPLATES,
  loadUpstreamBuilder,
  vendoredWarnings,
  type UpstreamBuilder,
  type UpstreamPoint,
  type UpstreamRegion,
  type UpstreamSchematic,
} from "./upstream.js";
import { buildRootSheet, isPowerNet, planPages, type PageSpec } from "./pages.js";
import { NOTE_FRAME_ROOM, NOTE_LINE_HEIGHT, NOTE_TITLE_OFFSET } from "./frame-metrics.js";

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
/** PWR_FLAG 单独成块时用的块名；块说明由写出器给。 */
const POWER_FLAG_BLOCK = "电源标志";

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
  /** 厂商型号 / 别名 / 采购编号：只进设计计划与清单，符号上仍只写 value 与 footprint。 */
  readonly mpn?: string;
  readonly aliases?: readonly string[];
  readonly supplierCode?: string;
}

export interface EmitNet {
  readonly name: string;
  /** 端点统一写成「位号.引脚号」，与 netlist.ts 的 pinEndpoint 同一种写法。 */
  readonly pins: readonly string[];
  /** 这一只脚明确空着：不挂标签，改在引脚上落 (no_connect …)。只允许单端点网络。 */
  readonly noConnect?: boolean;
}

export interface EmitBlock {
  readonly name: string;
  /** 一行说明，会画在块标题下面；空串就只画标题。 */
  readonly description: string;
  readonly parts?: readonly string[];
  /** 给定落点与尺寸（mm）时按它画框，不再由货架装箱决定。两个都给才生效。 */
  readonly origin?: readonly [number, number];
  readonly size?: readonly [number, number];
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
  /**
   * 要挂 PWR_FLAG 的网络名。
   *
   * 为什么必须有这一项：电源输入脚（power_in）只有被 power_out 驱动时 ERC 才不报，
   * 而「开关电源进来」在图上没有任何图形可表达。KiCad 的写法就是在该网上挂 PWR_FLAG，
   * 所以模型里要能声明它，否则每个带 LDO/连接器的工程都必然 ERC 失败。
   */
  readonly powerFlags?: readonly string[];
  /** 这一页要对外开的层次端口（跨页网络名）；只有多页写出的子页会用到。 */
  readonly ports?: readonly string[];
  /** 端口网名 → 写进 label 的文本；分页写出时由总模型统一算好，避免各页重名后缀不一致。 */
  readonly portLabels?: Readonly<Record<string, string>>;
  /** 给了就按页拆：每页一张子图，再写一张挂子页的根图纸。不给就是单页。 */
  readonly pagination?: EmitPagination;
}

export interface EmitPagination {
  /** 单页器件上限；超了就把同一功能块切成多页。缺省 40（与 pages.ts 一致）。 */
  readonly maxPartsPerPage?: number;
}

/** 多页写出时每页的落点；file 是相对 outDir 的文件名。 */
export interface EmitPageInfo {
  readonly name: string;
  readonly file: string;
  readonly parts: number;
  readonly nets: number;
  readonly ports: readonly string[];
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
  /** 本页文件名；缺省 <projectName>.kicad_sch。分页写出时每个子页各给一个。 */
  readonly sheetFile?: string;
  /** 是否写 .kicad_pro；分页时只由根页写一次，子页只画图。缺省 true。 */
  readonly writeProject?: boolean;
  /** designPlanPath 已由上层写好时置 true：只复用、不覆盖（否则每页都把计划改成「只有这一页」）。 */
  readonly reuseDesignPlan?: boolean;
  /** uuid 稳定化的种子；缺省用 projectName。分页时每页给不同种子，避免跨文件 uuid 重复。 */
  readonly uuidSeed?: string;
  /** 电源符号库文件（power.kicad_sym）；不给就保留普通标签。 */
  readonly powerLibraryPath?: string;
  /** 是否画 PWR_FLAG 块；分页写出只在第一页画（缺省 true）。 */
  readonly emitPowerFlags?: boolean;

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
  /** 分页写出时每页的落点；单页时为 undefined。 */
  readonly pages?: readonly EmitPageInfo[];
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

/**
 * 块名 → 图框标题上的英文模块名。
 *
 * 参照件的模块页每页两条文字：一条英文模块名当标题、一条中文功能说明。词表只收常见块名，
 * 认不出的按关键词兜底，最后才落到 MODULE——宁可能看懂，也不把中文塞进英文标题。
 */
const BLOCK_ENGLISH_NAME: Readonly<Record<string, string>> = {
  主控与外设: "MCU & PERIPHERALS",
  无源与去耦: "PASSIVES & DECOUPLING",
  时钟: "CLOCK",
  接口与连接: "INTERFACES & CONNECTORS",
  按键: "PUSH BUTTONS",
  指示与保护: "INDICATORS & PROTECTION",
  开关: "SWITCHES",
  未分块: "UNASSIGNED",
  主控: "MCU",
  无源: "PASSIVES",
  电源: "POWER SUPPLY",
  供电: "POWER SUPPLY",
  接口: "INTERFACES",
  灯: "LED INDICATORS",
  显示: "DISPLAY",
  传感: "SENSORS",
  存储: "STORAGE",
  调试: "DEBUG",
};

/** 块名里出现这些词就按它认模块；顺序即优先级。 */
const BLOCK_ENGLISH_KEYWORD: readonly (readonly [string, string])[] = [
  ["主控", "MCU"],
  ["单片机", "MCU"],
  ["电源", "POWER SUPPLY"],
  ["供电", "POWER SUPPLY"],
  ["去耦", "DECOUPLING"],
  ["无源", "PASSIVES"],
  ["接口", "INTERFACES"],
  ["连接", "CONNECTORS"],
  ["按键", "PUSH BUTTONS"],
  ["键盘", "KEYPAD"],
  ["时钟", "CLOCK"],
  ["晶振", "CLOCK"],
  ["指示", "INDICATORS"],
  ["灯", "LED INDICATORS"],
  ["显示", "DISPLAY"],
  ["传感", "SENSORS"],
  ["存储", "STORAGE"],
  ["调试", "DEBUG"],
  ["保护", "PROTECTION"],
  ["开关", "SWITCHES"],
];

const ASCII_ONLY = /^[\x20-\x7e]+$/u;

/** 图框标题上的英文模块名：块名本身是 ASCII 就直接大写使用。 */
export function englishBlockName(name: string): string {
  const text = name.trim();
  if (text === "") return "MODULE";
  const direct = BLOCK_ENGLISH_NAME[text];
  if (direct !== undefined) return direct;
  if (ASCII_ONLY.test(text)) return text.toUpperCase();
  for (const [needle, english] of BLOCK_ENGLISH_KEYWORD) {
    if (text.includes(needle)) return english;
  }
  return "MODULE";
}

/** 说明文字的折行宽度：参照件的模块页一行不超过 40 个汉字。 */
const NOTE_WIDTH = 40;
/** 折行后的行数区间：太短撑不开版面，太长会吃掉器件区。 */
const NOTE_MIN_LINES = 2;
const NOTE_MAX_LINES = 6;
// 说明的行高与首行偏移不在这里写死：统一从 vendor 的 frame-style.json 读（frame-metrics.ts），
// 单页、分页与单测才共用同一组数。

function noteWidth(length: number): number {
  const target = Math.max(NOTE_MIN_LINES, Math.min(NOTE_MAX_LINES, Math.ceil(length / NOTE_WIDTH)));
  // 上限永远是 NOTE_WIDTH：超过 6 行只可能是说明本身太长，宁可多一行也不横向压器件。
  return Math.min(NOTE_WIDTH, Math.max(Math.ceil(length / target), 8));
}

/**
 * 把块的设计意图折成 2–6 行、每行不超过 40 字。
 *
 * 为什么要折：builder 把说明画成一条多行 (text …)，行数直接决定它占多高；一句 80 字的
 * 中文不折就会横向压到器件上。断点优先落在标点后，行首不落「，。」这类收尾标点。
 */
export function wrapBlockNotes(description: string): string {
  const text = description.replace(/\s+/gu, " ").trim();
  if (text === "") return "";
  const width = noteWidth(text.length);
  const lines: string[] = [];
  let rest = text;
  while (rest.length > width) {
    let cut = width;
    const windowStart = Math.floor(width * 0.6);
    for (let index = width; index > windowStart; index -= 1) {
      if (/[，。；：、！？,.;:!? ]/u.test(rest.slice(index - 1, index))) {
        cut = index;
        break;
      }
    }
    // 断点落在标点前时，把紧跟其后的收尾标点一并留到本行，避免下一行以「。」开头。
    while (cut < rest.length && /^[，。；：、！？）】」,.;:!?]/u.test(rest.slice(cut, cut + 1))) cut += 1;
    // ASCII 词不从中间断开（BOOT0、STM32F103C8T6、NRST/BOOT0 这类被拆成两行很难读）。
    // 只在「切点两侧都是词字符」时回退到词首；回退有下限，避免整行只剩几个字。
    const wordChar = (ch: string): boolean => /[A-Za-z0-9_+\-./]/u.test(ch);
    for (let guard = 0; guard < 40 && cut > Math.max(8, Math.floor(width * 0.4)); guard += 1) {
      if (!wordChar(rest.slice(cut - 1, cut)) || !wordChar(rest.slice(cut, cut + 1))) break;
      cut -= 1;
    }
    lines.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest !== "") lines.push(rest);
  return lines.filter((line) => line !== "").join("\n");
}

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
  /** 位置由模型给定（给 origin+size），装箱不再改它。 */
  fixed: boolean;
}

/** 器件归块：声明过的块保持模型里的顺序，没声明的块按出现顺序追加。 */
function groupBlocks(model: EmitModel, paper: EmitPaper): BlockPlan[] {
  // 单块宽度的上限按图纸算：块比图纸还宽时，怎么排都会压出框外，只能减少列数。
  const paperWidth = (PAPER_SIZE[paper] ?? PAPER_SIZE.A4 ?? [297, 210])[0] ?? 297;
  const maxCols = Math.max(1, Math.min(MAX_COLS, Math.floor((paperWidth - 40 - MARGIN * 2) / CELL_W)));
  // 模型给了 origin+size 的块按给定矩形画，不再参与货架装箱；装箱要绕开它们（packBlocks）。
  const boxes = new Map<string, { readonly origin: readonly [number, number]; readonly size: readonly [number, number] }>();
  for (const block of model.blocks) {
    if (block.origin !== undefined && block.size !== undefined) boxes.set(block.name, { origin: block.origin, size: block.size });
  }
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
    // 说明文字画在框内左上角、标题下方（vendor 的 descriptionY = y1 + titleOffset + lineHeight），
    // 只有它的末行压进最下排器件所在的格带时才给框高预留——挪到顶部以后大多数块不用再加高。
    const description = (descriptions.get(name) ?? "").trim() || BLOCK_DESCRIPTION[name] || "";
    const noteLines = description === "" ? 0 : description.split("\n").length;
    const noteBottom =
      noteLines === 0 ? 0 : NOTE_TITLE_OFFSET + NOTE_LINE_HEIGHT + (noteLines - 1) * NOTE_LINE_HEIGHT;
    // 器件按 CELL_H 一格摆放、本体约占格子中间一半：说明末行越过这条线才算与最下排重叠。
    const lastRowBand = HEADER + MARGIN + (rows - 1) * CELL_H - CELL_H / 4;
    const noteRoom =
      noteLines === 0 || noteBottom <= lastRowBand
        ? 0
        : Math.ceil(((noteLines - 1) * NOTE_LINE_HEIGHT + NOTE_FRAME_ROOM) / GRID_MM) * GRID_MM;
    const box = boxes.get(name);
    // 框给了就按框排：列数由框宽定、行数由器件数定，说明放不下时块只会变高（不会挤器件）。
    // 框窄到一列都放不下也照给的宽度画：版面是作者定的，溢出交给 packBlocks 的 overflow 报。
    const boxCols = box === undefined ? cols : Math.max(1, Math.min(MAX_COLS, Math.floor((box.size[0] - MARGIN * 2) / CELL_W)));
    const boxRows = box === undefined ? rows : Math.ceil(parts.length / boxCols);
    const boxHeight = box === undefined
      ? HEADER + MARGIN + rows * CELL_H + noteRoom
      : Math.max(box.size[1], HEADER + MARGIN + boxRows * CELL_H + noteRoom);
    plans.push({
      name,
      description,
      parts,
      cols: box === undefined ? cols : boxCols,
      rows: box === undefined ? rows : boxRows,
      size: box === undefined ? [MARGIN * 2 + cols * CELL_W, HEADER + MARGIN + rows * CELL_H + noteRoom] : [box.size[0], boxHeight],
      origin: box === undefined ? [0, 0] : [box.origin[0], box.origin[1]],
      fixed: box !== undefined,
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
  interface Rect {
    readonly x1: number;
    readonly y1: number;
    readonly x2: number;
    readonly y2: number;
  }
  const occupied: Rect[] = [];
  const overlaps = (rect: Rect, x: number, y: number, width: number, height: number): boolean =>
    x < rect.x2 && rect.x1 < x + width && y < rect.y2 && rect.y1 < y + height;
  // 先登记固定框：它们的位置是模型定的，装箱只能绕开，不能挪。
  for (const plan of plans) {
    if (!plan.fixed) continue;
    occupied.push({ x1: plan.origin[0], y1: plan.origin[1], x2: plan.origin[0] + plan.size[0], y2: plan.origin[1] + plan.size[1] });
  }
  let cursorX = 10;
  let cursorY = 10;
  let shelfHeight = 0;
  let overflow = false;
  for (const plan of plans) {
    const width = plan.size[0];
    const height = plan.size[1];
    if (plan.fixed) {
      if (plan.origin[0] + width > maxWidth || plan.origin[1] + height > maxHeight) overflow = true;
      continue;
    }
    // 货架经过固定框时必须让位：逐格下移，直到本块与已占区域不重叠。
    const blocked = (x: number, y: number): boolean => occupied.some((rect) => overlaps(rect, x, y, width, height));
    for (let guard = 0; guard < 400; guard += 1) {
      if (cursorX > 10 && cursorX + width > maxWidth) {
        cursorX = 10;
        cursorY += shelfHeight + BLOCK_GAP;
        shelfHeight = 0;
      }
      if (!blocked(cursorX, cursorY)) break;
      cursorY += GRID_MM;
    }
    plan.origin = [cursorX, cursorY];
    occupied.push({ x1: cursorX, y1: cursorY, x2: cursorX + width, y2: cursorY + height });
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
  // 器件身份：符号上只能写 value/footprint，型号与采购编号没有图形位置可放，但备料必须看得到。
  // 只列填了身份字段的器件，避免整张清单变成位号表。
  const identified = model.parts.filter((part) => part.mpn !== undefined || part.supplierCode !== undefined || (part.aliases ?? []).length > 0);
  if (identified.length > 0) {
    lines.push("## 器件身份");
    lines.push("");
    for (const part of identified) {
      const bits: string[] = [];
      if (part.mpn !== undefined) bits.push("mpn " + part.mpn);
      if (part.supplierCode !== undefined) bits.push("采购 " + part.supplierCode);
      if ((part.aliases ?? []).length > 0) bits.push("别名 " + (part.aliases ?? []).join(" / "));
      lines.push("- " + part.ref + "（" + part.libId + "）：" + bits.join("，"));
    }
    lines.push("");
  }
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

/**
 * 层次端口名要避开 KiCad 的层级分隔符。
 *
 * 读图时合并网的名字会带斜杠（`GPO/PA1` 这种）。页内普通 label 带斜杠没问题——两端文本
 * 一样就连得上——但斜杠在层次结构里被 KiCad 当路径分隔符（写进网表会转义成 `{slash}`），
 * 当 sheet pin 名用容易和层级路径混淆。这一条是防守：统一换成下划线，代价只是名字变丑。
 */
function portLabelText(net: string): string {
  return net.replace(/[/\\{}:]/g, "_");
}

/** 端口实际写出的文本：优先用总分页算好的表，单页直接按规则换。 */
function portLabel(net: string, labels?: Readonly<Record<string, string>>): string {
  return labels?.[net] ?? portLabelText(net);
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

// 符号正文的切片在 symbol-library.ts（sliceSymbolRecord）：那里用 parseSexpr 复核边界，
// 不会把属性值里的同名文字当成符号起点。

/**
 * 某个符号里所有 power_out 引脚号：PWR_FLAG 只挂「没人驱动」的电源网。
 *
 * `.kicad_sym` 允许 `(extends "基准符号")` 不写自己的引脚（AMS1117-3.3 就这么继承 AP1117-15），
 * 所以要顺着 extends 往回找；只看一层会把稳压器判成「没人驱动」，多挂一只 PWR_FLAG 就变 pin_to_pin。
 */
function powerOutPins(libId: string, options: EmitOptions): Set<string> {
  const outs = new Set<string>();
  const resolved = resolveAnySymbol(libId, options);
  if (resolved === null) return outs;
  const seen = new Set<string>();
  const visit = (libraryPath: string, name: string, depth: number): void => {
    if (depth > 4 || seen.has(name)) return;
    seen.add(name);
    let text = "";
    try {
      text = readFileSync(libraryPath, "utf8");
    } catch {
      return;
    }
    const body = sliceSymbolRecord(text, name);
    if (body === null) return;
    // 引脚块里 power_out 之后最近的 number 就是这只脚；非贪婪只吃到第一次出现。
    const pattern = /\(pin\s+power_out\b[\s\S]*?\(number\s+"([^"]+)"/gu;
    let match = pattern.exec(body);
    while (match !== null) {
      const number = match[1];
      if (number !== undefined) outs.add(number);
      match = pattern.exec(body);
    }
    const base = /\(extends\s+"([^"]+)"\)/u.exec(body);
    if (base !== null && base[1] !== undefined) visit(libraryPath, base[1], depth + 1);
  };
  visit(resolved.libraryPath, resolved.symbolName, 0);
  return outs;
}

/**
 * 建设计计划并落盘；单页与分页共用这一份实现。
 *
 * 为什么抽出来：两处各写一遍时，分页那条路径漏了 reuseDesignPlan 判断（S290 审计 A2），
 * 重跑会拿子页内容覆盖总计划，而 builder 拿计划当硬门，于是「复用」只在单页生效。
 * 现在写不写、何时因计划太短抛错都只有这里决定。
 */
function prepareDesignPlan(
  builder: UpstreamBuilder,
  model: EmitModel,
  options: EmitOptions,
): { path: string; sha256: string } {
  mkdirSync(options.outDir, { recursive: true });
  const designPlanPath = options.designPlanPath ?? join(options.outDir, "design-plan.md");
  const planText = buildDesignPlan(model);
  // 分页写出时计划由总模型统一写一次，子页只复用：每页各写一份会把计划改成「只有这一页」的样子。
  const reusePlan = options.reuseDesignPlan === true && existsSync(designPlanPath);
  if (!reusePlan) {
    if (planText.trim().length < 200) throw new Error("设计计划短于 200 字，builder 会拒收");
    writeFileSync(designPlanPath, planText, "utf8");
  }
  const designPlan = builder.readDesignPlan(designPlanPath);
  return { path: designPlan.path, sha256: designPlan.sha256 };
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

  // 分页是另一种产出：这里是「一张图」的写出，页内的活不重复写两遍，交给 emitPaged 逐页调回来。
  if (model.pagination !== undefined) return emitPaged(model, options);

  const paper: EmitPaper = model.paper ?? options.paper ?? (model.parts.length > 40 ? "A3" : "A4");
  const title = model.title ?? model.projectName;
  const builder = await loadUpstreamBuilder();
  const snap = (value: number): number => builder.snapGrid(value);

  const designPlan = prepareDesignPlan(builder, model, options);
  const designPlanPath = designPlan.path;

  const powerNets = model.powerNets ?? {};
  const sch: UpstreamSchematic = new builder.Schematic({
    designPlan: { path: designPlan.path, sha256: designPlan.sha256 },
    projectName: model.projectName,
    templateDir: options.templateDir ?? VENDORED_TEMPLATES,
    paper,
    title,
    ...(Object.keys(powerNets).length > 0 ? { requiredPowerSymbols: { ...powerNets } } : {}),
  });

  // vendor 指纹不一致不拦写出，但必须让人看见（见 upstream.ts 的 vendoredWarnings）。
  const warnings: string[] = [...vendoredWarnings];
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
    // noConnect 的脚不画线、不挂标签，只在引脚端点上打一个叉。
    // 少了这个叉，KiCad 读图时判「这只脚悬空」，ERC 的 pin_not_connected 永远消不掉。
    if (net.noConnect === true) {
      for (const endpoint of net.pins) {
        const split = splitEndpoint(endpoint);
        if (split === null) continue;
        const placedPart = placements.get(split.ref);
        if (placedPart === undefined) continue;
        try {
          placedPart.region.marker("no_connect", placedPart.region.pin(split.ref, split.pin));
        } catch (error) {
          warnings.push(split.ref + "." + split.pin + " 的 no-connect 标记画不出来：" + messageOf(error));
        }
      }
      continue;
    }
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
  const portNets = new Set(model.ports ?? []);
  /**
   * 跨页网络不用普通 label，改用 hierarchical_label。
   *
   * 为什么不能「页脚统一放一排 hierarchical_label」：实测那样放，KiCad 不按名字把它并进页内
   * 同名网络（8 页里 25 处连接被拆开）。层次标签必须挂在导线上，所以端口脚要单独走引线。
   * 电源网不在 ports 里（pages.ts 的口径），各页仍用普通标签就近接。
   */
  for (const [ref, entry] of byRef) {
    const directions = ["left", "right"] as const;
    for (const direction of directions) {
      const pins = entry[direction];
      if (pins.length === 0) continue;
      const sign = direction === "right" ? 1 : -1;
      /** 单脚挂标签：端口脚挂 hierarchical_label，普通脚挂 label。成组失败时也走这里兜底。 */
      const emitPin = (slot: PinSlot): void => {
        const isPort = portNets.has(slot.net);
        try {
          const lead = leadLengthFor(slot, direction, entry.origin);
          if (lead <= 0) {
            if (isPort) entry.region.hierarchicalLabel(portLabel(slot.net, model.portLabels), slot.local);
            else entry.region.label(slot.net, slot.local);
            labels += 1;
            return;
          }
          const end: UpstreamPoint = [snap(slot.local[0] + sign * lead), slot.local[1]];
          entry.region.wire({ reference: ref, pin: slot.pin }, end);
          if (isPort) entry.region.hierarchicalLabel(portLabel(slot.net, model.portLabels), end);
          else entry.region.label(slot.net, end);
          labels += 1;
        } catch (inner) {
          warnings.push(ref + "." + slot.pin + " 逐脚兜底也失败：" + messageOf(inner));
        }
      };
      const batchPins = pins.filter((slot) => !portNets.has(slot.net));
      const portPins = pins.filter((slot) => portNets.has(slot.net));
      // 成组挂标签要求同一侧共用一条基线，所以长度取整侧最紧的那只脚——不能像原来那样
      // 取最宽网名，否则一只脚的宽网名会把整侧引线一起拉长，伸到相邻器件头上。
      const sharedLead = Math.min(...pins.map((slot) => leadLengthFor(slot, direction, entry.origin)));
      if (batchPins.length > 0 && sharedLead > 0) {
        const edge =
          direction === "right"
            ? Math.max(...batchPins.map((slot) => slot.absolute[0]))
            : Math.min(...batchPins.map((slot) => slot.absolute[0]));
        try {
          const attached = builder.attachPinLabels(entry.region, {
            reference: ref,
            pins: batchPins.slice().sort((left, right) => compareRef(left.pin, right.pin)),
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
          // 端口脚不能走成组挂标签：builder 只会画普通 label，端口需要 hierarchical_label。
          for (const slot of portPins) emitPin(slot);
          continue;
        } catch (error) {
          warnings.push(ref + " 的 " + direction + " 侧成组标签失败，改逐脚兜底：" + messageOf(error));
        }
      }
      // 逐脚兜底：给每只脚单独拉一小段引出线再放标签，电上等价，画面上会挤一点。
      // 这里也必须按 leadLengthFor 夹住长度，否则叠脚的脚会被前一只脚的引线短路。
      for (const slot of pins) emitPin(slot);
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

  // PWR_FLAG：给被声明的电源网络补一个驱动源符号。
  // 单独成块放在功能块下方：塞进器件区会与成组引脚标签抢同一条基线（实测标签压到符号本体）。
  // 分页时只在第一页挂：电源网是全局网络，每页各挂一只会变成「标志对标志」的 pin_to_pin。
  const declaredFlags = options.emitPowerFlags === false
    ? []
    : (model.powerFlags ?? []).filter((name) => model.nets.some((net) => net.name === name));
  // 已经被 Power output 引脚驱动的网再挂 PWR_FLAG，ERC 会报 pin_to_pin（两个电源输出对撕）。
  const driven = new Set<string>();
  const outCache = new Map<string, Set<string>>();
  for (const net of model.nets) {
    if (!declaredFlags.includes(net.name)) continue;
    for (const endpoint of net.pins) {
      const split = splitEndpoint(endpoint);
      if (split === null) continue;
      const part = model.parts.find((item) => item.ref === split.ref);
      if (part === undefined) continue;
      let outs = outCache.get(part.libId);
      if (outs === undefined) {
        outs = powerOutPins(part.libId, options);
        outCache.set(part.libId, outs);
      }
      if (outs.has(split.pin)) driven.add(net.name);
    }
  }
  const portSet = new Set(model.ports ?? []);
  const flagNets = declaredFlags.filter((name) => !driven.has(name));
  for (const name of declaredFlags.filter((item) => driven.has(item))) {
    warnings.push(name + " 已有 Power output 引脚驱动，不挂 PWR_FLAG（挂了 ERC 报 pin_to_pin）");
  }
  if (flagNets.length > 0) {
    const flagSymbol = resolveAnySymbol("power:PWR_FLAG", options);
    if (flagSymbol === null) {
      warnings.push("电源标志未画：符号库缺 power:PWR_FLAG（" + flagNets.join("、") + "）");
    } else {
      const bottom = packed.plans.reduce((max, plan) => Math.max(max, plan.origin[1] + plan.size[1]), 0);
      const flagSize: UpstreamPoint = [snap(CELL_W), snap(HEADER + MARGIN * 2 + flagNets.length * CELL_H)];
      const sheet = PAPER_SIZE[paper] ?? PAPER_SIZE.A4!;
      const below: UpstreamPoint = [snap(MARGIN), snap(bottom + BLOCK_GAP)];
      const right = packed.plans.reduce((max, plan) => Math.max(max, plan.origin[0] + plan.size[0]), 0);
      const overflow = below[1] + flagSize[1] > sheet[1];
      if (overflow) warnings.push("电源标志块放不下了：纸张 " + paper + " 高度不足，改放右侧");
      const origin: UpstreamPoint = overflow ? [snap(right + COLUMN_GAP), snap(MARGIN)] : below;
      const flagRegion = sch.region({
        name: POWER_FLAG_BLOCK,
        description: "PWR_FLAG：给电源输入脚提供驱动源（ERC 的 power_pin_not_driven 靠它闭环）",
        origin,
        size: flagSize,
      });
      flagNets.forEach((net, index) => {
        const local: UpstreamPoint = [snap(MARGIN), snap(HEADER + MARGIN + index * CELL_H)];
        const reference = "#FLG" + String(index + 1).padStart(2, "0");
        try {
          flagRegion.addSymbol({
            libraryPath: flagSymbol.libraryPath,
            libId: "power:PWR_FLAG",
            reference,
            at: local,
          });
          const end: UpstreamPoint = [snap(local[0] + LABEL_LEN * 2), snap(local[1])];
          flagRegion.wire({ reference, pin: "1" }, end);
          // 分页时电源网在这页是一条层次端口；标志必须挂同名端口才能并进同一个网，
          // 挂普通 label 只在页内连通，ERC 仍判「电源输入脚没有驱动」。
          if (portSet.has(net)) {
            flagRegion.hierarchicalLabel(net, end);
          } else {
            flagRegion.label(net, end);
          }
        } catch (error) {
          warnings.push(net + " 的 PWR_FLAG 画不出来：" + messageOf(error));
        }
      });
    }
  }

  const rendered = sch.render();
  const texts = stableUuids([rendered.schematic, rendered.project], options.uuidSeed ?? model.projectName);
  const schematic = texts[0] ?? "";
  const project = texts[1] ?? "";
  const schematicPath = join(options.outDir, options.sheetFile ?? model.projectName + ".kicad_sch");
  const projectPath = join(options.outDir, model.projectName + ".kicad_pro");
  writeFileSync(schematicPath, schematic, "utf8");
  // 分页时子页也各有 project 文本，但工程文件只留一份：多份 .kicad_pro 会让 KiCad 分不清工程边界。
  if (options.writeProject !== false) writeFileSync(projectPath, project, "utf8");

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

/** 一页的拆页规格；纯数据，不依赖 builder，便于单独验证分页规则。 */
export interface EmitPagePlan {
  readonly name: string;
  /** 图框上的英文模块名：块名是 ASCII 就直接用，否则查词表（参照件每页一条英文模块名）。 */
  readonly title: string;
  /** 块的设计意图说明（单行原文；根图纸 sheet 的说明用它）。 */
  readonly description: string;
  /** 画在子页图框里的说明：设计意图按 ≤40 字/行折成 2–6 行；块没写就用词表兜底。 */
  readonly notes: string;
  /** 相对 outDir 的文件名。 */
  readonly file: string;
  readonly partRefs: readonly string[];
  readonly netNames: readonly string[];
  /** 这一页要开的层次端口（跨页网络，电源网除外）。 */
  readonly ports: readonly string[];
}

/**
 * 按功能块把整份模型拆成子页。
 *
 * 切页规则交给 pages.ts 的 planPages：切分点、重名、端口口径只该有一份实现。这里只补它
 * 拿不到的那一半——模型里没有「块 → 网络」的现成表，得按引脚把整块涉及的网络算出来。
 * 口径与 pages.ts 一致：切出来的每一片都带整块的网络列表，宁可多给端口，也不漏连。
 */
export function planPagedSheets(model: EmitModel, maxPartsPerPage?: number): readonly EmitPagePlan[] {
  const blocks = groupBlocks(model, model.paper ?? "A4");
  const refsOfNet = new Map<string, Set<string>>();
  for (const net of model.nets) {
    const set = refsOfNet.get(net.name) ?? new Set<string>();
    for (const endpoint of net.pins) {
      const split = splitEndpoint(endpoint);
      if (split !== null) set.add(split.ref);
    }
    refsOfNet.set(net.name, set);
  }
  const planned = planPages(
    blocks.map((block) => {
      const refs = block.parts.map((part) => part.ref);
      const owned = new Set(refs);
      const nets = model.nets
        .filter((net) => Array.from(refsOfNet.get(net.name) ?? []).some((ref) => owned.has(ref)))
        .map((net) => net.name);
      return { name: block.name, parts: refs, nets };
    }),
    maxPartsPerPage === undefined ? {} : { maxPartsPerPage },
  );
  return planned.pages.map((page, index) => {
    // 电源网不进 planPages 的端口（它的口径是各页用电源符号就近接），但这版写出没有电源
    // 符号库，分页后 GND/VCC 若只用普通 label 就只在本页连通，整网会被拆成每页一段
    // （实测 25 处拆网里最后 2 条就是它们）。所以这里把电源网也当端口：子页挂
    // hierarchical_label，根图纸靠 global_label 把它们接回同一个网。
    const powerPorts = page.nets.filter(
      (name) => isPowerNet(name) && model.powerNets?.[name] === undefined,
    );
    const ports = Array.from(new Set([...(planned.pagePorts[page.name] ?? []), ...powerPorts]));
    // 这一页来自哪个块：切页只改页名，块的设计意图要跟着页走，不能退化成硬编码词表。
    const block = blocks.find((item) => item.parts.some((part) => page.parts.includes(part.ref)));
    const intent = (block?.description ?? "").trim();
    return {
      name: page.name,
      title: englishBlockName(block?.name ?? page.name),
      description: intent,
      notes: wrapBlockNotes(intent),
      file: model.projectName + "_p" + String(index + 1) + ".kicad_sch",
      partRefs: page.parts,
      netNames: page.nets,
      ports,
    };
  });
}

/**
 * 多页写出：每页一张子图，另写一张挂这些子页的根图纸。
 *
 * 子页各自渲染（框架、标题、器件都在页内）；根图纸只有 sheet 块与端口——层次结构属于
 * 工程结构，不是画图，所以根图纸由 pages.ts 拼文本，子页才交给 builder。
 */
async function emitPaged(model: EmitModel, options: EmitOptions): Promise<EmitResult> {
  const plans = planPagedSheets(model, model.pagination?.maxPartsPerPage);
  if (plans.length === 0) throw new Error("分页结果为空：没有功能块可分");

  const paper: EmitPaper = model.paper ?? options.paper ?? (model.parts.length > 40 ? "A3" : "A4");
  // 计划与单页走同一入口；这里也必须过 reuseDesignPlan，否则子页重跑会把总计划改成单页口径。
  const designPlanPath = prepareDesignPlan(await loadUpstreamBuilder(), model, options).path;

  // 端口名里的层级分隔符先换掉，各页与根图纸用同一张表，跨页才连得上。
  const portLabels: Record<string, string> = {};
  const usedPortTexts = new Set<string>();
  for (const name of model.ports ?? []) {
    const base = portLabelText(name);
    let text = base;
    let suffix = 2;
    while (usedPortTexts.has(text)) {
      text = base + "_" + String(suffix);
      suffix += 1;
    }
    usedPortTexts.add(text);
    portLabels[name] = text;
  }

  let placedTotal = 0;
  let skippedTotal = 0;
  let labelsTotal = 0;
  let powerTotal = 0;
  const skips: EmitSkip[] = [];
  const warnings: string[] = [];
  const pages: EmitPageInfo[] = [];
  let projectText = "";

  for (const [index, plan] of plans.entries()) {
    const owned = new Set(plan.partRefs);
    const names = new Set(plan.netNames);
    const pageModel: EmitModel = {
      ...model,
      // 器件自带的 block 字段先摘掉：它写的是中文块名，留着的话 groupBlocks 会按它再分一次块
      // （一页又变回多框），也拿不到下面那个英文模块名当图框标题。
      parts: model.parts
        .filter((part) => owned.has(part.ref))
        .map((part) => {
          const { block: _block, ...rest } = part;
          return rest;
        }),
      nets: model.nets.filter((net) => names.has(net.name)),
      // 每页两条文字：图框标题 = 英文模块名，说明 = 块的设计意图（折行后）。都不再由词表硬编码。
      blocks: [{ name: plan.title, description: plan.notes, parts: plan.partRefs }],
      ports: plan.ports,
      portLabels,
    };
    // 子页自己不再分页：再拆一次会把「一页」拆成「一页的页」，递归也不会收敛。
    delete (pageModel as { pagination?: EmitPagination }).pagination;

    const result = await emitSchematic(pageModel, {
      ...options,
      designPlanPath,
      reuseDesignPlan: true,
      sheetFile: plan.file,
      writeProject: false,
      emitPowerFlags: index === 0,
      uuidSeed: model.projectName + "#p" + String(index + 1),
    });
    placedTotal += result.stats.placed;
    skippedTotal += result.stats.skipped;
    labelsTotal += result.stats.labels;
    powerTotal += result.stats.powerSymbols;
    skips.push(...result.skips);
    warnings.push(...result.warnings);
    if (index === 0) projectText = result.project;
    pages.push({
      name: plan.name,
      file: plan.file,
      parts: plan.partRefs.length,
      nets: plan.netNames.length,
      ports: plan.ports,
    });
  }

  const pageSpecs: PageSpec[] = plans.map((plan) => ({
    name: plan.name,
    // 根图纸的 sheet 说明也用设计意图：子页框里画的是折行版，这里要回单行原文。
    description: plan.description,
    file: plan.file,
    ports: plan.ports.map((name) => ({ name: portLabel(name, portLabels), direction: "bidirectional" as const })),
  }));
  const rootText = buildRootSheet({ projectName: model.projectName, paper, pages: pageSpecs });
  const schematicPath = join(options.outDir, model.projectName + ".kicad_sch");
  const projectPath = join(options.outDir, model.projectName + ".kicad_pro");
  writeFileSync(schematicPath, rootText, "utf8");
  writeFileSync(projectPath, projectText, "utf8");
  warnings.push("已分 " + String(pages.length) + " 页：根图纸 " + model.projectName + ".kicad_sch，子页按 Sheetfile 引用（端口 " + String(pages.reduce((sum, page) => sum + page.ports.length, 0)) + "）");

  return {
    schematicPath,
    projectPath,
    designPlanPath,
    schematic: rootText,
    project: projectText,
    stats: {
      parts: model.parts.length,
      placed: placedTotal,
      skipped: skippedTotal,
      blocks: plans.length,
      nets: model.nets.length,
      labels: labelsTotal,
      powerSymbols: powerTotal,
    },
    skips,
    warnings,
    pages,
  };
}

