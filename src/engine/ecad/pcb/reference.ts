/**
 * 双向参考面复核（S231）。
 *
 * 外部技能文档 §7.4 的两问：新走线是不是跨过了参考面的缺口（回流路径断在半路），
 * 新增的铜/孔是不是把邻层的参考面割开了。这两件事 DRC 都不管——DRC 只问「铜到铜的
 * 间距够不够」，不问「这条线的回流有没有地方走」。
 *
 * 判据只有两种，都必须有真实几何才成立：
 *   1. 一条信号走线的两端与中点，投影到相邻平面层上，至少有一个平面层把三点全盖住；
 *      一个都盖不住 = 跨缺口。
 *   2. 过孔或走线离平面铺铜的边界太近（0.2–0.6 mm 之间）= 回流被这条通道挤窄。
 *
 * 内层几何直接从板子文本里读：`scene.ts` 只解析外层，平面层恰恰全在内层。
 */

import { readFileSync } from "node:fs";
import { parseBoardModel } from "./board-model.js";
import { coverageOf } from "./coverage.js";

export interface ReferencePoint {
  readonly x: number;
  readonly y: number;
}

export interface ReferencePlane {
  readonly layer: string;
  readonly net: string;
  readonly polygons: readonly (readonly ReferencePoint[])[];
}

export interface ReferenceFinding {
  readonly id: string;
  readonly severity: "warning" | "info";
  readonly message: string;
  readonly fix: string;
  readonly net: string;
  readonly at: ReferencePoint;
}

export interface ReferenceStats {
  readonly segments: number;
  readonly checked: number;
  readonly gaps: number;
  readonly viaNearEdges: number;
  readonly trackNearEdges: number;
}

export interface ReferenceReport {
  readonly ok: boolean;
  readonly error: string;
  readonly boardFile: string;
  readonly planes: readonly { layer: string; net: string; polygons: number }[];
  readonly stats: ReferenceStats;
  readonly findings: readonly ReferenceFinding[];
  readonly notes: readonly string[];
}

export interface ReferenceOptions {
  /** 过孔离平面边界多近算「挤窄回流」，默认 0.2 mm 起、0.6 mm 止。 */
  readonly viaNearMinMm?: number;
  readonly viaNearMaxMm?: number;
  /** 走线离平面边界多近算风险，默认 0.3 mm。 */
  readonly trackNearMm?: number;
}

export const EMPTY_REFERENCE: ReferenceReport = {
  ok: false,
  error: "",
  boardFile: "",
  planes: [],
  stats: { segments: 0, checked: 0, gaps: 0, viaNearEdges: 0, trackNearEdges: 0 },
  findings: [],
  notes: [],
};

interface Segment {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly layer: string;
  readonly net: string;
}

interface Via {
  readonly x: number;
  readonly y: number;
  readonly net: string;
}

interface Parsed {
  readonly copper: string[];
  readonly planes: ReferencePlane[];
  readonly segments: Segment[];
  readonly vias: Via[];
}

const POWER = /(?:GND|AGND|DGND|PGND|VCC|VDD|VBUS|VIN|VBAT|VSYS|V3V3|3V3|3\.3V|5V|12V|AVDD|DVDD)/iu;

/**
 * 读板子：先过 `board-model.ts` 的统一解析，再投影成本模块要的四张表。
 *
 * 投影按旧口径逐条保留，不跟共享模型对齐：
 *   - `copper` 仍走 `coverageOf`：它取「.Cu 名字最多的那个 `(layers …)` 块」（可能命中封装层表），
 *     模型取板级根节点的第一份层表；正常板子两者相同，截断或没有板级层表的文件才会分叉，
 *     而相邻层判定依赖这个顺序，所以不换。
 *   - 只认 `(segment …)`：`arc` 是后来的写法，旧统计里没有它，参考面复核也只算直线段。
 *   - 只认 `filled_polygon`：只有轮廓、没 refill 的铺铜区整条丢弃（没有填充就不是参考面）。
 *   - 未声明的网络退化成编号字符串：`(net 3)` 查不到名字时旧实现给 "3"，模型记成 net 空串 + netId。
 *   - 旧实现按带引号的 `(layer "X.Cu")` 取层名，模型已丢掉引号信息，这里一律按裸层名判 `.Cu` 后缀。
 */
function parseBoard(text: string): Parsed {
  const model = parseBoardModel(text, "");
  // 旧实现从不抛错：读不懂的板子就是一串空结果，由调用方按 copper 为空报「没有读到铜层表」。
  if (!model.ok) return { copper: [], planes: [], segments: [], vias: [] };

  const copper = coverageOf(text).layers.map((layer) => layer.name);
  // 查不到名字的网络退回编号字符串，是旧行为的硬要求；模型把这种情况记成 net 空串 + netId。
  const netName = (net: string, netId: string): string => (net !== "" ? net : (netId !== "" ? netId : ""));

  const planes: ReferencePlane[] = [];
  for (const zone of model.zones) {
    if (!zone.layer.endsWith(".Cu")) continue;
    if (zone.fills.length === 0) continue;
    // 旧实现在 zone 块里扫全部 filled_polygon，不看每个填充自己的层；这里照旧全收。
    const polygons: ReferencePoint[][] = [];
    for (const fill of zone.fills) {
      if (fill.points.length < 3) continue;
      polygons.push(fill.points.map((point) => ({ x: point.x, y: point.y })));
    }
    if (polygons.length === 0) continue;
    planes.push({ layer: zone.layer, net: netName(zone.net, zone.netId), polygons });
  }

  const segments: Segment[] = [];
  for (const track of model.tracks) {
    if (track.isArc) continue;
    if (!track.layer.endsWith(".Cu")) continue;
    segments.push({
      x1: track.x1,
      y1: track.y1,
      x2: track.x2,
      y2: track.y2,
      layer: track.layer,
      net: netName(track.net, track.netId),
    });
  }

  const vias: Via[] = [];
  for (const via of model.vias) {
    vias.push({ x: via.x, y: via.y, net: netName(via.net, via.netId) });
  }

  return { copper, planes, segments, vias };
}

/** 点在多边形内（射线法；边界上算在内，这样「贴着边」不会被当成缺口）。 */
export function inside(polygon: readonly ReferencePoint[], point: ReferencePoint): boolean {
  let result = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i, i += 1) {
    const a = polygon[i];
    const b = polygon[j];
    if (a === undefined || b === undefined) continue;
    if (onEdge(a, b, point)) return true;
    const crosses = a.y > point.y !== b.y > point.y;
    if (!crosses) continue;
    const x = ((b.x - a.x) * (point.y - a.y)) / (b.y - a.y) + a.x;
    if (point.x < x) result = !result;
  }
  return result;
}

function onEdge(a: ReferencePoint, b: ReferencePoint, point: ReferencePoint): boolean {
  const cross = (b.x - a.x) * (point.y - a.y) - (b.y - a.y) * (point.x - a.x);
  if (Math.abs(cross) > 1e-6) return false;
  const dot = (point.x - a.x) * (b.x - a.x) + (point.y - a.y) * (b.y - a.y);
  if (dot < 0) return false;
  const length = (b.x - a.x) ** 2 + (b.y - a.y) ** 2;
  return dot <= length;
}

/** 点到多边形边界的最近距离（不在多边形内时是「离最近的铜边多远」，在内时同理）。 */
export function distanceToPolygon(polygon: readonly ReferencePoint[], point: ReferencePoint): number {
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i, i += 1) {
    const a = polygon[j];
    const b = polygon[i];
    if (a === undefined || b === undefined) continue;
    best = Math.min(best, distanceToSegment(a, b, point));
  }
  return best;
}

function distanceToSegment(a: ReferencePoint, b: ReferencePoint, point: ReferencePoint): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const length = dx * dx + dy * dy;
  if (length === 0) return Math.hypot(point.x - a.x, point.y - a.y);
  const t = Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / length));
  return Math.hypot(point.x - (a.x + t * dx), point.y - (a.y + t * dy));
}

function covered(plane: ReferencePlane, point: ReferencePoint): boolean {
  return plane.polygons.some((polygon) => inside(polygon, point));
}

function adjacentPlanes(parsed: Parsed, layer: string): ReferencePlane[] {
  const index = parsed.copper.indexOf(layer);
  if (index < 0) return [];
  const planes = parsed.planes.filter((plane) => plane.layer !== layer);
  // 只看相邻的两层：跨两层的参考面在常规叠层里不存在（板厚远大于回流扩散半径）。
  return planes.filter((plane) => Math.abs(parsed.copper.indexOf(plane.layer) - index) === 1);
}

/** 走线两端与中点在相邻平面层上是否都被铜盖住；一个平面层盖住三点就算有回流路径。 */
export function analyzeReference(text: string, options: ReferenceOptions = {}): ReferenceReport {
  const parsed = parseBoard(text);
  if (parsed.copper.length === 0) {
    return { ...EMPTY_REFERENCE, error: "没有读到铜层表：先确认 .kicad_pcb 完整" };
  }
  const findings: ReferenceFinding[] = [];
  const notes: string[] = [];
  const trackNearMm = options.trackNearMm ?? 0.3;
  const viaNearMinMm = options.viaNearMinMm ?? 0.2;
  const viaNearMaxMm = options.viaNearMaxMm ?? 0.6;

  if (parsed.planes.length === 0) {
    notes.push("没有已填充的铺铜平面层：这块板只靠走线回流，双向参考面无从判起。");
  }

  let checked = 0;
  let gaps = 0;
  let trackNearEdges = 0;
  for (const segment of parsed.segments) {
    if (POWER.test(segment.net)) continue;
    const planes = adjacentPlanes(parsed, segment.layer);
    if (planes.length === 0) continue;
    checked += 1;
    const mid: ReferencePoint = { x: (segment.x1 + segment.x2) / 2, y: (segment.y1 + segment.y2) / 2 };
    // 沿线取五个点：只看两端会漏掉中段穿洞，只看中点会漏掉端点出界。
    const probes: ReferencePoint[] = [0, 0.25, 0.5, 0.75, 1].map((ratio) => ({
      x: segment.x1 + (segment.x2 - segment.x1) * ratio,
      y: segment.y1 + (segment.y2 - segment.y1) * ratio,
    }));
    const coverage = planes.reduce(
      (best, plane) => Math.max(best, probes.filter((point) => covered(plane, point)).length / probes.length),
      0,
    );
    const hasPath = coverage === 1;
    if (!hasPath && coverage >= 0.6) {
      // 大半在平面上、只擦过缺口：回流还能绕，记 info，不当告警。
      findings.push({
        id: "reference.partial-gap",
        severity: "info",
        message: "走线 " + (segment.net === "" ? "（未命名网络）" : "[" + segment.net + "]") + " 在 " + segment.layer
          + " 上擦过参考面缺口（沿线 " + String(Math.round(coverage * 100)) + "% 有平面覆盖）",
        fix: "缺口处补铺铜或缝合过孔；这条线的回流还能绕，但余量变少。",
        net: segment.net,
        at: mid,
      });
      continue;
    }
    if (!hasPath) {
      gaps += 1;
      findings.push({
        id: "reference.gap",
        severity: "warning",
        message:
          "走线 " + (segment.net === "" ? "（未命名网络）" : "[" + segment.net + "]") + " 在 " + segment.layer + " 上跨出参考面："
          + "相邻平面层盖不住这条线的两端与中点，回流只能绕远",
        fix: "要么把这条线移回平面覆盖范围内，要么在缺口处补一小片铺铜/缝合过孔，或把这条线换到有完整参考面的层。",
        net: segment.net,
        at: mid,
      });
      continue;
    }
    // 贴着平面边界走：回流通道被挤窄，但不一定断——记 info。
    const nearest = Math.min(
      ...planes.flatMap((plane) =>
        plane.polygons.map((polygon) => distanceToPolygon(polygon, mid)),
      ),
    );
    if (Number.isFinite(nearest) && nearest < trackNearMm) {
      trackNearEdges += 1;
      findings.push({
        id: "reference.track-near-edge",
        severity: "info",
        message: "走线 " + (segment.net === "" ? "（未命名网络）" : "[" + segment.net + "]") + " 离平面铺铜边界只有 "
          + nearest.toFixed(2) + " mm：回流路径在这里变窄",
        fix: "把线往平面中心挪一点，或在边界外侧补缝合过孔。",
        net: segment.net,
        at: mid,
      });
    }
  }

  let viaNearEdges = 0;
  for (const via of parsed.vias) {
    if (POWER.test(via.net)) continue;
    for (const plane of parsed.planes) {
      for (const polygon of plane.polygons) {
        if (!inside(polygon, via)) continue;
        const distance = distanceToPolygon(polygon, via);
        if (distance >= viaNearMinMm && distance <= viaNearMaxMm) {
          viaNearEdges += 1;
          findings.push({
            id: "reference.via-near-edge",
            severity: "info",
            message: "过孔 " + (via.net === "" ? "（未命名网络）" : "[" + via.net + "]") + " 离 " + plane.layer
              + " 的铺铜边界 " + distance.toFixed(2) + " mm：孔环与平面之间只剩一条窄缝",
            fix: "把过孔往平面中心挪，或在该处补缝合过孔把窄缝填上。",
            net: via.net,
            at: { x: via.x, y: via.y },
          });
        }
      }
    }
  }

  if (checked === 0 && parsed.planes.length > 0) {
    notes.push("没有需要复核的信号走线：要么只有电源网，要么外层没有走线。");
  }
  if (gaps >= 20) notes.push("缺口 " + String(gaps) + " 处：多数是铺铜没铺满整板造成的局部缺口，逐条列在下面，按告警处理。");
  notes.push("只按相邻铜层判参考面；跨两层的回流路径在常规叠层里不存在。");
  notes.push("贴边与过孔近边都记 info：它们影响回流余量，但本身不构成断路。");

  return {
    // 判定口径：跨出参考面的走线（warning）就是 0 条才算过；贴边类只记 info，不影响 ok。
    ok: gaps === 0,
    error: "",
    boardFile: "",
    planes: parsed.planes.map((plane) => ({ layer: plane.layer, net: plane.net, polygons: plane.polygons.length })),
    stats: {
      segments: parsed.segments.length,
      checked,
      gaps,
      viaNearEdges,
      trackNearEdges,
    },
    findings,
    notes,
  };
}

/** 读板子再复核；文件读不到时给出原因而不是空报告。 */
export function readReference(boardFile: string, options: ReferenceOptions = {}): ReferenceReport {
  let text = "";
  try {
    text = readFileSync(boardFile, "utf8");
  } catch (error) {
    return { ...EMPTY_REFERENCE, boardFile, error: "读不到板子文件：" + (error instanceof Error ? error.message : String(error)) };
  }
  const report = analyzeReference(text, options);
  return { ...report, boardFile: report.ok ? boardFile : "" };
}
