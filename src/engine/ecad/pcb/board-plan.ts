/**
 * 为什么要有这一层：P2 想验证「kicad-cli 导出的网表 → 一块 KiCad 能打开的板子（只摆放 + 赋网络 + 板框）」，
 * 这条链里最容易出错、也最值得先钉住的是「网表怎么解析」与「器件怎么落位」两步纯数据逻辑。
 * 所以这里不碰文件、不起子进程：调用方只把网表文本交进来，拿到一份确定的 BoardPlan，
 * 单测可以在没有 KiCad 的机器上复算 43 器件 / 33 网络 / 123 引脚这些事实。
 */

/** 网表里的一条引脚连接：ref 是位号，number 是真实焊盘号（KiCad 导出的就是 pad 号，不是 pcb_port 序号）。 */
export interface NetlistPin {
  ref: string;
  number: string;
  /** KiCad 网表里的 pinfunction，缺省没有；只用来给人看，落板时按 number 找 pad。 */
  name?: string;
  net: string;
}

export interface NetlistPart {
  ref: string;
  value: string;
  /** 已带 "Lib:Name" 前缀的封装名；空串表示这颗件根本没有封装。 */
  footprint: string;
  /** 多页原理图里的 sheet 名（Sheetname 属性），单页工程通常存在但不关键。 */
  sheet?: string;
  pins: NetlistPin[];
}

export interface BoardNet {
  name: string;
  code: string;
  pins: { ref: string; number: string }[];
}

export interface PcbNetlist {
  parts: NetlistPart[];
  nets: BoardNet[];
}

/** s-expression 的通用节点：原子（不带引号的 token 与引号字符串都算原子）或列表。 */
type SNode = string | SNode[];

function parseSExpr(text: string): SNode[] {
  // 手写解析而不是用库：网表只有一层嵌套列表，容错比功能重要——
  // 括号不平衡时宁可少一层也不要抛异常，否则整块板子会因为一个坏括号完全建不出来。
  const roots: SNode[] = [];
  const stack: SNode[][] = [roots];
  let i = 0;
  while (i < text.length) {
    const ch = text.charAt(i);
    if (ch === "(") {
      const node: SNode[] = [];
      const top = stack[stack.length - 1];
      if (top) top.push(node);
      stack.push(node);
      i += 1;
      continue;
    }
    if (ch === ")") {
      // 多余的右括号直接丢掉：导出文件偶尔有尾巴，不值得为此失败。
      if (stack.length > 1) stack.pop();
      i += 1;
      continue;
    }
    if (ch === '"') {
      let value = "";
      i += 1;
      while (i < text.length) {
        const c = text.charAt(i);
        if (c === "\\") {
          const next = text.charAt(i + 1);
          value += next === "n" ? "\n" : next === "t" ? "\t" : next;
          i += 2;
          continue;
        }
        if (c === '"') {
          i += 1;
          break;
        }
        value += c;
        i += 1;
      }
      const top = stack[stack.length - 1];
      if (top) top.push(value);
      continue;
    }
    if (ch === " " || ch === "\n" || ch === "\r" || ch === "\t") {
      i += 1;
      continue;
    }
    // 裸原子：一直读到分隔符（( ) 或空白）。部分导出会写不带引号的数字/名字。
    let start = i;
    while (i < text.length) {
      const c = text.charAt(i);
      if (c === " " || c === "\n" || c === "\r" || c === "\t" || c === "(" || c === ")") break;
      i += 1;
    }
    if (i === start) {
      // 理论上到不了这里（分隔符都在前面处理过），保险起见推进一格避免死循环。
      i += 1;
      continue;
    }
    const atom = text.slice(start, i);
    const top = stack[stack.length - 1];
    if (top) top.push(atom);
  }
  return roots;
}

/** 取列表里所有 head 匹配 key 的子列表。 */
function children(node: SNode | undefined, key: string): SNode[][] {
  if (!Array.isArray(node)) return [];
  const out: SNode[][] = [];
  for (const child of node) {
    if (Array.isArray(child) && child[0] === key) out.push(child);
  }
  return out;
}

/** 取第一个 head 匹配 key 的子列表。 */
function child(node: SNode | undefined, key: string): SNode[] | undefined {
  const all = children(node, key);
  return all.length > 0 ? all[0] : undefined;
}

/** 取 (key "value") 或 (key value) 里的那个值。 */
function atomOf(node: SNode | undefined, key: string): string | undefined {
  const found = child(node, key);
  if (!found) return undefined;
  const value = found[1];
  return typeof value === "string" ? value : undefined;
}

/** 取 (property (name "X") (value "Y")) 里的 Y，用于 Sheetname / Footprint 这类属性。 */
function propertyValue(node: SNode | undefined, name: string): string | undefined {
  if (!Array.isArray(node)) return undefined;
  for (const entry of node) {
    if (!Array.isArray(entry) || entry[0] !== "property") continue;
    if (atomOf(entry, "name") !== name) continue;
    const value = atomOf(entry, "value");
    if (value !== undefined) return value;
  }
  return undefined;
}

function compareString(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * 解析 KiCad 网表（(export (design ...) (components ...) (nets ...))）。
 * 器件以 (ref ...) 归并：同一个 ref 在多个 sheet 重复出现时只保留第一份，
 * 否则同一颗件会在板上被摆两次、网络还会互相覆盖。
 */
export function parseKicadNetlist(text: string): PcbNetlist {
  const roots = parseSExpr(text);
  let root: SNode = roots.length > 0 ? roots[0] ?? [] : [];
  for (const node of roots) {
    if (Array.isArray(node) && node[0] === "export") {
      root = node;
      break;
    }
  }

  const parts: NetlistPart[] = [];
  const byRef = new Map<string, NetlistPart>();

  const componentsNode = child(root, "components");
  if (componentsNode) {
    for (const comp of children(componentsNode, "comp")) {
      const ref = atomOf(comp, "ref");
      if (!ref) continue;
      if (byRef.has(ref)) continue;
      const part: NetlistPart = {
        ref,
        value: atomOf(comp, "value") ?? "",
        footprint: atomOf(comp, "footprint") ?? "",
        pins: [],
      };
      const sheet = propertyValue(comp, "Sheetname");
      if (sheet !== undefined && sheet !== "") part.sheet = sheet;
      byRef.set(ref, part);
      parts.push(part);
    }
  }

  const nets: BoardNet[] = [];
  const seen = new Set<string>();
  const netsNode = child(root, "nets");
  if (netsNode) {
    for (const net of children(netsNode, "net")) {
      const name = atomOf(net, "name") ?? "";
      const code = atomOf(net, "code") ?? String(nets.length + 1);
      const pins: { ref: string; number: string }[] = [];
      for (const node of children(net, "node")) {
        const ref = atomOf(node, "ref");
        const number = atomOf(node, "pin");
        if (!ref || number === undefined || number === "") continue;
        const key = ref + "\u0000" + number;
        // 同一个焊盘在两条网里出现说明网表本身坏了；保留第一条并跳过，避免同一个 pad 被赋两次网。
        if (seen.has(key)) continue;
        seen.add(key);
        pins.push({ ref, number });
        let part = byRef.get(ref);
        if (!part) {
          // nets 段出现 components 段没有的位号时补一颗占位件，不静默丢连接。
          part = { ref, value: "", footprint: "", pins: [] };
          byRef.set(ref, part);
          parts.push(part);
        }
        const pin: NetlistPin = { ref, number, net: name };
        const fn = atomOf(node, "pinfunction");
        if (fn !== undefined && fn !== "") pin.name = fn;
        part.pins.push(pin);
      }
      nets.push({ name, code, pins });
    }
  }

  // 引脚顺序会影响 plan 里 pads 的顺序与快照对比，统一按焊盘号排一次，保证同输入同输出。
  for (const part of parts) part.pins.sort((a, b) => comparePin(a.number, b.number));

  return { parts, nets };
}

export interface BoardPlanComponent {
  ref: string;
  value: string;
  footprint: string;
  library: string;
  footprintName: string;
  /** 器件中心坐标（mm，KiCad 坐标系，Y 向下）。 */
  xMm: number;
  yMm: number;
  angle: number;
  pads: { number: string; net: string }[];
}

export interface BoardPlan {
  project: string;
  nets: { name: string; code: string }[];
  components: BoardPlanComponent[];
  board: { widthMm: number; heightMm: number; originMm: [number, number] };
  skipped: { ref: string; reason: string }[];
  /** 按面积估的板框装不下实际排布（已按实际放大）时为 true；不是失败，只是提示这块板比估算的大。 */
  overflow: boolean;
}

export interface PlanBoardOptions {
  project?: string;
  /** 每行最多几件（默认约 sqrt(件数)）；分组之间连续排，不会因为换组而空一行。 */
  columns?: number;
  /** 板框左上角（mm），默认 [10, 10]，留出图框边距方便直接在 KiCad 里看。 */
  originMm?: [number, number];
}

const GAP_MM = 5; // 件与件之间 5 mm：纯摆放阶段留出空间，后续手动挪件/布线时不至于焊盘叠死。
const MARGIN_MM = 5; // 板框到最外一件的留白，避免器件本体压在板边上被 DRC 判 edge clearance。
const MIN_WIDTH_MM = 60;
const MIN_HEIGHT_MM = 50;
const ROUND_MM = 5;
const PLACEHOLDER_AREA = 13 * 11; // 单件占位（8x6 小件 + 5 mm 间隙）约 143 mm²
const AREA_SLACK = 2.2; // 与 netlist.ts 的板框估算同口径：混排后实际占地明显大于纯件面积之和
const MAX_CELL_MM = 40; // 单个占位格上限，防止某个怪尺寸把整行撑到板外

function prefixOf(ref: string): string {
  const m = /^[A-Za-z]+/.exec(ref);
  return m ? m[0] ?? "#" : "#";
}

function refNumber(ref: string): number {
  const m = /^[A-Za-z]*(\d+)/.exec(ref);
  const digits = m ? m[1] : undefined;
  return digits ? Number.parseInt(digits, 10) : 0;
}

function compareRef(a: string, b: string): number {
  const byPrefix = compareString(prefixOf(a).toUpperCase(), prefixOf(b).toUpperCase());
  if (byPrefix !== 0) return byPrefix;
  const na = refNumber(a);
  const nb = refNumber(b);
  if (na !== nb) return na - nb;
  return compareString(a, b);
}

function comparePin(a: string, b: string): number {
  const na = Number.parseInt(a, 10);
  const nb = Number.parseInt(b, 10);
  if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
  return compareString(a, b);
}

/**
 * 占位尺寸只按位号前缀猜，不读封装库：P2 用纯函数，读库尺寸需要 pcbnew 在线，
 * 这段时间里用「大件大方格、小件小方格」已经足够让落位不重叠，也便于人工按方格挪。
 */
function cellSize(ref: string): { w: number; h: number } {
  const prefix = prefixOf(ref).toUpperCase();
  if (prefix === "U" || prefix === "IC") return { w: 18, h: 14 };
  if (prefix === "J" || prefix === "CN" || prefix === "P" || prefix === "CON") return { w: 14, h: 12 };
  if (prefix === "SW" || prefix === "S" || prefix === "Y" || prefix === "X" || prefix === "FID" || prefix === "TP") {
    return { w: 12, h: 10 };
  }
  return { w: 8, h: 6 };
}

function splitFootprint(footprint: string): { library: string; footprintName: string } {
  const trimmed = footprint.trim();
  const colon = trimmed.indexOf(":");
  // 没有 "Lib:" 前缀就没法在 KiCad 库里定位封装，直接进 skipped 而不是瞎猜一个库。
  if (colon <= 0) return { library: "", footprintName: "" };
  return { library: trimmed.slice(0, colon), footprintName: trimmed.slice(colon + 1) };
}

function roundUp5(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  // 减一点点再 ceil，避免 120.0000001 被抬到 125。
  return Math.ceil((value - 1e-6) / ROUND_MM) * ROUND_MM;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/**
 * 把网表变成「可落板的计划」：拆封装、估板框、按位号前缀分组、自上而下分行排布。
 * 纯函数保证确定性：同输入同输出（不读时间、不读随机、不按 Map 迭代序输出）。
 */
export function planBoard(netlist: PcbNetlist, opts: PlanBoardOptions = {}): BoardPlan {
  const project = opts.project ?? "board";
  const originMm: [number, number] = [opts.originMm?.[0] ?? 10, opts.originMm?.[1] ?? 10];
  const defaultColumns = Math.ceil(Math.sqrt(Math.max(1, netlist.parts.length)));
  const columns = Math.max(1, Math.trunc(opts.columns ?? defaultColumns) || 1);

  interface Placed {
    part: NetlistPart;
    library: string;
    footprintName: string;
    w: number;
    h: number;
    x: number;
    y: number;
  }

  const skipped: { ref: string; reason: string }[] = [];
  const groups = new Map<string, NetlistPart[]>();
  const placed: Placed[] = [];

  for (const part of netlist.parts) {
    const split = splitFootprint(part.footprint);
    if (part.footprint.trim() === "") {
      skipped.push({ ref: part.ref, reason: "footprint 为空" });
      continue;
    }
    if (split.library === "" || split.footprintName === "") {
      skipped.push({ ref: part.ref, reason: "footprint 缺少库前缀" });
      continue;
    }
    const size = cellSize(part.ref);
    placed.push({
      part,
      library: split.library,
      footprintName: split.footprintName,
      w: Math.min(size.w, MAX_CELL_MM),
      h: Math.min(size.h, MAX_CELL_MM),
      x: 0,
      y: 0,
    });
    const prefix = prefixOf(part.ref);
    const bucket = groups.get(prefix);
    if (bucket) bucket.push(part);
    else groups.set(prefix, [part]);
  }

  const rows: Placed[][] = [];
  const prefixes = [...groups.keys()].sort(compareString);
  for (const prefix of prefixes) {
    const items = (groups.get(prefix) ?? []).slice().sort((a, b) => compareRef(a.ref, b.ref));
    let current: Placed[] = [];
    for (const part of items) {
      const hit = placed.find((item) => item.part === part);
      if (!hit) continue; // 被 skipped 的件不参与排布
      current.push(hit);
      if (current.length >= columns) {
        rows.push(current);
        current = [];
      }
    }
    if (current.length > 0) rows.push(current);
  }

  let cursorY = 0;
  let contentWidth = 0;
  for (const row of rows) {
    let rowHeight = 0;
    for (const item of row) rowHeight = Math.max(rowHeight, item.h);
    let x = 0;
    for (const item of row) {
      item.x = x;
      // 行内竖直居中：同行里大件小件混排时，顶对齐会让小件看起来像掉到了下一行。
      item.y = cursorY + (rowHeight - item.h) / 2;
      x += item.w + GAP_MM;
    }
    contentWidth = Math.max(contentWidth, x - GAP_MM);
    cursorY += rowHeight + GAP_MM;
  }
  const contentHeight = rows.length > 0 ? cursorY - GAP_MM : 0;

  // 板框首先是「按器件数量估」的（保证一块板至少装得下），再和实际排布取大：
  // 估算偏小时以排布为准并把 overflow 置 true，绝不因为估小了就把器件挤到板外。
  const estimatedSide = roundUp5(Math.sqrt(Math.max(1, placed.length) * PLACEHOLDER_AREA * AREA_SLACK));
  const estimatedWidth = Math.max(MIN_WIDTH_MM, estimatedSide);
  const estimatedHeight = Math.max(MIN_HEIGHT_MM, estimatedSide);
  const requiredWidth = roundUp5(contentWidth + 2 * MARGIN_MM);
  const requiredHeight = roundUp5(contentHeight + 2 * MARGIN_MM);
  const widthMm = Math.max(MIN_WIDTH_MM, estimatedWidth, requiredWidth);
  const heightMm = Math.max(MIN_HEIGHT_MM, estimatedHeight, requiredHeight);
  const overflow = requiredWidth > estimatedWidth || requiredHeight > estimatedHeight;

  const offsetX = originMm[0] + (widthMm - contentWidth) / 2;
  const offsetY = originMm[1] + (heightMm - contentHeight) / 2;

  const components: BoardPlanComponent[] = placed.map((item) => ({
    ref: item.part.ref,
    value: item.part.value,
    footprint: item.part.footprint.trim(),
    library: item.library,
    footprintName: item.footprintName,
    xMm: round3(offsetX + item.x + item.w / 2),
    yMm: round3(offsetY + item.y + item.h / 2),
    angle: 0,
    pads: item.part.pins.map((pin) => ({ number: pin.number, net: pin.net })),
  }));

  return {
    project,
    nets: netlist.nets.map((net) => ({ name: net.name, code: net.code })),
    components,
    board: { widthMm, heightMm, originMm: [originMm[0], originMm[1]] },
    skipped,
    overflow,
  };
}
