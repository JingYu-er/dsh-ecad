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
import { englishBlockName } from "./block-names.js";
import { snapUp, symbolExtent } from "./symbol-extent.js";
import { pageFileBase, uniquePageFile } from "./page-files.js";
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
/** 标签带：引脚外侧挂网名的横向空间（每一侧）。最长网名 8 个字符约 13mm。 */
const LABEL_BAND = 15.24;
/** 器件在格子里的上下留白：位号与值画在符号上方，太贴会压到上一排。 */
const ROW_PAD = 10.16;
/** 栅格对齐（不依赖 builder 的 snapGrid：选纸时 builder 还没加载）。 */
/**
 * 引脚在符号哪一侧：按符号实测占位比归一化距离，取更大的那一维。
 *
 * 量不到尺寸时退回只比 x（老口径），宁可判粗也不编一个尺寸出来。
 */
function pinSide(
  absolute: readonly [number, number],
  origin: readonly [number, number],
  size: { width: number; height: number } | null,
): "left" | "right" | "top" | "bottom" {
  if (size === null) return absolute[0] >= origin[0] ? "right" : "left";
  const halfW = Math.max(size.width / 2, 0.01);
  const halfH = Math.max(size.height / 2, 0.01);
  const nx = Math.abs(absolute[0] - origin[0]) / halfW;
  const ny = Math.abs(absolute[1] - origin[1]) / halfH;
  if (ny > nx) return absolute[1] < origin[1] ? "top" : "bottom";
  return absolute[0] >= origin[0] ? "right" : "left";
}

/**
 * 把大符号的位号与值挪到本体正上方，并右对齐到本体右沿。
 *
 * 为什么必须挪：写图器默认把位号与值放在符号右侧中部，48 脚 MCU 的值正好压到
 * PA13/PA14 的 SWDIO/SWCLK 标签上（对照华秋目视核对时抓到）。只挪「高过 30mm」的符号，
 * 小件（电容电阻）默认位置本来就在空白处，动了反而更乱。
 *
 * 只改坐标、不加 (hide yes)：验收判据 4/5 明确把隐藏的 Reference/Value 记为不合格，
 * 图上的值也不该为了好看而消失。右对齐是为了让长型号（STM32F103C8T6）朝左伸，
 * 避开本体右沿那一列标签。
 */
function relocateFields(
  schematic: string,
  moves: ReadonlyMap<string, readonly [number, number]>,
): string {
  if (moves.size === 0) return schematic;
  const lines = schematic.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    let line = lines[index] ?? "";
    for (const [ref, at] of moves) {
      const refTag = '(property "Reference" "' + ref + '" ';
      if (!line.includes(refTag)) continue;
      const refAt = line.indexOf("(at ", line.indexOf(refTag));
      if (refAt < 0) continue;
      const refEnd = line.indexOf(")", refAt);
      // 本体顶边上是 VBAT/VDD/VDDA 那一串脚与它们的电源符号，位号/值放上去必压。
      // 改成放在本体右侧的空带里，并左对齐——文字只会往右长，不会回压引脚标签。
      line = line.slice(0, refAt) + "(at " + at[0] + " " + at[1] + " 0)" + line.slice(refEnd + 1);
      const valueIndex = line.indexOf('(property "Value"');
      if (valueIndex < 0) break;
      const valueAt = line.indexOf("(at ", valueIndex);
      const valueEnd = line.indexOf(")", valueAt);
      line =
        line.slice(0, valueAt) +
        "(at " + at[0] + " " + (at[1] + 2.54) + " 0)" +
        line.slice(valueEnd + 1);
      line = line
        .replace("(effects (font (size 1.27 1.27))))", "(effects (font (size 1.27 1.27)) (justify left)))")
        .replace("(effects (font (size 1.27 1.27))) (property", "(effects (font (size 1.27 1.27)) (justify left)) (property");
      break;
    }
    lines[index] = line;
  }
  return lines.join("\n");
}
function snapGridValue(value: number): number {
  return Math.round(value / GRID_MM) * GRID_MM;
}
/**
 * 修正 180° / 270° 层次标签的对齐方向。
 *
 * 为什么要在写盘前改一遍：builder 的 hierarchicalLabel 无论角度都写 (justify left bottom)，
 * 而 KiCad 是把 justify 放在旋转后的局部坐标系里解释的 —— 180° 配 left 会让文字朝右长回去，
 * 正好压在本体引脚名上（MCU 页 PB/PA 那两列就是这么糊的）。普通 label 有角度分支、没问题，
 * 只有层次标签踩这个坑；这里只改 justify 记号，坐标一个不动。
 */
function fixHierLabelJustify(schematic: string): string {
  return schematic
    .split("\n")
    .map((line) => {
      if (!line.startsWith("(hierarchical_label ")) return line;
      const rotated = / \(at [^)]* (?:180|270)\) /.test(line);
      return rotated ? line.replace("(justify left bottom)", "(justify right bottom)") : line;
    })
    .join("\n");
}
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
  /**
   * 未用但留了接线位：单端点也画，标签写网络名（PA0_SPARE 这种）。
   *
   * 差别只在图形：noConnect 是叉，spare 是引线加标签；两者都不参与跨页端口，
   * 因为备用脚没有对端，做成层次标签会在根图纸上多出一排没有去向的端口。
   */
  readonly spare?: boolean;
}

export interface EmitBlock {
  readonly name: string;
  /** 一行说明，会画在块标题下面；空串就只画标题。 */
  readonly description: string;
  /** 主器件型号（S293）：只进子页文件名；不写就只写模块名，型号不从 BOM 猜。 */
  readonly primary?: string;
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
 * 英文模块名的词表搬到了 block-names.ts（S293）：生成子页文件名（page-files.ts）也要用它，
 * 而 emit.ts 已经 import 了 pages.ts，词表留在这里就成环。这里保留同名再导出，调用方不用改。
 */
export { englishBlockName } from "./block-names.js";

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
  /** 一块里最大器件决定的一格宽高（mm），排版按它而不是固定 38.1×25.4。 */
  cellW: number;
  cellH: number;
  /**
   * 每一排的实际高度（mm）。
   *
   * 为什么按排算：MCU 块里最大的是 U1（本体约 66mm），统一用 66+pad 当格高，
   * 前两排也各占 76mm —— 一行小件撑出三行的高度，块在 A3 上竖成一条（对照华秋时抓到）。
   * 每排只按本排最高的器件留，块高从 228mm 掉到约 130mm。
   */
  rowHeights: number[];
  /** 器件区第一排的 y（块内局部坐标）：标题与说明下面。 */
  contentTop: number;
}

/**
 * 块内按连接关系排序：共用网络的器件排在一起。
 *
 * 为什么需要：块内的格子按顺序落位（index → 行/列），源文件里的顺序是「人写模型的顺序」，
 * 于是一只 8MHz 晶振的负载电容可能被排到页子另一头、去耦电容离它服务的 VDD 脚隔着三行。
 * 华秋的图里这些都是贴着主器件画的。这里不看器件类型，只按网络亲密度做一次贪心排序：
 * 先挑邻居最多的一颗当种子（块里通常就是主控），之后每次挑与已排器件连接最密的那颗。
 */
function orderByConnectivity(parts: readonly EmitPart[], nets: readonly EmitNet[]): EmitPart[] {
  const byRef = new Map(parts.map((part) => [part.ref, part]));
  const weight = new Map<string, Map<string, number>>();
  const link = (a: string, b: string): void => {
    let row = weight.get(a);
    if (row === undefined) {
      row = new Map();
      weight.set(a, row);
    }
    row.set(b, (row.get(b) ?? 0) + 1);
  };
  for (const net of nets) {
    const refs = Array.from(new Set(net.pins.map((pin) => pin.split(".")[0] ?? "").filter((ref) => byRef.has(ref))));
    for (let i = 0; i < refs.length; i += 1) {
      for (let j = i + 1; j < refs.length; j += 1) {
        link(refs[i]!, refs[j]!);
        link(refs[j]!, refs[i]!);
      }
    }
  }
  const remaining = parts.slice().sort((left, right) => compareRef(left.ref, right.ref));
  const out: EmitPart[] = [];
  const placed = new Set<string>();
  let seed = remaining[0]!;
  for (const part of remaining) {
    const degree = weight.get(part.ref)?.size ?? 0;
    const bestDegree = weight.get(seed.ref)?.size ?? 0;
    if (degree > bestDegree) seed = part;
  }
  out.push(seed);
  placed.add(seed.ref);
  while (out.length < remaining.length) {
    let pick: EmitPart | undefined;
    let pickScore = -1;
    let pickDegree = -1;
    for (const part of remaining) {
      if (placed.has(part.ref)) continue;
      const row = weight.get(part.ref);
      let score = 0;
      if (row !== undefined) {
        for (const ref of placed) score += row.get(ref) ?? 0;
      }
      const degree = row?.size ?? 0;
      if (score > pickScore || (score === pickScore && degree > pickDegree)) {
        pick = part;
        pickScore = score;
        pickDegree = degree;
      }
    }
    if (pick === undefined) break;
    out.push(pick);
    placed.add(pick.ref);
  }
  return out;
}

/** 器件归块：声明过的块保持模型里的顺序，没声明的块按出现顺序追加。 */
function groupBlocks(
  model: EmitModel,
  paper: EmitPaper,
  measure?: (part: EmitPart) => { readonly width: number; readonly height: number } | null,
): BlockPlan[] {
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
    const parts = orderByConnectivity(members.get(name) ?? [], model.nets);
    if (parts.length === 0) continue;
    // 格子按块里最大的那颗符号留：48 脚 MCU 本体约 61mm 高，固定 25.4 的格子必然压到下一排。
    const extents = parts.map((part) => measure?.(part) ?? null);
    const widest = extents.reduce((max, item) => Math.max(max, item === null ? 0 : item.width), 0);
    const tallest = extents.reduce((max, item) => Math.max(max, item === null ? 0 : item.height), 0);
    const cellW = snapUp(Math.max(CELL_W, widest + LABEL_BAND * 2), GRID_MM);
    const cellH = snapUp(Math.max(CELL_H, tallest + ROW_PAD), GRID_MM);
    const fitCols = Math.max(1, Math.min(maxCols, Math.floor((paperWidth - 40 - MARGIN * 2) / cellW)));
    const cols = Math.min(fitCols, parts.length <= 2 ? 1 : parts.length <= 6 ? 2 : parts.length <= 12 ? 3 : MAX_COLS);
    const rows = Math.ceil(parts.length / cols);
    const description = (descriptions.get(name) ?? "").trim() || BLOCK_DESCRIPTION[name] || "";
    const noteLines = description === "" ? 0 : description.split("\n").length;
    // 说明画在框内左上角（标题下面）：器件区必须整体下移，否则第一排压在说明文字上。
    // 早先只在「说明末行越过最下排」时才加高，框确实变高了，器件却没挪，文字照样叠在器件上。
    const noteHeight =
      noteLines === 0 ? 0 : snapUp(NOTE_TITLE_OFFSET + NOTE_LINE_HEIGHT * noteLines + NOTE_FRAME_ROOM, GRID_MM);
    const contentTop = HEADER + MARGIN + noteHeight;
    const box = boxes.get(name);
    // 框给了就按框排：列数由框宽定、行数由器件数定，说明放不下时块只会变高（不会挤器件）。
    // 框窄到一列都放不下也照给的宽度画：版面是作者定的，溢出交给 packBlocks 的 overflow 报。
    const boxCols = box === undefined ? cols : Math.max(1, Math.min(MAX_COLS, Math.floor((box.size[0] - MARGIN * 2) / cellW)));
    const boxRows = box === undefined ? rows : Math.ceil(parts.length / boxCols);
    const rowHeights: number[] = [];
    for (let row = 0; row < rows; row += 1) {
      let tallestInRow = 0;
      for (let column = 0; column < cols; column += 1) {
        const part = parts[row * cols + column];
        if (part === undefined) continue;
        const item = extents[parts.indexOf(part)];
        tallestInRow = Math.max(tallestInRow, item === null || item === undefined ? 0 : item.height);
      }
      rowHeights.push(snapUp(Math.max(CELL_H, tallestInRow + ROW_PAD), GRID_MM));
    }
    const rowsHeight = rowHeights.reduce((sum, value) => sum + value, 0);
    const naturalHeight = contentTop + rowsHeight + MARGIN;
    const boxHeight =
      box === undefined ? naturalHeight : Math.max(box.size[1], contentTop + boxRows * cellH + MARGIN);
    plans.push({
      name,
      description,
      parts,
      cols: box === undefined ? cols : boxCols,
      rows: box === undefined ? rows : boxRows,
      size: box === undefined ? [MARGIN * 2 + cols * cellW, naturalHeight] : [box.size[0], boxHeight],
      origin: box === undefined ? [0, 0] : [box.origin[0], box.origin[1]],
      fixed: box !== undefined,
      cellW,
      cellH,
      rowHeights,
      contentTop,
    });
  }
  return plans;
}

/**
 * 单块成页时把器件铺开占满版心。
 *
 * 六个小器件挤在 96×118 的框里、纸面大片留白（与华秋对照 fill 33% 对 70%），
 * 原因不是格子小，而是格子只按符号本身算、从不参考纸有多大。这里只放大格子间距
 * （符号与连线不动），最宽放大到自然格的两倍，避免摊得过散。
 */
function expandSoleBlock(plan: BlockPlan, paper: EmitPaper): void {
  const size = PAPER_SIZE[paper] ?? PAPER_SIZE.A4 ?? [297, 210];
  const usableW = (size[0] ?? 297) - MARGIN * 2;
  // 右下角还有 KiCad 图签：占了大约 110×45，按 60 留，否则框会压到图签上。
  const usableH = (size[1] ?? 210) - MARGIN * 2 - 60;
  const targetW = usableW * 0.62;
  const targetH = usableH * 0.5;
  // 先挑栅格形状：同一张纸里，横排多一些往往比竖着一长条更接近人手画的样子
  // （S294：MCU 页 3 行竖排要 248mm，A3 装不下；改成 3 列 2 行只占 172mm，正好落进 A3）。
  const natural = { width: plan.cellW, height: plan.cellH };
  let cols = Math.max(1, plan.cols);
  let rows = Math.max(1, Math.ceil(plan.parts.length / cols));
  for (let candidate = 1; candidate <= Math.max(1, plan.parts.length); candidate += 1) {
    const candidateRows = Math.max(1, Math.ceil(plan.parts.length / candidate));
    const width = MARGIN * 2 + candidate * natural.width;
    const height = plan.contentTop + candidateRows * natural.height + MARGIN;
    if (width <= (size[0] ?? 297) - MARGIN && height <= (size[1] ?? 210) - MARGIN) {
      cols = candidate;
      rows = candidateRows;
    }
  }
  plan.cols = cols as BlockPlan["cols"];
  plan.rows = rows;
  plan.cellW = snapUp(Math.min(plan.cellW * 2, Math.max(plan.cellW, targetW / cols)), GRID_MM);
  plan.cellH = snapUp(Math.min(plan.cellH * 2, Math.max(plan.cellH, targetH / rows)), GRID_MM);
  // 放大后必须还装得进这张纸：装不下就把格子从下方收回来（宁可留白，也不要撑成更大的纸）。
  const floor = (value: number): number => Math.floor(value / GRID_MM) * GRID_MM;
  const roomH = usableH - plan.contentTop - MARGIN;
  if (rows * plan.cellH > roomH) plan.cellH = Math.max(natural.height, floor(roomH / rows));
  // 宽度口径：块本身已经含左右边距，版心可用宽度就是 usableW，别再减一次。
  const roomW = usableW - MARGIN * 2;
  if (cols * plan.cellW > roomW) plan.cellW = Math.min(plan.cellW, Math.max(natural.width, floor(roomW / cols)));
  plan.size = [MARGIN * 2 + cols * plan.cellW, plan.contentTop + rows * plan.cellH + MARGIN];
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
  // 居中：早先所有块都从 (10,10) 起排，A3 上只占左上角，人看图会以为没画完。
  // 有模型指定位置的块时不挪：那张版面是作者定的，居中会把它们从指定落点搬走。
  if (!plans.some((plan) => plan.fixed) && occupied.length > 0) {
    const minX = Math.min(...occupied.map((rect) => rect.x1));
    const minY = Math.min(...occupied.map((rect) => rect.y1));
    const maxX = Math.max(...occupied.map((rect) => rect.x2));
    const maxY = Math.max(...occupied.map((rect) => rect.y2));
    const dx = snapGridValue(((size[0] ?? 297) - (maxX - minX)) / 2 - minX);
    const dy = snapGridValue(((size[1] ?? 210) - (maxY - minY)) / 2 - minY);
    for (const plan of plans) plan.origin = [plan.origin[0] + dx, plan.origin[1] + dy];
  }
  return { plans, overflow };
}

/**
 * 纸张按内容选：能装进 A4 就不升 A3。
 *
 * 早先按器件数一刀切（>40 件给 A3），27 件的工程也被塞进 A3，而块只占左上角一小块。
 * 现在逐档试装，第一档装得下就用它——尺寸跟着内容走，不跟着件数走。
 */
function choosePaper(
  model: EmitModel,
  measure: (part: EmitPart) => { readonly width: number; readonly height: number } | null,
): EmitPaper {
  const order: EmitPaper[] = ["A4", "A3", "A2"];
  for (const candidate of order) {
    const packed = packBlocks(groupBlocks(model, candidate, measure), candidate);
    if (!packed.overflow) return candidate;
  }
  return "A2";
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

  // 纸张按内容选：先量出每颗符号的实际占位，能放进 A4 就不升 A3。
  const measurePart = (part: EmitPart): { width: number; height: number } | null => {
    const resolution = resolveAnySymbol(part.libId, options);
    if (resolution === null) return null;
    return symbolExtent(resolution.libraryPath, resolution.symbolName, part.angle ?? 0);
  };
  const paper: EmitPaper = model.paper ?? options.paper ?? choosePaper(model, measurePart);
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
    {
      region: UpstreamRegion;
      origin: UpstreamPoint;
      offset: UpstreamPoint;
      /** 符号实测占位（mm），用来判引脚在哪一侧。量不到时按 0 处理，退回只比 x 的老口径。 */
      size: { width: number; height: number } | null;
    }
  >();
  const blockPlans = groupBlocks(model, paper, measurePart);
  // 一页只有一块（分页后的常态）时曾试图「铺满版心」，但放大格子会连带改块尺寸，
  // 三番两次把块推到纸外（POWER 页块顶出图框、MCU 页块宽出纸面）。留白不是错误，
  // 溢出是：所以这里不再放大，块尺寸只由「符号实测占位 + 端口数」决定。
  void expandSoleBlock;

  // PWR_FLAG 也参与装箱。以前是先画完功能块再找空位，A4 上找不到就贴在版心左侧、半个框露在块外；
  // 现在先按「一行一只标志」量出一块，和功能块一起交给 packBlocks，位置由同一套货架规则决定。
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
  // 标志之间不必留一整格：一格 25.4 太高，块会撑到图签上，按 0.6 格排。
  const FLAG_ROW_H = snapGridValue(CELL_H * 0.85);
  // 框里的标题 + 一行说明占掉 10.16，标志从这里往下排，否则第一只压在说明文字上。
  const FLAG_CONTENT_TOP = snapGridValue(HEADER + MARGIN + 10.16);
  const flagPlan: BlockPlan | null = flagNets.length === 0 ? null : {
    name: POWER_FLAG_BLOCK,
    description: "电源输入脚补驱动源",
    parts: [],
    cols: 1,
    rows: flagNets.length,
    size: [
      snap(CELL_W * 0.8),
      snap(FLAG_CONTENT_TOP + flagNets.length * FLAG_ROW_H + MARGIN),
    ],
    origin: [0, 0],
    fixed: false,
    cellW: snap(CELL_W * 0.8),
    cellH: FLAG_ROW_H,
    rowHeights: flagNets.map(() => FLAG_ROW_H),
    contentTop: FLAG_CONTENT_TOP,
  };
  if (flagPlan !== null) blockPlans.push(flagPlan);
  const packed = packBlocks(blockPlans, paper);
  if (packed.overflow) warnings.push("内容宽于 " + paper + " 图框：部分功能块可能压在框外");

  let placed = 0;
  for (const plan of packed.plans) {
    // 电源标志块没有器件，框和符号在下面按 flagNets 单独画（这里画会画成空框）。
    if (plan.name === POWER_FLAG_BLOCK) continue;
    const region = sch.region({
      name: plan.name,
      description: plan.description === "" ? BLOCK_DESCRIPTION[plan.name] ?? "" : plan.description,
      origin: [snap(plan.origin[0]), snap(plan.origin[1])],
      size: [snap(plan.size[0]), snap(plan.size[1])],
    });
    plan.parts.forEach((part, index) => {
      const column = index % plan.cols;
      const row = Math.floor(index / plan.cols);
      // 每排高度不同：y 是本排之前所有排的高度和，不是 row * cellH。
      const rowOffset = plan.rowHeights.slice(0, row).reduce((sum, value) => sum + value, 0);
      // 器件锚点落在格子中心，而不是格子左上角：符号的 at 是本体中心，直接给左上角会让
      // 48 脚 MCU 的半个本体伸到功能框外、盖住块标题（对照华秋时抓到）。
      const cellExtent = measurePart(part);
      const rowHeight = plan.rowHeights[row] ?? plan.cellH;
      const insetX = cellExtent === null ? 0 : Math.max(0, (plan.cellW - cellExtent.width) / 2);
      const insetY = cellExtent === null ? 0 : Math.max(0, (rowHeight - cellExtent.height) / 2);
      // 再补上半个本体：符号的 at 是本体中心，要让「本体左上角」落在格子内 inset 处。
      const halfW = cellExtent === null ? 0 : cellExtent.width / 2;
      const halfH = cellExtent === null ? 0 : cellExtent.height / 2;
      const local: UpstreamPoint = [
        snap(MARGIN + column * plan.cellW + insetX + halfW),
        snap(plan.contentTop + rowOffset + insetY + halfH),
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
        size: measurePart(part),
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
    size: { width: number; height: number } | null;
    left: PinSlot[];
    right: PinSlot[];
    /** 顶部/底部的引脚：引线竖着拉、标签竖排，否则会被当成左右脚横拉进符号本体。 */
    top: PinSlot[];
    bottom: PinSlot[];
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
          size: placedPart.size,
          left: [],
          right: [],
          top: [],
          bottom: [],
        };
        byRef.set(split.ref, entry);
      }
      // region.pin() 给的是局部坐标，origin 是绝对坐标；必须先换算到同一空间再判左右。
      // 混着比会把「右侧引脚」全判成左侧，引出线横穿符号本体、和对面引线重叠成同一网络。
      const absolute = placedPart.region.at(point);
      const direction = pinSide(absolute, placedPart.origin, placedPart.size);
      const side =
        direction === "top"
          ? entry.top
          : direction === "bottom"
            ? entry.bottom
            : direction === "right"
              ? entry.right
              : entry.left;
      side.push({ pin: split.pin, net: net.name, local: point, absolute });
    }
  }

  /** 与 builder 同一套口径：标签文字压在导线上需要的长度 = 字数 × 栅格 + 边距。 */
  const labelTextSpan = (net: string): number => Array.from(net).length * 1.27 + 2.54;
  const allSlots = [...byRef.values()].flatMap((entry) => [
    ...entry.left,
    ...entry.right,
    ...entry.top,
    ...entry.bottom,
  ]);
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

  /** 上下两排脚的引线：判据同左右，只是把 x 换成 y。 */
  const verticalLeadFor = (slot: PinSlot, direction: "top" | "bottom", origin: UpstreamPoint): number => {
    const sign = direction === "top" ? -1 : 1;
    const halfCell = snap(CELL_H / 2 - MIN_PITCH);
    let room =
      direction === "top"
        ? slot.absolute[1] - (origin[1] - halfCell)
        : origin[1] + halfCell - slot.absolute[1];
    for (const other of allSlots) {
      if (other === slot) continue;
      if (Math.abs(other.absolute[0] - slot.absolute[0]) > 1e-6) continue;
      const delta = (other.absolute[1] - slot.absolute[1]) * sign;
      if (delta <= 0) continue;
      room = Math.min(room, delta - MIN_PITCH);
    }
    const desired = Math.max(LABEL_LEN, labelTextSpan(slot.net));
    return Math.max(0, snap(Math.min(desired, room)));
  };

  let labels = 0;
  const portNets = new Set(model.ports ?? []);

  /**
   * 簇内直连：同一个功能块里只有两只脚的网络，直接拉一根导线。
   *
   * 只做「同块 + 两只脚 + 同侧」这一小类，是因为这三条约束能保证路径落在器件外侧的空带里：
   * 同侧时竖通道取在两只脚外侧的最大 x（再外扩），横段只走各自那一排的 y，永远不会碰到
   * 任何引脚端点。点到点重合会被 KiCad 当成 T 接，把两个网络焊成一个 —— 这类错误网表
   * 对账查不出来（端点数还对），所以宁可少画。其余情况仍回落到「引线 + 标签」。
   */
  const routedPins = new Set<string>();
  const pinKey = (ref: string, pin: string): string => ref + "." + pin;
  {
    type PinSide = "left" | "right" | "top" | "bottom";
    /** 引脚朝外的单位向量：直连的第一段必须顺着它走，否则线从本体里穿出来。 */
    const outward: Record<PinSide, UpstreamPoint> = {
      left: [-1, 0],
      right: [1, 0],
      top: [0, -1],
      bottom: [0, 1],
    };
    const horizontalSide = (side: PinSide): boolean => side === "left" || side === "right";
    const byNet = new Map<string, { ref: string; slot: PinSlot; side: PinSide; entry: SideEntry }[]>();
    for (const [ref, entry] of byRef) {
      for (const side of ["left", "right", "top", "bottom"] as const) {
        for (const slot of entry[side]) {
          if (portNets.has(slot.net)) continue;
          const list = byNet.get(slot.net) ?? [];
          list.push({ ref, slot, side, entry });
          byNet.set(slot.net, list);
        }
      }
    }
    /** 电源网走电源符号，拉直线反而绕；这里用与后面 DEFAULT_POWER_LIB 同一套名字口径。 */
    const isPowerNet = (name: string): boolean =>
      /^(?:[AD]?GND\w*|EARTH\w*|VSS\w*|\+\d+V\d*|\d+V\d*|VCC\w*|VDD\w*|VBUS|VBAT\w*|VIN|AVDD\w*|DVDD\w*)$/iu.test(name);
    const GAP = 2.54;
    let channels = 0;
    /** 器件本体占位（绝对坐标：中心 + 半宽半高）。导线只许擦边，不许从本体里穿过去。 */
    const bodies: { ref: string; cx: number; cy: number; hw: number; hh: number }[] = [];
    for (const [ref, placed] of placements) {
      if (placed.size === null) continue;
      bodies.push({
        ref,
        cx: placed.origin[0],
        cy: placed.origin[1],
        hw: placed.size.width / 2,
        hh: placed.size.height / 2,
      });
    }
    /** 全页器件的包围盒：只在近处绕不开时才允许沿页面外圈走一刀（见 routeOptions 末段）。 */
    let globalTop = Number.POSITIVE_INFINITY;
    let globalBottom = Number.NEGATIVE_INFINITY;
    let globalLeft = Number.POSITIVE_INFINITY;
    let globalRight = Number.NEGATIVE_INFINITY;
    for (const body of bodies) {
      globalTop = Math.min(globalTop, body.cy - body.hh);
      globalBottom = Math.max(globalBottom, body.cy + body.hh);
      globalLeft = Math.min(globalLeft, body.cx - body.hw);
      globalRight = Math.max(globalRight, body.cx + body.hw);
    }
    /** 只给近距离的簇内连接画线：跨半个页面的导线比网络标签更难读，宁可留标签。 */
    const MAX_ROUTE = 60;
    /** 段与本体矩形是否有开区间重叠；端点正好落在边上的情形不算（引脚就在边上）。 */
    const crossesBody = (from: UpstreamPoint, to: UpstreamPoint, skip: readonly string[]): boolean => {
      const eps = 1e-6;
      const x0 = Math.min(from[0], to[0]);
      const x1 = Math.max(from[0], to[0]);
      const y0 = Math.min(from[1], to[1]);
      const y1 = Math.max(from[1], to[1]);
      for (const body of bodies) {
        if (skip.includes(body.ref)) continue;
        const left = body.cx - body.hw;
        const right = body.cx + body.hw;
        const top = body.cy - body.hh;
        const bottom = body.cy + body.hh;
        if (x0 < right - eps && x1 > left + eps && y0 < bottom - eps && y1 > top + eps) return true;
      }
      return false;
    };
    /** 任何别的引脚端点落在路径上都会被判成 T 接，直接放弃这条网。 */
    const onSegment = (point: UpstreamPoint, from: UpstreamPoint, to: UpstreamPoint): boolean => {
      const eps = 1e-6;
      if (Math.abs(from[0] - to[0]) < eps) {
        if (Math.abs(point[0] - from[0]) > eps) return false;
        const low = Math.min(from[1], to[1]);
        const high = Math.max(from[1], to[1]);
        return point[1] > low + eps && point[1] < high - eps;
      }
      if (Math.abs(from[1] - to[1]) < eps) {
        if (Math.abs(point[1] - from[1]) > eps) return false;
        const low = Math.min(from[0], to[0]);
        const high = Math.max(from[0], to[0]);
        return point[0] > low + eps && point[0] < high - eps;
      }
      return false;
    };
    /** 已画出的导线：不同网的线段不许共线重叠（共线即短接），交叉不受影响。 */
    const drawn: { from: UpstreamPoint; to: UpstreamPoint; net: string }[] = [];
    const overlapsWire = (from: UpstreamPoint, to: UpstreamPoint, net: string): boolean => {
      const eps = 1e-6;
      for (const prev of drawn) {
        if (prev.net === net) continue;
        const vertical = Math.abs(from[0] - to[0]) < eps && Math.abs(prev.from[0] - prev.to[0]) < eps && Math.abs(from[0] - prev.from[0]) < eps;
        const horizontal = Math.abs(from[1] - to[1]) < eps && Math.abs(prev.from[1] - prev.to[1]) < eps && Math.abs(from[1] - prev.from[1]) < eps;
        if (!vertical && !horizontal) continue;
        const a0 = vertical ? Math.min(from[1], to[1]) : Math.min(from[0], to[0]);
        const a1 = vertical ? Math.max(from[1], to[1]) : Math.max(from[0], to[0]);
        const b0 = vertical ? Math.min(prev.from[1], prev.to[1]) : Math.min(prev.from[0], prev.to[0]);
        const b1 = vertical ? Math.max(prev.from[1], prev.to[1]) : Math.max(prev.from[0], prev.to[0]);
        if (Math.min(a1, b1) > Math.max(a0, b0) + eps) return true;
      }
      return false;
    };
    const stubPoint = (point: UpstreamPoint, dir: UpstreamPoint, length: number): UpstreamPoint => [
      snap(point[0] + dir[0] * length),
      snap(point[1] + dir[1] * length),
    ];
    /**
     * 一只脚的候选折线。每一条都先顺着引脚朝外的方向引出一小段（stub），再从 stub 端点拐弯：
     * 否则「就地拐进本体」的 L 形会被本体检查全部拦掉（实测 6 条网 0 条通过）。
     * 同侧走外侧通道、对向走中点，另有上下两侧各偏一档的 Z 形，撞了就试下一档。
     */
    const routeOptions = (
      from: { slot: PinSlot; side: PinSide },
      to: { slot: PinSlot; side: PinSide },
      seed: number,
    ): UpstreamPoint[][] => {
      const a: UpstreamPoint = [from.slot.absolute[0], from.slot.absolute[1]];
      const b: UpstreamPoint = [to.slot.absolute[0], to.slot.absolute[1]];
      const aOut = outward[from.side];
      const bOut = outward[to.side];
      const routes: UpstreamPoint[][] = [];
      for (let step = 0; step < 5; step += 1) {
        const shift = GAP * (1 + step + (seed % 4));
        const aStub = stubPoint(a, aOut, GAP);
        const bStub = stubPoint(b, bOut, GAP);
        // 先给两条「对齐到对方 stub」的 L 形：长度恰好等于曼哈顿距离，
        // 没有多余的横移，是同级里最短也最好读的一条；撞了才退到通道方案。
        routes.push([aStub, [aStub[0], bStub[1]], bStub]);
        routes.push([aStub, [bStub[0], aStub[1]], bStub]);
        if (horizontalSide(from.side) && horizontalSide(to.side)) {
          const direction = from.side === "right" ? 1 : -1;
          const channelX =
            from.side === to.side
              ? direction > 0
                ? Math.max(aStub[0], bStub[0]) + shift
                : Math.min(aStub[0], bStub[0]) - shift
              : snap((aStub[0] + bStub[0]) / 2) + direction * (step === 0 ? 0 : shift);
          routes.push([aStub, [channelX, aStub[1]], [channelX, bStub[1]], bStub]);
        } else if (!horizontalSide(from.side) && !horizontalSide(to.side)) {
          const direction = from.side === "bottom" ? 1 : -1;
          const channelY =
            from.side === to.side
              ? direction > 0
                ? Math.max(aStub[1], bStub[1]) + shift
                : Math.min(aStub[1], bStub[1]) - shift
              : snap((aStub[1] + bStub[1]) / 2) + direction * (step === 0 ? 0 : shift);
          routes.push([aStub, [aStub[0], channelY], [bStub[0], channelY], bStub]);
        } else if (horizontalSide(from.side)) {
          routes.push([aStub, [bStub[0], aStub[1]], bStub]);
          routes.push([aStub, [aStub[0], bStub[1] + shift], [bStub[0], bStub[1] + shift], bStub]);
          routes.push([aStub, [aStub[0], bStub[1] - shift], [bStub[0], bStub[1] - shift], bStub]);
        } else {
          routes.push([aStub, [aStub[0], bStub[1]], bStub]);
          routes.push([aStub, [aStub[0] + shift, aStub[1]], [aStub[0] + shift, bStub[1]], bStub]);
          routes.push([aStub, [aStub[0] - shift, aStub[1]], [aStub[0] - shift, bStub[1]], bStub]);
        }
        // 近处绕不开时，改从器件区上/下（或左/右）外圈兜一刀。
        if (horizontalSide(from.side) || horizontalSide(to.side)) {
          routes.push([aStub, [aStub[0], globalTop - shift], [bStub[0], globalTop - shift], bStub]);
          routes.push([aStub, [aStub[0], globalBottom + shift], [bStub[0], globalBottom + shift], bStub]);
        }
        if (!horizontalSide(from.side) || !horizontalSide(to.side)) {
          routes.push([aStub, [globalLeft - shift, aStub[1]], [globalLeft - shift, bStub[1]], bStub]);
          routes.push([aStub, [globalRight + shift, aStub[1]], [globalRight + shift, bStub[1]], bStub]);
        }
      }
      // 贴「挡路本体的外沿」绕：比页外圈干净得多。引脚端点在体外 GAP 处，故取 2*GAP，
      // 否则横段正好压过另一只脚的端点，被 onSegment 判掉或更糟——判成 T 接把两张网焊在一起。
      const aS = stubPoint(a, aOut, GAP);
      const bS = stubPoint(b, bOut, GAP);
      const clearRows = new Set<number>();
      const clearCols = new Set<number>();
      for (const body of bodies) {
        clearRows.add(snap(body.cy + body.hh + GAP * 2));
        clearRows.add(snap(body.cy - body.hh - GAP * 2));
        clearCols.add(snap(body.cx + body.hw + GAP * 2));
        clearCols.add(snap(body.cx - body.hw - GAP * 2));
      }
      for (const row of clearRows) routes.push([aS, [aS[0], row], [bS[0], row], bS]);
      for (const col of clearCols) routes.push([aS, [col, aS[1]], [col, bS[1]], bS]);
      const lengthOf = (points: UpstreamPoint[]): number => {
        let total = 0;
        let previous: UpstreamPoint = a;
        for (const point of [...points, b]) {
          total += Math.abs(point[0] - previous[0]) + Math.abs(point[1] - previous[1]);
          previous = point;
        }
        return total;
      };
      return routes.sort((left, right) => lengthOf(left) - lengthOf(right));
    };
    for (const [name, list] of byNet) {
      if (list.length < 2) continue;
      if (isPowerNet(name)) continue;
      const first = list[0];
      if (first === undefined) continue;
      // 整条网必须落在同一个功能块里：跨块要走功能框，留给引线 + 标签。
      let sameRegion = true;
      for (const item of list) {
        if (item.entry.region !== first.entry.region) sameRegion = false;
        if (Math.abs(item.entry.offset[0] - first.entry.offset[0]) > 1e-6) sameRegion = false;
        if (Math.abs(item.entry.offset[1] - first.entry.offset[1]) > 1e-6) sameRegion = false;
      }
      if (!sameRegion) continue;
      // 枢纽取本体最大的那只脚（通常就是主控）：分支从芯片身上发出去，读起来就是「芯片引一根线过去」。
      let hub = first;
      for (const item of list) {
        const size = item.entry.size;
        const hubSize = hub.entry.size;
        const area = size === null ? 0 : size.width * size.height;
        const hubArea = hubSize === null ? 0 : hubSize.width * hubSize.height;
        if (area > hubArea) hub = item;
      }
      let branch = 0;
      // 先规划、后落笔：只要有一条分支连不过去，整条网就全部回落到标签。
      // 半画半留会把一条网拆成「无名导线网 + 标签网」两张，端点对账立刻报警（HSE_IN 实测过）。
      const planned: { target: typeof first; corners: UpstreamPoint[] }[] = [];
      let failed = false;
      for (const target of list) {
        if (target === hub) continue;
        if (routedPins.has(pinKey(target.ref, target.slot.pin))) continue;
        const manhattan =
          Math.abs(hub.slot.absolute[0] - target.slot.absolute[0]) + Math.abs(hub.slot.absolute[1] - target.slot.absolute[1]);
        if (manhattan > MAX_ROUTE) {
          failed = true;
          break;
        }
        channels += 1;
        branch += 1;
        const candidates = routeOptions(hub, target, channels + branch);
        let corners: UpstreamPoint[] | null = null;
        for (const route of candidates) {
          const path: UpstreamPoint[] = [];
          let cursorPoint: UpstreamPoint = [hub.slot.absolute[0], hub.slot.absolute[1]];
          for (const corner of route) {
            if (Math.abs(corner[0] - cursorPoint[0]) < 1e-6 && Math.abs(corner[1] - cursorPoint[1]) < 1e-6) continue;
            path.push(corner);
            cursorPoint = corner;
          }
          const targetPoint: UpstreamPoint = [target.slot.absolute[0], target.slot.absolute[1]];
          const segments: [UpstreamPoint, UpstreamPoint][] = [];
          cursorPoint = [hub.slot.absolute[0], hub.slot.absolute[1]];
          for (const point of path) {
            segments.push([cursorPoint, point]);
            cursorPoint = point;
          }
          segments.push([cursorPoint, targetPoint]);
          let blocked = false;
          for (const slot of allSlots) {
            if (slot === hub.slot || slot === target.slot) continue;
            if (segments.some(([from, to]) => onSegment(slot.absolute, from, to))) {
              blocked = true;
              break;
            }
          }
          if (!blocked) {
            for (let index = 0; index < segments.length; index += 1) {
              const segment = segments[index];
              if (segment === undefined) continue;
              const [from, to] = segment;
              // 首尾两段就是引脚自身的引出方向（引脚端点落在符号外框内 2.54mm 处），
              // 拿本体矩形去卡它只会把所有网都判掉；只检查中间段是否穿过器件本体。
              const isPinStub = index === 0 || index === segments.length - 1;
              if (!isPinStub && crossesBody(from, to, [])) {
                blocked = true;
                break;
              }
              if (overlapsWire(from, to, name)) {
                blocked = true;
                break;
              }
            }
          }
          if (blocked) continue;
          // 绕行超过 50% 的线比标签更难读：宁可回落标签，也不画「贴着功能块边框绕一圈」。
          let routeLength = 0;
          let walker: UpstreamPoint = [hub.slot.absolute[0], hub.slot.absolute[1]];
          for (const point of [...path, targetPoint]) {
            routeLength += Math.abs(point[0] - walker[0]) + Math.abs(point[1] - walker[1]);
            walker = point;
          }
          if (routeLength > manhattan * 1.5 + 1e-6) continue;
          path.push(targetPoint);
          corners = path;
          break;
        }
        if (corners === null) {
          failed = true;
          break;
        }
        planned.push({ target, corners });
      }
      if (failed || planned.length === 0) continue;
      const toLocal = (point: UpstreamPoint): UpstreamPoint => [
        snap(point[0] - hub.entry.offset[0]),
        snap(point[1] - hub.entry.offset[1]),
      ];
      for (const plan of planned) {
        const endPoint = plan.corners[plan.corners.length - 1];
        if (endPoint === undefined) continue;
        try {
          hub.entry.region.wire({ reference: hub.ref, pin: hub.slot.pin }, toLocal(endPoint), plan.corners.slice(0, -1).map(toLocal));
          routedPins.add(pinKey(hub.ref, hub.slot.pin));
          routedPins.add(pinKey(plan.target.ref, plan.target.slot.pin));
          const points: UpstreamPoint[] = [[hub.slot.absolute[0], hub.slot.absolute[1]], ...plan.corners];
          for (let index = 1; index < points.length; index += 1) {
            const from = points[index - 1];
            const to = points[index];
            if (from === undefined || to === undefined) continue;
            drawn.push({ from, to, net: name });
          }
        } catch (error) {
          warnings.push(name + " 的簇内直连画不出来，回落到标签：" + messageOf(error));
        }
      }
      // 画了导线也要保留一个网络标签：否则网表里只剩 Net-(U1-PD0) 这种自动名，
      // 「每个声明网络在网表里网名 + 端点集合完全一致」的判据也会失败。
      // 标签取最长横段的中点、文字水平：竖线上的标签会骑在导线上，看起来像线穿过了字。
      const hubStart: UpstreamPoint = [hub.slot.absolute[0], hub.slot.absolute[1]];
      const walkPoints: UpstreamPoint[] = [hubStart, ...(planned[0]?.corners ?? [])];
      let labelPoint: UpstreamPoint | undefined;
      let labelAngle: 0 | 90 = 0;
      let labelBest = Number.NEGATIVE_INFINITY;
      for (let index = 1; index < walkPoints.length; index += 1) {
        const from = walkPoints[index - 1];
        const to = walkPoints[index];
        if (from === undefined || to === undefined) continue;
        const horizontal = Math.abs(from[1] - to[1]) < 1e-6;
        const vertical = Math.abs(from[0] - to[0]) < 1e-6;
        if (!horizontal && !vertical) continue;
        const span = Math.abs(to[0] - from[0]) + Math.abs(to[1] - from[1]);
        const score = horizontal ? span + 1000 : span;
        if (score > labelBest) {
          labelBest = score;
          labelPoint = [snap((from[0] + to[0]) / 2), snap((from[1] + to[1]) / 2)];
          labelAngle = horizontal ? 0 : 90;
        }
      }
      if (labelPoint !== undefined) {
        try {
          hub.entry.region.label(name, toLocal(labelPoint), labelAngle);
          labels += 1;
        } catch (error) {
          warnings.push(name + " 的网络标签放不下：" + messageOf(error));
        }
      }
    }
  }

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
      /**
       * 标签角度必须朝外：左侧 180（文字锚在导线末端、向左展开），右侧 0。
       *
       * 为什么不能省：不写角度时 KiCad 默认 0（文字向右长），左侧端口脚的名字会
       * 从导线末端直接长回符号本体里，跟引脚名、引脚号糊成一团 —— 这正是 MCU 页
       * 那一列 PB/PA 脚看起来"标签压引脚"的实际原因，不是引线太短。
       */
      const labelAngle = direction === "left" ? 180 : 0;
      const emitPin = (slot: PinSlot): void => {
        if (routedPins.has(pinKey(ref, slot.pin))) return;
        const isPort = portNets.has(slot.net);
        try {
          const lead = leadLengthFor(slot, direction, entry.origin);
          if (lead <= 0) {
            if (isPort) entry.region.hierarchicalLabel(portLabel(slot.net, model.portLabels), slot.local, labelAngle);
            else entry.region.label(slot.net, slot.local, labelAngle);
            labels += 1;
            return;
          }
          const end: UpstreamPoint = [snap(slot.local[0] + sign * lead), slot.local[1]];
          entry.region.wire({ reference: ref, pin: slot.pin }, end);
          if (isPort) entry.region.hierarchicalLabel(portLabel(slot.net, model.portLabels), end, labelAngle);
          else entry.region.label(slot.net, end, labelAngle);
          labels += 1;
        } catch (inner) {
          warnings.push(ref + "." + slot.pin + " 逐脚兜底也失败：" + messageOf(inner));
        }
      };
      const activePins = pins.filter((slot) => !routedPins.has(pinKey(ref, slot.pin)));
      const batchPins = activePins.filter((slot) => !portNets.has(slot.net));
      const portPins = activePins.filter((slot) => portNets.has(slot.net));
      if (activePins.length === 0) continue;
      // 成组挂标签要求同一侧共用一条基线，所以长度取整侧最紧的那只脚——不能像原来那样
      // 取最宽网名，否则一只脚的宽网名会把整侧引线一起拉长，伸到相邻器件头上。
      const sharedLead = Math.min(...activePins.map((slot) => leadLengthFor(slot, direction, entry.origin)));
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
            // 标签放导线外侧成列：压在导线上时会和引脚号、引脚名挤在同一小段里。
            textPosition: "outside",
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
      for (const slot of activePins) emitPin(slot);
    }
  }

  /**
   * 顶部/底部的引脚单独走一条竖线。
   *
   * 为什么要分出来：side 只比 x 时，画在符号正上方的 VBAT/VDD/VDDA 会被当成右侧脚，
   * 引出线横着拉进符号本体，一排 +3V3 标签糊在一起（S294 对照华秋时抓到）。
   * 竖排标签角度：向上 270、向下 90，与 KiCad 自己的排法一致。
   */
  for (const [ref, entry] of byRef) {
    for (const direction of ["top", "bottom"] as const) {
      const pins = entry[direction];
      if (pins.length === 0) continue;
      const sign = direction === "top" ? -1 : 1;
      const labelAngle = direction === "top" ? 270 : 90;
      // 同一排相邻脚共用一条基线时，电源符号的文字会左右相撞（MCU 顶部 5 只 +3V3 就是这样）：
      // 按序号把引线长短错开一格，符号就分两层，仍然各接各的网。
      const stagger = (index: number): number => (index % 2 === 0 ? 0 : snap(CELL_H * 0.3));
      for (const [index, slot] of pins.entries()) {
        if (routedPins.has(pinKey(ref, slot.pin))) continue;
        const isPort = portNets.has(slot.net);
        try {
          const lead = verticalLeadFor(slot, direction, entry.origin) + stagger(index);
          const end: UpstreamPoint = [slot.local[0], snap(slot.local[1] + sign * lead)];
          if (lead > 0) entry.region.wire({ reference: ref, pin: slot.pin }, end);
          const at = lead > 0 ? end : slot.local;
          if (isPort) entry.region.hierarchicalLabel(portLabel(slot.net, model.portLabels), at, labelAngle);
          else entry.region.label(slot.net, at, labelAngle);
          labels += 1;
        } catch (inner) {
          warnings.push(ref + "." + slot.pin + " 上下脚挂标签失败：" + messageOf(inner));
        }
      }
    }
  }


  let powerSymbols = 0;
  /**
   * 电源网 → 官方电源符号。没写 powerNets 的工程也要走这条路：
   * 方框全局标签（+3V3/GND 一排）在密排引脚上会和引脚名、引脚号糊住，
   * 官方电源符号是零长引脚 + 竖排文字，天然不占横向空间，这是华秋图的画法。
   * 只认这几个常见名，名字对不上就保持标签，绝不猜。
   */
  const DEFAULT_POWER_LIB: Readonly<Record<string, string>> = {
    "+3V3": "power:+3V3",
    "3V3": "power:+3V3",
    "+5V": "power:+5V",
    "5V": "power:+5V",
    "GND": "power:GND",
    VCC: "power:VCC",
    VDD: "power:VDD",
    VBUS: "power:VBUS",
    VBAT: "power:VBAT",
  };
  const explicitPowerNets = model.powerNets ?? {};
  // 电源符号和 PWR_FLAG 同一个库（power.kicad_sym），能解析出 PWR_FLAG 就一定能拿到这个路径。
  const powerLibraryPath = options.powerLibraryPath ?? resolveAnySymbol("power:GND", options)?.libraryPath;
  const nets: Record<string, string> = {};
  for (const net of model.nets) {
    const libId = explicitPowerNets[net.name] ?? DEFAULT_POWER_LIB[net.name.trim()];
    if (libId === undefined || nets[net.name] !== undefined) continue;
    if (resolveAnySymbol(libId, options) === null) {
      warnings.push(net.name + " 想换电源符号 " + libId + "，但符号库缺这个符号，保留标签");
      continue;
    }
    nets[net.name] = libId;
  }
  if (powerLibraryPath !== undefined && Object.keys(nets).length > 0) {
    try {
      const planned = sch.planPowerPlacements({
        libraryPath: powerLibraryPath,
        nets,
        clearanceMm: MIN_PITCH,
        // builder 的硬上限是 10.16mm：超过直接抛 "maxMoveMm must be between 0 and 10.16"。
        maxMoveMm: 10.16,
      });
      const replaced = sch.replacePowerLabels({
        libraryPath: powerLibraryPath,
        nets,
        placements: planned.placements,
      });
      powerSymbols = replaced.length;
    } catch (error) {
      warnings.push("电源标签未能换成电源符号（保留标签）：" + messageOf(error));
    }
  }

  // PWR_FLAG：给被声明的电源网络补一个驱动源符号（位置由 packBlocks 给的 flagPlan 决定）。
  if (flagNets.length > 0 && flagPlan !== null) {
    const flagSymbol = resolveAnySymbol("power:PWR_FLAG", options);
    if (flagSymbol === null) {
      warnings.push("电源标志未画：符号库缺 power:PWR_FLAG（" + flagNets.join("、") + "）");
    } else {
      const flagRegion = sch.region({
        name: POWER_FLAG_BLOCK,
        description: flagPlan.description,
        origin: [snap(flagPlan.origin[0]), snap(flagPlan.origin[1])],
        size: [snap(flagPlan.size[0]), snap(flagPlan.size[1])],
      });
      flagNets.forEach((net, index) => {
        const local: UpstreamPoint = [snap(MARGIN), snap(flagPlan.contentTop + index * flagPlan.cellH)];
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
  // 大符号的位号/值挪到本体上方：默认位置会压在引脚标签上（见 relocateFields）。
  const fieldMoves = new Map<string, readonly [number, number]>();
  for (const [ref, placed] of placements) {
    const size = placed.size;
    if (size === null || size.height < 30) continue;
    fieldMoves.set(ref, [
      snap(placed.origin[0] + size.width / 2 + 3.81),
      snap(placed.origin[1] - size.height / 2 - 5.08),
    ]);
  }
  const texts = stableUuids(
    [relocateFields(fixHierLabelJustify(rendered.schematic), fieldMoves), rendered.project],
    options.uuidSeed ?? model.projectName,
  );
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
  // 主器件型号只用于子页文件名；BlockPlan 里没有它，从模型声明里按块名取一次。
  const primaryOf = new Map<string, string>();
  for (const item of model.blocks) {
    const primary = item.primary?.trim() ?? "";
    if (primary !== "") primaryOf.set(item.name, primary);
  }
  const usedFiles = new Set<string>();
  return planned.pages.map((page) => {
    // 电源网不当端口：电源符号（power:+3V3 / +5V / GND）按名字全局连通，子页各接各的就能
    // 并成同一个网。早先没有电源符号库才退而把电源网做成端口，结果画出来是 hierarchical_label，
    // replacePowerLabels 认不出层次标签，整页电源标记一直是方框标签。
    const ports = Array.from(new Set(planned.pagePorts[page.name] ?? []));
    // 这一页来自哪个块：切页只改页名，块的设计意图要跟着页走，不能退化成硬编码词表。
    const block = blocks.find((item) => item.parts.some((part) => page.parts.includes(part.ref)));
    const intent = (block?.description ?? "").trim();
    // 文件名学华秋导出目录：<主器件型号>_<英文模块名> / placeholder_<中文块名>，不带工程名前缀。
    // 主干用块名而不是 page.name：切页的 _2 由重名去重补上（PASSIVES、PASSIVES_2）。
    const blockName = block?.name ?? page.name;
    const primary = primaryOf.get(blockName);
    const file = uniquePageFile(
      pageFileBase({
        blockName,
        hasParts: page.parts.length > 0,
        ...(primary === undefined ? {} : { primary }),
      }),
      usedFiles,
    );
    return {
      name: page.name,
      title: englishBlockName(block?.name ?? page.name),
      description: intent,
      notes: wrapBlockNotes(intent),
      file,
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

  // 子页各按自己的内容选纸（能 A4 不 A3）；根图纸也按落位结果选，只有人显式写了才照用。
  const paper: EmitPaper | undefined = model.paper ?? options.paper;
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
  const rootText = buildRootSheet({
    projectName: model.projectName,
    ...(paper === undefined ? {} : { paper }),
    pages: pageSpecs,
  });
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

