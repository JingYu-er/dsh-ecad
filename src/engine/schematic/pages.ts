/**
 * 分页与根图纸：一张根图纸挂若干子页，子页由华秋 builder 生成，根图纸在这里自己拼文本。
 *
 * 为什么不交给 builder：builder 负责"一张图纸内部"的元件、导线、标号；层次图纸
 * （sheet 块、Sheetname/Sheetfile 属性、子页端口）属于工程结构，与画图是两件事。
 * 让同一层去管这两件事，会把"工程怎么分页"和"元件摆在哪里"耦合在一起。
 *
 * 坐标全部落在 1.27mm 栅格上：gate 的离格判据按这个栅格，图纸框落歪了，之后
 * 在 KiCad 里补画的导线也会对不上端口。
 */

import { NOTE_TITLE_OFFSET } from "./frame-metrics.js";

/** 端口方向；与 KiCad 的 sheet pin 方向同名。 */
export type PortDirection = "input" | "output" | "bidirectional";

/** 一页的层次端口。 */
export interface PagePort {
  readonly name: string;
  readonly direction: PortDirection;
}

/** 一张子页的规格：根图纸只认这几项，页面内部由子页自己负责。 */
export interface PageSpec {
  readonly name: string;
  readonly description: string;
  readonly file: string;
  readonly ports: readonly PagePort[];
}

export interface RootSheetInput {
  readonly projectName: string;
  readonly pages: readonly PageSpec[];
  /** 纸张；缺省 A2，5~6 块功能块竖直排开够用。 */
  readonly paper?: string;
}

/** planPages 的输入块；与 report.diagram.blocks 对应，nets 由调用方从 links 汇总。 */
export interface PageBlock {
  readonly name: string;
  readonly parts: readonly string[];
  readonly nets: readonly string[];
}

export interface PlanOptions {
  /** 单页器件上限；超了就把同一功能块切成多页。缺省 40。 */
  readonly maxPartsPerPage?: number;
}

export interface PlannedPage {
  name: string;
  parts: string[];
  nets: string[];
}

export interface PlanPagesResult {
  pages: PlannedPage[];
  /** 页名 → 该页要开的端口（跨页共享的网络，电源网除外）。 */
  pagePorts: Record<string, string[]>;
}

/** KiCad 默认栅格。 */
const GRID = 1.27;

const SHEET_WIDTH = 76.2;
const MIN_SHEET_HEIGHT = 25.4;
const SHEET_GAP = 12.7;
const PIN_PITCH = 2.54;
/** 根图纸上给每个 sheet pin 拉出的引线长度；global_label 必须挂在线端才算接上。 */
const ROOT_STUB = 10.16;
/** 第一个端口离图纸上沿的距离；留一格给 Sheetname，再留一格给标题。 */
const PIN_TOP = 7.62;
const MARGIN_LEFT = 25.4;
const MARGIN_TOP = 25.4;
const DEFAULT_MAX_PARTS = 40;
const COLUMN_GAP = 19.05;

// 根图纸块里的功能说明：2mm 字号放在框上方会横穿到相邻列的端口标签上，
// 改成 1.27mm 放进框内左侧、按框宽折行（CJK 按 2×字号估宽，ASCII 按 1.1×）。
function wrapSheetNote(text: string, maxWidthMm: number, fontSize: number): string {
  const flat = text.replace(/\s+/gu, " ").trim();
  if (flat === "") return "";
  const widthOf = (ch: string): number => (/[\u2e80-\u9fff\uff00-\uffef]/u.test(ch) ? fontSize * 2 : fontSize * 1.1);
  const lines: string[] = [];
  let line = "";
  let used = 0;
  for (const ch of flat) {
    const width = widthOf(ch);
    if (used + width > maxWidthMm && line !== "") {
      lines.push(line);
      line = "";
      used = 0;
    }
    line += ch;
    used += width;
  }
  if (line !== "") lines.push(line);
  return lines.slice(0, 3).join("\n");
}
const MARGIN_RIGHT = 12.7;
/** 右下角图签（title block）占位：A4/A3 都约 110×45，留 50 才不会把最后一块压在图签上。 */
const TITLE_BLOCK_RESERVE = 50;

/** 根图纸纸张尺寸（mm，横向）；按内容挑最小的一张。 */
const PAPER_MM: Readonly<Record<string, readonly [number, number]>> = {
  A4: [297, 210],
  A3: [420, 297],
  A2: [594, 420],
  A1: [841, 594],
  A0: [1189, 841],
};

/** 端口标签往左伸出的长度：字高 1.27，中文按 1.27、ASCII 按 0.762 估。 */
function labelRoom(text: string): number {
  let width = 0;
  for (const ch of text) width += /[\u3400-\u9fff\uff00-\uffef]/u.test(ch) ? 1.27 : 0.762;
  return width + ROOT_STUB;
}

interface RootPlacement {
  readonly x: number;
  readonly y: number;
  readonly height: number;
}

/**
 * 根图纸落位：两列、按当前列高择优（谁矮放谁）。
 *
 * 一列到底时六个功能块要 300mm 以上，A3 也只能排成一条竖线，纸右边全是空的；
 * 两列后同样的内容占宽约一半、高也矮一半，接近人手工画层次图的比例。
 */
function placeRootPages(pages: readonly PageSpec[]): RootPlacement[] {
  const heights = pages.map((page) => snap(Math.max(MIN_SHEET_HEIGHT, PIN_TOP + page.ports.length * PIN_PITCH + 2.54)));
  const label = Math.max(
    0,
    ...pages.map((page) => Math.max(0, ...page.ports.map((port) => labelRoom(port.name.trim())))),
  );
  const marginLeft = snap(Math.max(MARGIN_LEFT, label + 6.35));
  const columnWidth = snap(SHEET_WIDTH + label + COLUMN_GAP);
  const cursor = [MARGIN_TOP, MARGIN_TOP];
  return pages.map((_, index) => {
    const column = cursor[0]! <= cursor[1]! ? 0 : 1;
    const y = snap(cursor[column]!);
    const height = heights[index]!;
    const placement = { x: snap(marginLeft + column * columnWidth), y, height };
    // 留 5.08：每块头上还有一行说明文字（NOTE_TITLE_OFFSET），只留一格会压到上一块的框。
    cursor[column] = snap(y + height + SHEET_GAP + 5.08);
    return placement;
  });
}

/** 按落位结果挑纸张：内容放得下就不升纸。 */
function paperForRoot(placements: readonly RootPlacement[]): string {
  const right = Math.max(...placements.map((item) => item.x + SHEET_WIDTH)) + MARGIN_RIGHT;
  const bottom = Math.max(...placements.map((item) => item.y + item.height)) + 10.16 + TITLE_BLOCK_RESERVE;
  for (const name of ["A4", "A3", "A2", "A1", "A0"]) {
    const size = PAPER_MM[name]!;
    if (right <= size[0] && bottom <= size[1]) return name;
  }
  return "A0";
}

/**
 * 电源网络名：这些不该出现在子页端口上，而是各页用电源符号/局部标签就近接。
 * 口径与 gate.ts 的 POWER_LABEL 对齐，再补上 KiCad 工程里常见的别名（VBUS/VBAT/VSS），
 * 否则一张用 VBUS 的图会被判"电源网当了端口"。
 */
const POWER_NET =
  /^(?:A?GND\w*|D?GND\w*|VCC\w*|VDD\w*|VSS\w*|VEE\w*|VBUS|VBAT\w*|VIN|VOUT|[+-]?\d+(?:\.\d+)?V\d*)$/iu;

/** 是不是电源网络；planPages 用它把电源网从端口里摘出去。 */
export function isPowerNet(name: string): boolean {
  return POWER_NET.test(name.trim());
}

function snap(value: number): number {
  return Number((Math.round(value / GRID) * GRID).toFixed(4));
}

/** 数字写成 KiCad 认的十进制文本；不做科学计数法，也不留 0.30000000000000004。 */
function mm(value: number): string {
  return String(Math.round(value * 10000) / 10000);
}

/** 字符串字面量：转义反斜杠与引号，换行/制表压成空格（属性值不能跨行）。 */
function quote(value: string): string {
  const flat = value.replace(/[\r\n\t]+/gu, " ");
  return '"' + flat.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"') + '"';
}

/**
 * 由种子算 UUID。
 *
 * 用确定性 UUID 而不是 randomUUID：同一份分页输入必须产出同一份根图纸，否则
 * "没改任何东西"的重新生成也会在 git 里抖出一堆 uuid 变更，review 时看不清真正的改动。
 */
function stableUuid(seed: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < seed.length; i += 1) {
    const code = seed.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (code + i), 0x85ebca6b) >>> 0;
  }
  const hex = (value: number, width: number): string =>
    (value >>> 0).toString(16).padStart(width, "0").slice(-width);
  const third = hex(h1 ^ h2, 4);
  const fourth = hex((h2 >>> 16) ^ (h1 << 8), 4);
  return hex(h1, 8) + "-" + hex(h2, 4) + "-4" + third.slice(1) + "-8" + fourth.slice(1) + "-" + hex(h1, 6) + hex(h2, 6);
}

/**
 * 生成根图纸文本。
 *
 * 每个页面一块 sheet：两列、按当前列高择优落位，高度按端口数撑开（端口按 2.54 一节
 * 竖直排在左边框上，与 KiCad 手工画时的习惯一致）。Sheetname/Sheetfile 用绝对名，
 * 页面说明另起一条 text —— 说明是给人看的，塞进 Sheetname 会顶掉图纸树里的页名。
 */
export function buildRootSheet(input: RootSheetInput): string {
  const projectName = input.projectName.trim();
  if (projectName === "") {
    throw new Error("projectName 不能为空：sheet 的 instances 用工程名把子页挂进工程，空名会让 KiCad 认不出归属");
  }
  const pages = input.pages;
  if (pages.length === 0) {
    throw new Error("根图纸至少要有一个子页：没有 sheet 记录，KiCad 打开后是空图，gate 也判不过");
  }
  const seenFiles = new Set<string>();
  for (const page of pages) {
    const file = page.file.trim();
    if (file === "") throw new Error("子页缺少文件名：Sheetfile 为空时 KiCad 不会把该页读进工程");
    if (seenFiles.has(file)) {
      throw new Error("子页文件名重复：" + file + "（同一份图纸被两次引用，端口会串到同一页上）");
    }
    seenFiles.add(file);
  }

  const rootUuid = stableUuid("root:" + projectName);
  const placed = placeRootPages(pages);
  const paper = (input.paper ?? paperForRoot(placed)).trim() || "A2";
  const out: string[] = [];
  out.push("(kicad_sch");
  out.push("\t(version 20260306)");
  out.push('\t(generator "eeschema")');
  out.push('\t(generator_version "10.0")');
  out.push("\t(uuid " + quote(rootUuid) + ")");
  out.push("\t(paper " + quote(paper) + ")");
  out.push("\t(title_block");
  out.push("\t\t(title " + quote(projectName) + ")");
  out.push("\t)");
  out.push("\t(lib_symbols)");

  pages.forEach((page, index) => {
    const ports = page.ports;
    const { x, y, height } = placed[index]!;
    // 根图纸只写块名：说明是整段中文，放在 2mm 字号上方会横穿到相邻列的端口标签上；
    // 功能说明由子页右上角的说明块承载，根图纸保持「块名 + 文件名」两行即可读。
    const title = page.description.trim() === "" ? page.name : page.name + "：" + page.description;
    const pageNumber = String(index + 2);

    // 说明文字放在图纸框上方一格；与 Sheetname 错开，避免两条文字压在一起看不清。
    out.push(
      "\t(text " +
        quote(wrapSheetNote(title, SHEET_WIDTH, 1.27)) +
        " (exclude_from_sim no) (at " +
        mm(x) +
        " " +
        mm(snap(y - NOTE_TITLE_OFFSET)) +
        " 0)" +
        " (effects (font (size 1.27 1.27)) (justify left bottom))" +
        " (uuid " +
        quote(stableUuid("text:" + projectName + ":" + page.name)) +
        "))",
    );

    out.push("\t(sheet");
    out.push("\t\t(at " + mm(x) + " " + mm(y) + ")");
    out.push("\t\t(size " + mm(SHEET_WIDTH) + " " + mm(height) + ")");
    out.push("\t\t(exclude_from_sim no)");
    out.push("\t\t(in_bom yes)");
    out.push("\t\t(on_board yes)");
    out.push("\t\t(dnp no)");
    out.push("\t\t(fields_autoplaced yes)");
    out.push("\t\t(stroke");
    out.push("\t\t\t(width 0.1524)");
    out.push("\t\t\t(type solid)");
    out.push("\t\t)");
    out.push("\t\t(fill");
    out.push("\t\t\t(color 0 0 0 0)");
    out.push("\t\t)");
    out.push("\t\t(uuid " + quote(stableUuid("sheet:" + projectName + ":" + page.name)) + ")");
    out.push(
      "\t\t(property " +
        quote("Sheetname") +
        " " +
        quote(page.name) +
        " (at " +
        mm(x) +
        " " +
        mm(snap(y - 1.27)) +
        " 0)" +
        " (show_name no) (do_not_autoplace no)" +
        " (effects (font (size 1.27 1.27)) (justify left bottom))" +
        ")",
    );
    out.push(
      "\t\t(property " +
        quote("Sheetfile") +
        " " +
        quote(page.file.trim()) +
        " (at " +
        mm(x) +
        " " +
        mm(snap(y + height + 1.27)) +
        " 0)" +
        " (show_name no) (do_not_autoplace no)" +
        " (effects (font (size 1.27 1.27)) (justify left top))" +
        ")",
    );

    ports.forEach((port, portIndex) => {
      const name = port.name.trim();
      if (name === "") throw new Error("端口名为空：" + page.file + " 上有一个没有名字的端口");
      out.push(
        "\t\t(pin " +
          quote(name) +
          " " +
          port.direction +
          " (at " +
          mm(x) +
          " " +
          mm(snap(y + PIN_TOP + portIndex * PIN_PITCH)) +
          " 180)" +
          // 左侧边上的 sheet pin：justify left 才是把名字写在框内（实测 justify right 会写在框外，
          // 正好压在框外那条 global_label 上，两个同名文字叠在一起）。
          " (effects (font (size 1.27 1.27)) (justify left))" +
          " (uuid " +
          quote(stableUuid("pin:" + page.name + ":" + name)) +
          "))",
      );
    });

    out.push("\t\t(instances");
    out.push("\t\t\t(project " + quote(projectName));
    out.push("\t\t\t\t(path " + quote("/" + rootUuid));
    out.push("\t\t\t\t\t(page " + quote(pageNumber) + ")");
    out.push("\t\t\t\t)");
    out.push("\t\t\t)");
    out.push("\t\t)");
    out.push("\t)");

    // 根图纸上同名 sheet pin 不会自动互连：KiCad 的连通性只看图上的线和标签，所以每个端口脚
    // 都要在根图纸里拉一小段线、再挂 global_label。少了这一步，跨页网络会被拆成每页一段
    // （实测 8 页 25 处拆网），而单看子页每页都是对的。
    ports.forEach((port, portIndex) => {
      const name = port.name.trim();
      const pinY = snap(y + PIN_TOP + portIndex * PIN_PITCH);
      const labelX = snap(x - ROOT_STUB);
      out.push(
        "\t(wire (pts (xy " +
          mm(x) +
          " " +
          mm(pinY) +
          ") (xy " +
          mm(labelX) +
          " " +
          mm(pinY) +
          ")) (stroke (width 0) (type default)) (uuid " +
          quote(stableUuid("rootwire:" + page.name + ":" + name)) +
          "))",
      );
      out.push(
        "\t(global_label " +
          quote(name) +
          " (shape input) (at " +
          mm(labelX) +
          " " +
          mm(pinY) +
          " 180) (fields_autoplaced yes)" +
          " (effects (font (size 1.27 1.27)) (justify right))" +
          " (uuid " +
          quote(stableUuid("rootlabel:" + page.name + ":" + name)) +
          "))",
      );
    });

  });

  out.push("\t(sheet_instances");
  out.push('\t\t(path "/"');
  out.push('\t\t\t(page "1")');
  out.push("\t\t)");
  out.push("\t)");
  out.push("\t(embedded_fonts no)");
  out.push(")");
  return out.join("\n") + "\n";
}

function uniqueNet(names: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of names) {
    const name = raw.trim();
    if (name === "" || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

function chunkParts(parts: readonly string[], size: number): string[][] {
  const chunks: string[][] = [];
  for (let start = 0; start < parts.length; start += size) {
    chunks.push(parts.slice(start, start + size));
  }
  return chunks;
}

function uniqueName(base: string, used: Set<string>): string {
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let index = 2;
  while (used.has(base + "-" + index)) index += 1;
  const name = base + "-" + index;
  used.add(name);
  return name;
}

/**
 * 功能块分页。
 *
 * 一块一页；超 maxPartsPerPage 时在同一块内切分。切出来的每一片都带整块的网络列表：
 * parts 与 nets 之间没有归属信息，无法判断哪条网络真正跨了切口，宁可多给端口
 * （多出来的端口只是多一个 hierarchical_label，少给会漏连、ERC 也不会报）。
 *
 * 端口 = 该页与其它页共享的网络；电源网除外，各页用电源符号就近接。
 */
export function planPages(blocks: readonly PageBlock[], options: PlanOptions = {}): PlanPagesResult {
  const requested = options.maxPartsPerPage;
  const maxParts =
    requested !== undefined && Number.isFinite(requested) && requested >= 1
      ? Math.floor(requested)
      : DEFAULT_MAX_PARTS;

  const pages: PlannedPage[] = [];
  const usedNames = new Set<string>();

  blocks.forEach((block, blockIndex) => {
    const baseName = block.name.trim() === "" ? "block-" + String(blockIndex + 1) : block.name.trim();
    const nets = uniqueNet(block.nets);
    const chunks = chunkParts(block.parts, maxParts);
    // 功能块没有器件时仍然占一页：标题加说明本身就是交付内容，少了这一页功能块就消失了。
    if (chunks.length === 0) chunks.push([]);
    chunks.forEach((parts, chunkIndex) => {
      const suffix = chunkIndex === 0 ? "" : "_" + String(chunkIndex + 1);
      const name = uniqueName(baseName + suffix, usedNames);
      pages.push({ name, parts, nets: [...nets] });
    });
  });

  const pagesOfNet = new Map<string, string[]>();
  for (const page of pages) {
    for (const net of page.nets) {
      const list = pagesOfNet.get(net);
      if (list === undefined) pagesOfNet.set(net, [page.name]);
      else list.push(page.name);
    }
  }

  const pagePorts: Record<string, string[]> = {};
  for (const page of pages) {
    pagePorts[page.name] = page.nets
      .filter((net) => (pagesOfNet.get(net)?.length ?? 0) > 1 && !isPowerNet(net))
      .sort();
  }
  return { pages, pagePorts };
}
