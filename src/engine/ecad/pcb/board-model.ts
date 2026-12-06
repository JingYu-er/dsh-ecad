/**
 * `.kicad_pcb` 的单一读取层（S292）。
 *
 * 以前 diff / bus / links / reference / silk / emc-deep 各自用正则扫一遍原文：
 * 同一块板在六个模块里是六份字段不同、容错也不同的解析结果（有的认内层，有的只认外层；
 * 有的要求 `(net 13)` 回查文件头声明表，有的直接读名字）。这种分歧不会抛异常，只会让
 * 两份报告对同一块板给出互相矛盾的结论——比如 diff 说这一层没有新增走线，links 却说
 * 这一层被信号线割碎了。面板预览（`scene.ts`）也曾是第七份。
 *
 * 这里用 `schematic/sexpr.ts` 把文件读一遍，投影成一份带类型的板级模型：
 * 层表、网络表、封装与焊盘、走线（含内层与圆弧标记）、过孔、铺铜（轮廓与已填充铜皮）、
 * 丝印图形与文字。判断全在消费方，这里只做读取与坐标换算。
 */

import { readFileSync } from "node:fs";

import { atomOf, childOf, childrenOf, numberOf, parseSexpr, type SExprNode } from "../../schematic/sexpr.js";

export interface BoardPoint {
  readonly x: number;
  readonly y: number;
}

export type BoardPadShape = "rect" | "roundrect" | "circle" | "oval" | "other";

/** 一块图形。坐标已换算到板坐标系（封装内的相对坐标与旋转都已叠加）。 */
export interface BoardPath {
  readonly kind: "line" | "rect" | "arc" | "circle" | "poly";
  /** line: 两点；rect: 两个对角点；arc: 起点/中点/终点；poly: 全部顶点；circle: 空。 */
  readonly points: readonly BoardPoint[];
  /** circle 的圆心与半径。 */
  readonly center?: BoardPoint;
  readonly radius?: number;
  /** 只有 circle 用：所属封装的旋转（度）。圆的顶点相位跟着封装转，投影时要还原，否则 16 边形的顶点会偏半步。 */
  readonly rotation?: number;
  readonly layer: string;
  /** 所属封装位号；板级图形为空串。 */
  readonly ref: string;
}

export interface BoardText {
  readonly kind: "reference" | "value" | "user" | "board";
  readonly text: string;
  readonly x: number;
  readonly y: number;
  readonly rotation: number;
  readonly layer: string;
  readonly ref: string;
  /** 文字中心与封装原点重合（丝印体检用它判「位号压在器件正中」）。 */
  readonly centered: boolean;
}

export interface BoardPad {
  readonly ref: string;
  readonly number: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** 绝对旋转角（度），已叠加封装旋转。 */
  readonly rotation: number;
  readonly shape: BoardPadShape;
  readonly side: "F" | "B";
  /** 焊盘所在的层名列表；贴片是一片铜，通孔是两片加钻孔。 */
  readonly layers: readonly string[];
  readonly netId: string;
  readonly net: string;
}

export interface BoardTrack {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly width: number;
  readonly layer: string;
  /** top = F.Cu，bottom = B.Cu，inner = In*.Cu。 */
  readonly side: "top" | "bottom" | "inner";
  readonly netId: string;
  readonly net: string;
  /** `arc` 只记了起点与终点（与旧预览一致），需要精确弧形的消费方自己按 three-point 取。 */
  readonly isArc: boolean;
}

export interface BoardVia {
  readonly x: number;
  readonly y: number;
  readonly size: number;
  readonly drill: number;
  readonly layers: readonly string[];
  readonly netId: string;
  readonly net: string;
}

export interface BoardZoneFill {
  readonly layer: string;
  readonly points: readonly BoardPoint[];
}

export interface BoardZone {
  readonly layer: string;
  readonly layers: readonly string[];
  readonly netId: string;
  readonly net: string;
  /** 铺铜边界（`(polygon …)`），可能是多个多边形。 */
  readonly outline: readonly (readonly BoardPoint[])[];
  /** 真正铺出来的铜皮（`(filled_polygon …)`）；空数组表示导出前没 refill。 */
  readonly fills: readonly BoardZoneFill[];
}

export interface BoardFootprint {
  readonly ref: string;
  readonly value: string;
  readonly x: number;
  readonly y: number;
  readonly rotation: number;
  readonly layer: string;
  readonly side: "F" | "B";
}

export interface BoardModel {
  readonly ok: boolean;
  readonly error: string;
  readonly file: string;
  /** `(layers …)` 里的铜层，按文件顺序（F.Cu → In1.Cu → … → B.Cu）。 */
  readonly copperLayers: readonly string[];
  /** 网络声明表：编号 → 名字。焊盘与走线里只写编号时回查这里。 */
  readonly netNames: ReadonlyMap<string, string>;
  readonly footprints: readonly BoardFootprint[];
  readonly pads: readonly BoardPad[];
  readonly tracks: readonly BoardTrack[];
  readonly vias: readonly BoardVia[];
  readonly zones: readonly BoardZone[];
  /** 封装内的丝印图形（绝对坐标）。 */
  readonly silk: readonly BoardPath[];
  /** 板级 `gr_*` 图形（Edge.Cuts 板框也在其中）。 */
  readonly graphics: readonly BoardPath[];
  /** 封装文字与板级 `gr_text`。 */
  readonly texts: readonly BoardText[];
  readonly notes: readonly string[];
}

/** 把数值节点读成三个数：x、y、旋转（缺省 0）。 */
function atOf(node: SExprNode[] | null): { x: number; y: number; rotation: number } {
  if (node === null) return { x: 0, y: 0, rotation: 0 };
  const x = numberOf(node, 1);
  const y = numberOf(node, 2);
  const rotation = numberOf(node, 3);
  return {
    x: Number.isFinite(x) ? x : 0,
    y: Number.isFinite(y) ? y : 0,
    rotation: Number.isFinite(rotation) ? rotation : 0,
  };
}

function pointOf(node: SExprNode[] | null): BoardPoint | null {
  if (node === null) return null;
  const x = numberOf(node, 1);
  const y = numberOf(node, 2);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

/** `(pts (xy …) (xy …))` 的顶点列表。 */
function pointsOf(node: SExprNode[] | null): BoardPoint[] {
  if (node === null) return [];
  const out: BoardPoint[] = [];
  for (const item of node.slice(1)) {
    if (!Array.isArray(item)) continue;
    if (atomOf(item, 0) !== "xy") continue;
    const point = pointOf(item);
    if (point !== null) out.push(point);
  }
  return out;
}

/** 层名：KiCad 写不带引号的原子，这里按文本比较。 */
function layerOf(node: SExprNode[] | null): string {
  if (node === null) return "";
  return atomOf(node, 1);
}

/** `(layers "F.Cu" "B.Cu" …)` 或 `(layers *.*.Cu)` 的层名列表。 */
function layerListOf(node: SExprNode[] | null): string[] {
  if (node === null) return [];
  const out: string[] = [];
  for (const item of node.slice(1)) {
    if (typeof item === "string") out.push(item);
  }
  return out;
}

/**
 * 网络有三种写法：`(net "GND")`、`(net 13)`、`(net 13 "GND")`。
 * 数字形式要回查声明表，否则只拿到一个编号。
 */
function netOf(node: SExprNode[] | null, names: ReadonlyMap<string, string>): { id: string; name: string } {
  if (node === null) return { id: "", name: "" };
  const first = node[1];
  const second = node[2];
  const head = typeof first === "string" ? first : "";
  const tail = typeof second === "string" ? second : "";
  if (head === "") return { id: "", name: "" };
  if (!/^\d+$/u.test(head)) return { id: "", name: head };
  return { id: head, name: tail === "" ? names.get(head) ?? "" : tail };
}

function sideOfLayers(layers: readonly string[]): "F" | "B" | "" {
  if (layers.includes("F.Cu")) return "F";
  if (layers.includes("B.Cu")) return "B";
  return "";
}

function sideOfLayer(layer: string): "top" | "bottom" | "inner" | "" {
  if (layer === "F.Cu") return "top";
  if (layer === "B.Cu") return "bottom";
  if (/^In\d+\.Cu$/u.test(layer)) return "inner";
  return "";
}

function rotate(dx: number, dy: number, degrees: number): BoardPoint {
  if (degrees === 0) return { x: dx, y: dy };
  const radians = (degrees * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  return { x: dx * cos + dy * sin, y: -dx * sin + dy * cos };
}

interface Transform {
  readonly x: number;
  readonly y: number;
  readonly rotation: number;
}

function applyTransform(transform: Transform, point: BoardPoint): BoardPoint {
  const rotated = rotate(point.x, point.y, transform.rotation);
  return { x: transform.x + rotated.x, y: transform.y + rotated.y };
}

function padShapeOf(text: string): BoardPadShape {
  if (text === "rect" || text === "roundrect" || text === "circle" || text === "oval") return text;
  return "other";
}

interface FootprintRead {
  readonly footprint: BoardFootprint;
  readonly pads: BoardPad[];
  readonly silk: BoardPath[];
  readonly texts: BoardText[];
}

function readFootprint(node: SExprNode[], fallbackRef: string, netNames: ReadonlyMap<string, string>): FootprintRead {
  const at = atOf(childOf(node, "at"));
  const transform: Transform = { x: at.x, y: at.y, rotation: at.rotation };
  const layer = layerOf(childOf(node, "layer"));
  const side: "F" | "B" = layer === "B.Cu" ? "B" : "F";
  let ref = "";
  let value = "";
  for (const property of childrenOf(node, "property")) {
    const key = atomOf(property, 1);
    if (key === "Reference") ref = atomOf(property, 2);
    if (key === "Value") value = atomOf(property, 2);
  }
  for (const text of childrenOf(node, "fp_text")) {
    const kind = atomOf(text, 1);
    if (kind === "reference" && ref === "") ref = atomOf(text, 2);
    if (kind === "value" && value === "") value = atomOf(text, 2);
  }
  const resolvedRef = ref === "" ? fallbackRef : ref;

  const pads: BoardPad[] = [];
  const silk: BoardPath[] = [];
  const texts: BoardText[] = [];

  for (const item of node) {
    if (!Array.isArray(item)) continue;
    const head = atomOf(item, 0);
    if (head === "pad") {
      const padAt = atOf(childOf(item, "at"));
      // KiCad 必写 (size …)；手写夹具与少数导出器会省掉。这里给 0 而不是丢弃焊盘：
      // 电气侧（links 的去耦/电容体检）只认网络与坐标，丢焊盘会让整块板体检全空。
      const size = childOf(item, "size");
      const rawWidth = numberOf(size, 1);
      const rawHeight = numberOf(size, 2);
      const width = Number.isFinite(rawWidth) ? rawWidth : 0;
      const height = Number.isFinite(rawHeight) ? rawHeight : 0;
      const layers = layerListOf(childOf(item, "layers"));
      const center = applyTransform(transform, { x: padAt.x, y: padAt.y });
      pads.push({
        ref: resolvedRef,
        number: atomOf(item, 1),
        x: center.x,
        y: center.y,
        width,
        height,
        // KiCad 文件里 pad 的 (at x y angle) 角度是**绝对角**（封装旋转后写回的就是绝对方向），
        // 再加一次 transform.rotation 会把 D22 这类 30° 器件算成 60°。
        rotation: padAt.rotation,
        shape: padShapeOf(atomOf(item, 3)),
        side: sideOfLayers(layers) === "B" ? "B" : side,
        layers,
        netId: netOf(childOf(item, "net"), netNames).id,
        net: netOf(childOf(item, "net"), netNames).name,
      });
      continue;
    }
    if (head === "fp_text") {
      const kind = atomOf(item, 1);
      const text = atomOf(item, 2);
      const textAt = atOf(childOf(item, "at"));
      if (text === "") continue;
      const position = applyTransform(transform, { x: textAt.x, y: textAt.y });
      texts.push({
        kind: kind === "reference" || kind === "value" ? kind : "user",
        text,
        x: position.x,
        y: position.y,
        rotation: transform.rotation + textAt.rotation,
        layer: layerOf(childOf(item, "layer")),
        ref: resolvedRef,
        centered: Math.hypot(position.x - at.x, position.y - at.y) < 1,
      });
      continue;
    }
    const itemLayer = layerOf(childOf(item, "layer"));
    if (head === "fp_line") {
      const start = pointOf(childOf(item, "start"));
      const end = pointOf(childOf(item, "end"));
      if (start === null || end === null) continue;
      silk.push({ kind: "line", points: [applyTransform(transform, start), applyTransform(transform, end)], layer: itemLayer, ref: resolvedRef });
      continue;
    }
    if (head === "fp_rect") {
      const start = pointOf(childOf(item, "start"));
      const end = pointOf(childOf(item, "end"));
      if (start === null || end === null) continue;
      silk.push({ kind: "rect", points: [applyTransform(transform, start), applyTransform(transform, end)], layer: itemLayer, ref: resolvedRef });
      continue;
    }
    if (head === "fp_poly") {
      const points = pointsOf(childOf(item, "pts")).map((point) => applyTransform(transform, point));
      if (points.length >= 2) silk.push({ kind: "poly", points, layer: itemLayer, ref: resolvedRef });
      continue;
    }
    if (head === "fp_circle") {
      const center = pointOf(childOf(item, "center"));
      const edge = pointOf(childOf(item, "end"));
      if (center === null || edge === null) continue;
      const absoluteCenter = applyTransform(transform, center);
      const absoluteEdge = applyTransform(transform, edge);
      silk.push({
        kind: "circle",
        points: [],
        center: absoluteCenter,
        radius: Math.hypot(absoluteEdge.x - absoluteCenter.x, absoluteEdge.y - absoluteCenter.y),
        rotation: transform.rotation,
        layer: itemLayer,
        ref: resolvedRef,
      });
      continue;
    }
    if (head === "fp_arc") {
      const start = pointOf(childOf(item, "start"));
      const mid = pointOf(childOf(item, "mid"));
      const end = pointOf(childOf(item, "end"));
      if (start === null || mid === null || end === null) continue;
      silk.push({
        kind: "arc",
        points: [applyTransform(transform, start), applyTransform(transform, mid), applyTransform(transform, end)],
        layer: itemLayer,
        ref: resolvedRef,
      });
    }
  }

  return { footprint: { ref: resolvedRef, value, x: at.x, y: at.y, rotation: at.rotation, layer, side }, pads, silk, texts };
}

interface ModelDraft {
  copperLayers: string[];
  netNames: Map<string, string>;
  footprints: BoardFootprint[];
  pads: BoardPad[];
  tracks: BoardTrack[];
  vias: BoardVia[];
  zones: BoardZone[];
  silk: BoardPath[];
  graphics: BoardPath[];
  texts: BoardText[];
}

function parseCopperLayers(doc: SExprNode[]): string[] {
  const out: string[] = [];
  const layersNode = childOf(doc, "layers");
  if (layersNode === null) return out;
  for (let index = 0; index < layersNode.length; index += 1) {
    const item = layersNode[index];
    // 标准写法是 `(0 "F.Cu" signal)`；手写夹具与部分导出器会写成 `"F.Cu"` 这样的裸原子，两种都收，
    // 否则铜层数会掉回「双层板」的兜底值（links / reference 的相邻平面判断都吃这个顺序）。
    const name = Array.isArray(item) ? atomOf(item, 1) : atomOf(layersNode, index);
    if (!/^(?:F|B|In\d+)\.Cu$/u.test(name)) continue;
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

function readGraphic(node: SExprNode[]): BoardPath | null {
  const head = atomOf(node, 0);
  const layer = layerOf(childOf(node, "layer"));
  if (head === "gr_line") {
    const start = pointOf(childOf(node, "start"));
    const end = pointOf(childOf(node, "end"));
    return start === null || end === null ? null : { kind: "line", points: [start, end], layer, ref: "" };
  }
  if (head === "gr_rect") {
    const start = pointOf(childOf(node, "start"));
    const end = pointOf(childOf(node, "end"));
    return start === null || end === null ? null : { kind: "rect", points: [start, end], layer, ref: "" };
  }
  if (head === "gr_poly") {
    const points = pointsOf(childOf(node, "pts"));
    return points.length >= 2 ? { kind: "poly", points, layer, ref: "" } : null;
  }
  if (head === "gr_circle") {
    const center = pointOf(childOf(node, "center"));
    const edge = pointOf(childOf(node, "end"));
    if (center === null || edge === null) return null;
    return { kind: "circle", points: [], center, radius: Math.hypot(edge.x - center.x, edge.y - center.y), layer, ref: "" };
  }
  if (head === "gr_arc") {
    const start = pointOf(childOf(node, "start"));
    const mid = pointOf(childOf(node, "mid"));
    const end = pointOf(childOf(node, "end"));
    if (start === null || end === null) return null;
    return { kind: "arc", points: mid === null ? [start, start, end] : [start, mid, end], layer, ref: "" };
  }
  return null;
}

function readZone(node: SExprNode[], netNames: ReadonlyMap<string, string>): BoardZone | null {
  const layer = layerOf(childOf(node, "layer"));
  const layers = layerListOf(childOf(node, "layers"));
  if (layer === "") return null;
  const net = netOf(childOf(node, "net"), netNames);
  const outline: BoardPoint[][] = [];
  for (const polygon of childrenOf(node, "polygon")) {
    const points = pointsOf(childOf(polygon, "pts"));
    if (points.length >= 3) outline.push(points);
  }
  const fills: BoardZoneFill[] = [];
  for (const filled of childrenOf(node, "filled_polygon")) {
    const points = pointsOf(childOf(filled, "pts"));
    if (points.length < 3) continue;
    const fillLayer = layerOf(childOf(filled, "layer"));
    fills.push({ layer: fillLayer === "" ? layer : fillLayer, points });
  }
  return { layer, layers: layers.length > 0 ? layers : [layer], netId: net.id, net: net.name, outline, fills };
}

/**
 * 把板文件读成板级模型。语法错误与「不是一个 (kicad_pcb)」都返回 `ok:false`，
 * 不抛异常——一块板打不开不该让整个面板白屏。
 */
export function parseBoardModel(text: string, file: string): BoardModel {
  const empty: BoardModel = {
    ok: false,
    error: "",
    file,
    copperLayers: [],
    netNames: new Map<string, string>(),
    footprints: [],
    pads: [],
    tracks: [],
    vias: [],
    zones: [],
    silk: [],
    graphics: [],
    texts: [],
    notes: [],
  };
  if (!text.includes("(kicad_pcb")) {
    return { ...empty, error: "没有找到 (kicad_pcb 块，文件可能被截断" };
  }
  let doc: SExprNode[];
  try {
    doc = parseSexpr(text);
  } catch (error) {
    return { ...empty, error: "读不懂这个 .kicad_pcb：" + (error instanceof Error ? error.message : String(error)) };
  }

  const draft: ModelDraft = {
    copperLayers: parseCopperLayers(doc),
    netNames: new Map<string, string>(),
    footprints: [],
    pads: [],
    tracks: [],
    vias: [],
    zones: [],
    silk: [],
    graphics: [],
    texts: [],
  };
  for (const item of doc) {
    if (!Array.isArray(item)) continue;
    if (atomOf(item, 0) !== "net") continue;
    const id = atomOf(item, 1);
    const name = atomOf(item, 2);
    if (id !== "" && /^\d+$/u.test(id)) draft.netNames.set(id, name);
  }

  let footprintIndex = 0;
  for (const item of doc) {
    if (!Array.isArray(item)) continue;
    const head = atomOf(item, 0);
    if (head === "footprint" || head === "module") {
      footprintIndex += 1;
      const read = readFootprint(item, "U" + String(footprintIndex), draft.netNames);
      draft.footprints.push(read.footprint);
      draft.pads.push(...read.pads);
      draft.silk.push(...read.silk);
      draft.texts.push(...read.texts);
      continue;
    }
    if (head === "segment" || head === "arc") {
      const start = pointOf(childOf(item, "start"));
      const end = pointOf(childOf(item, "end"));
      if (start === null || end === null) continue;
      const layer = layerOf(childOf(item, "layer"));
      const side = sideOfLayer(layer);
      if (side === "") continue;
      const width = numberOf(childOf(item, "width"), 1);
      const net = netOf(childOf(item, "net"), draft.netNames);
      draft.tracks.push({
        x1: start.x,
        y1: start.y,
        x2: end.x,
        y2: end.y,
        width: Number.isFinite(width) ? width : 0.2,
        layer,
        side,
        netId: net.id,
        net: net.name,
        isArc: head === "arc",
      });
      continue;
    }
    if (head === "via") {
      const at = pointOf(childOf(item, "at"));
      if (at === null) continue;
      const size = numberOf(childOf(item, "size"), 1);
      const drill = numberOf(childOf(item, "drill"), 1);
      const net = netOf(childOf(item, "net"), draft.netNames);
      draft.vias.push({
        x: at.x,
        y: at.y,
        size: Number.isFinite(size) ? size : 0.6,
        drill: Number.isFinite(drill) ? drill : 0.3,
        layers: layerListOf(childOf(item, "layers")),
        netId: net.id,
        net: net.name,
      });
      continue;
    }
    if (head === "zone") {
      const zone = readZone(item, draft.netNames);
      if (zone !== null) draft.zones.push(zone);
      continue;
    }
    if (head === "gr_text") {
      const text = atomOf(item, 1);
      const at = atOf(childOf(item, "at"));
      draft.texts.push({
        kind: "board",
        text,
        x: at.x,
        y: at.y,
        rotation: at.rotation,
        layer: layerOf(childOf(item, "layer")),
        ref: "",
        centered: false,
      });
      continue;
    }
    if (head === "gr_line" || head === "gr_rect" || head === "gr_arc" || head === "gr_circle" || head === "gr_poly") {
      const path = readGraphic(item);
      if (path !== null) draft.graphics.push(path);
    }
  }

  const notes: string[] = [];
  const outlinedOnly = draft.zones.filter((zone) => zone.fills.length === 0).length;
  if (outlinedOnly > 0) {
    notes.push(
      "有 " + String(outlinedOnly) + " 个铺铜区只有轮廓、没有填充（导出前没 refill）：按未铺铜处理，先跑一次 ecad_pcb_ipc action=refill 再体检。",
    );
  }
  return {
    ok: true,
    error: "",
    file,
    copperLayers: draft.copperLayers,
    netNames: draft.netNames,
    footprints: draft.footprints,
    pads: draft.pads,
    tracks: draft.tracks,
    vias: draft.vias,
    zones: draft.zones,
    silk: draft.silk,
    graphics: draft.graphics,
    texts: draft.texts,
    notes,
  };
}

export function readBoardModel(file: string): BoardModel {
  let text = "";
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      error: "读不到板子文件：" + message,
      file,
      copperLayers: [],
      netNames: new Map<string, string>(),
      footprints: [],
      pads: [],
      tracks: [],
      vias: [],
      zones: [],
      silk: [],
      graphics: [],
      texts: [],
      notes: [],
    };
  }
  return parseBoardModel(text, file);
}
