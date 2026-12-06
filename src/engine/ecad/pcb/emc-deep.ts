/**
 * EMC 进阶体检（S167）：差分对间距、回流路径、并行串扰。
 *
 * 三条判据都只在「几何能证明」的范围内成立：
 * - 差分对间距：同一对两条线的最近距离，太近做不出目标阻抗、太远就不成对；
 * - 回流路径：信号线在参考层上有多少投影点落在接地铺铜之外（没有铺铜就明说无法判断）；
 * - 串扰：同层两条不同网络、间距小于阈值且并行长度超过阈值的线段。
 *
 * 不做场强、不做阻抗仿真——那需要叠层介电常数与频域模型，板子里没有。
 */

import { parseBoardModel } from "./board-model.js";

export interface DeepSegment {
  readonly net: number;
  readonly netName: string;
  readonly layer: string;
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly width: number;
}

export interface DeepZone {
  readonly net: number;
  readonly netName: string;
  readonly layer: string;
  readonly points: { x: number; y: number }[];
}

export interface DiffPairSpacing {
  readonly id: string;
  readonly positive: string;
  readonly negative: string;
  readonly minMm: number;
  readonly layers: string[];
  readonly samples: number;
  readonly ok: boolean;
  readonly note: string;
}

export interface ReturnPathReport {
  readonly referenceLayer: string;
  readonly onPlane: number;
  readonly offPlane: number;
  readonly ratio: number;
  readonly ok: boolean;
  readonly note: string;
}

export interface CrosstalkRun {
  readonly aggressor: string;
  readonly victim: string;
  readonly layer: string;
  readonly parallelMm: number;
  readonly gapMm: number;
  readonly ok: boolean;
}

export interface DeepEmcFinding {
  readonly id: string;
  readonly severity: "info" | "warning";
  readonly message: string;
  readonly fix: string;
}

export interface DeepEmcReport {
  readonly ok: boolean;
  readonly error: string;
  readonly boardFile: string;
  readonly pairs: DiffPairSpacing[];
  readonly returnPaths: ReturnPathReport[];
  readonly crosstalk: CrosstalkRun[];
  readonly findings: DeepEmcFinding[];
  readonly notes: string[];
}

const EMPTY: DeepEmcReport = {
  ok: false,
  error: "",
  boardFile: "",
  pairs: [],
  returnPaths: [],
  crosstalk: [],
  findings: [],
  notes: [],
};

/** 差分对的命名后缀；顺序有意义，先长后短。 */
const PAIR_SUFFIXES: readonly (readonly [string, string])[] = [
  ["_POS", "_NEG"],
  ["_DP", "_DM"],
  ["_DP", "_DN"],
  ["_P", "_N"],
  ["+", "-"],
];

/** 这两条网络是不是同一对差分线：同一基准名、后缀一正一负。 */
function isPairOf(left: string, right: string): boolean {
  for (const [positive, negative] of PAIR_SUFFIXES) {
    if (!left.endsWith(positive) || !right.endsWith(negative)) continue;
    if (left.slice(0, left.length - positive.length) === right.slice(0, right.length - negative.length)) return true;
  }
  return false;
}

/** 并行串扰的默认阈值：间距 < 0.2 mm、并行长度 ≥ 10 mm。 */
const GAP_MM = 0.2;
const PARALLEL_MM = 10;

export function analyzeEmcDeep(pcbText: string, boardFile: string): DeepEmcReport {
  try {
    const parsed = parseBoard(pcbText);
    if (!parsed.ok) return { ...EMPTY, boardFile, error: parsed.error };
    const notes = [...parsed.notes];
    const pairs = analyzePairs(parsed.segments, parsed.netNames);
    const returnPaths = analyzeReturnPaths(parsed.segments, parsed.zones, parsed.netNames);
    const crosstalk = analyzeCrosstalk(parsed.segments);
    const findings: DeepEmcFinding[] = [];
    for (const pair of pairs) {
      if (pair.samples === 0) continue;
      if (!pair.ok) {
        findings.push({
          id: "emc.pair-spacing",
          severity: "warning",
          message:
            "差分对 " + pair.id + " 最近间距 " + String(pair.minMm) + " mm" +
            (pair.minMm < 0.1 ? "（太近：做不出目标阻抗，也容易蚀刻偏差）" : "（太远：两条线不耦合，差分意义有限）"),
          fix: "按叠层算出的目标间距重布这对线（ecad_stackup 给的是单端线宽，差分间距按目标阻抗另算）",
        });
      }
    }
    for (const path of returnPaths) {
      if (!path.ok) {
        findings.push({
          id: "emc.return-path-gap",
          severity: "warning",
          message:
            "信号线在参考层 " + path.referenceLayer + " 上有 " + String(Math.round(path.ratio * 100)) + "% 的采样点落在铺铜外" +
            (path.offPlane === 0 ? "" : "（" + String(path.offPlane) + " / " + String(path.onPlane + path.offPlane) + "）"),
          fix: "补铺铜或调整走线，让每条高速线在参考层上都有连续的接地面",
        });
      }
    }
    for (const run of crosstalk) {
      if (run.ok) continue;
      findings.push({
        id: "emc.crosstalk",
        severity: "warning",
        message: "串扰风险：" + run.aggressor + " 与 " + run.victim + " 在 " + run.layer + " 并行 " + String(run.parallelMm) + " mm，间距 " + String(run.gapMm) + " mm",
        fix: "拉开间距到 3 倍线宽以上，或在中间加一根地线做隔离",
      });
    }
    if (parsed.segments.length === 0) notes.push("这块板没有走线：没什么可量的。");
    if (parsed.zones.length === 0 && !notes.some((note) => note.includes("只有轮廓"))) notes.push("板上没有铺铜区：回流路径无法判断，不当作合格。");
    return {
      ok: true,
      error: "",
      boardFile,
      pairs,
      returnPaths,
      crosstalk,
      findings,
      notes,
    };
  } catch (error) {
    return { ...EMPTY, boardFile, error: "读不动这块板子：" + (error instanceof Error ? error.message : String(error)) };
  }
}

export function readEmcDeep(boardFile: string, readText: (file: string) => string): DeepEmcReport {
  try {
    return analyzeEmcDeep(readText(boardFile), boardFile);
  } catch (error) {
    return { ...EMPTY, boardFile, error: "读不到板子文件：" + (error instanceof Error ? error.message : String(error)) };
  }
}

interface ParsedBoard {
  readonly ok: boolean;
  readonly error: string;
  readonly segments: DeepSegment[];
  readonly zones: DeepZone[];
  readonly netNames: Map<number, string>;
  readonly notes: string[];
}

function parseBoard(pcbText: string): ParsedBoard {
  const notes: string[] = [];
  const model = parseBoardModel(pcbText, "");
  // 旧实现先把 net 表扫出来再判成败，所以失败结果里也带着它；模型判失败时不再产出网络表，
  // 这里按旧正则补一遍，保证失败分支的 netNames 与旧版一致。
  const netNames = new Map<number, string>();
  if (model.ok) {
    for (const [id, name] of model.netNames) {
      const netId = Number(id);
      // 模型只收 /^\d+$/ 的编号，这里再挡一次脏数据，避免 NaN 当键。
      if (Number.isFinite(netId)) netNames.set(netId, name);
    }
  } else {
    for (const match of pcbText.matchAll(/\bnet\s+(\d+)\s+"([^"]*)"/gu)) {
      netNames.set(Number(match[1]), match[2] as string);
    }
  }
  const segments: DeepSegment[] = [];
  for (const track of model.tracks) {
    // 旧实现只遍历 (segment …)，(arc …) 一律不认；模型把两者都收进 tracks，这里按 isArc 丢掉。
    // 模型的 tracks 只收铜层线段；旧实现不挑层（丝印/板框层上的 segment 也收），那些层上没有铜线，按模型口径即可。
    if (track.isArc) continue;
    segments.push({
      // 模型的 netId 是字符串，空串表示没写 net；旧实现这时给 net=0。
      net: track.netId === "" ? 0 : Number(track.netId),
      netName: track.net,
      layer: track.layer,
      x1: track.x1,
      y1: track.y1,
      x2: track.x2,
      y2: track.y2,
      // 旧实现 width 缺省 0.25，模型缺 width 时已落成 0.2，投影层分不出「没写」与「写了 0.2」。
      // KiCad 导出的 segment 一定写 width，只有手改过的畸形文件才会在这里分叉。
      width: track.width,
    });
  }
  // 只认**已填充**的铜：`(polygon …)` 是铺铜的边界，`(filled_polygon …)` 才是真的铜皮，
  // 模型也只把后者收进 zone.fills（点数不足 3 的 fill 在模型里就已经丢掉，所以只剩小 fill 的 zone 会落进「只有轮廓」那一类）。
  // 只有轮廓没有填充的板子（导出前没 refill）按未铺铜处理，并明说该先 refill。
  const zones: DeepZone[] = [];
  let outlinedZones = 0;
  for (const zone of model.zones) {
    // 模型在 zone 缺 (layer …) 时整块丢弃，等价旧实现的 continue。
    if (zone.fills.length === 0) {
      outlinedZones += 1;
      continue;
    }
    const netId = zone.netId === "" ? 0 : Number(zone.netId);
    for (const fill of zone.fills) {
      zones.push({
        net: netId,
        netName: zone.net,
        // 旧实现 layer 先取 fill 自己的、没有再退回 zone 的；模型的 fill.layer 已按这个口径回填。
        layer: fill.layer,
        points: fill.points.map((point) => ({ x: point.x, y: point.y })),
      });
    }
  }
  if (outlinedZones > 0) notes.push("有 " + String(outlinedZones) + " 个铺铜区只有轮廓、没有填充（导出前没 refill）：按未铺铜处理，先跑一次 ecad_pcb_ipc action=refill 再体检。");
  if (!model.ok) {
    // 旧实现只把「文本里没有 (kicad_pcb」判成失败；模型还会在 sexpr 读不懂时失败，两种都按旧文案返回。
    // 不直接用 model.error：它写的是「没有找到 (kicad_pcb 块」，比旧文案少「完整的」三个字。
    return { ok: false, error: "没有找到完整的 (kicad_pcb 块，文件可能被截断", segments: [], zones: [], netNames, notes };
  }
  if (pcbText.indexOf("(segment") >= 0 && segments.length === 0) {
    notes.push("有 segment 块但没解析出坐标：格式可能不是 KiCad 10。");
  }
  return { ok: true, error: "", segments, zones, netNames, notes };
}

function analyzePairs(segments: readonly DeepSegment[], netNames: Map<number, string>): DiffPairSpacing[] {
  const names = new Set<string>();
  for (const segment of segments) if (segment.netName !== "") names.add(segment.netName);
  for (const name of netNames.values()) if (name !== "") names.add(name);
  const pairs: DiffPairSpacing[] = [];
  const used = new Set<string>();
  for (const [positive, negative] of PAIR_SUFFIXES) {
    for (const name of names) {
      if (!name.endsWith(positive)) continue;
      const base = name.slice(0, name.length - positive.length);
      const counterpart = base + negative;
      if (!names.has(counterpart)) continue;
      const id = base === "" ? name : base;
      if (used.has(id)) continue;
      used.add(id);
      const pSegments = segments.filter((segment) => segment.netName === name);
      const nSegments = segments.filter((segment) => segment.netName === counterpart);
      const layers = [...new Set([...pSegments, ...nSegments].map((segment) => segment.layer))].sort();
      let minMm = Number.POSITIVE_INFINITY;
      let samples = 0;
      for (const a of pSegments) {
        for (const b of nSegments) {
          if (a.layer !== b.layer) continue;
          const distance = segmentDistance(a, b);
          samples += 1;
          if (distance < minMm) minMm = distance;
        }
      }
      if (samples === 0) {
        pairs.push({ id, positive: name, negative: counterpart, minMm: 0, layers, samples: 0, ok: false, note: "两条线没有画在同一个层上" });
        continue;
      }
      const rounded = Math.round(minMm * 1000) / 1000;
      const ok = rounded >= 0.1 && rounded <= 1;
      pairs.push({
        id,
        positive: name,
        negative: counterpart,
        minMm: rounded,
        layers,
        samples,
        ok,
        note: ok ? "" : rounded < 0.1 ? "两条线贴得太近" : "两条线离得太远，没有耦合",
      });
    }
  }
  return pairs;
}

function analyzeReturnPaths(
  segments: readonly DeepSegment[],
  zones: readonly DeepZone[],
  netNames: Map<number, string>,
): ReturnPathReport[] {
  const groundZones = zones.filter((zone) => isGroundNet(zone.netName));
  if (groundZones.length === 0) return [];
  const planeLayers = [...new Set(groundZones.map((zone) => zone.layer))];
  const reports: ReturnPathReport[] = [];
  for (const planeLayer of planeLayers) {
    const polygons = groundZones.filter((zone) => zone.layer === planeLayer).map((zone) => zone.points);
    // 离这层最近的信号层：外层取相邻内层，内层取上下相邻的信号层。
    const signalLayer = adjacentSignalLayer(planeLayer);
    const tracks = segments.filter((segment) => segment.layer === signalLayer);
    if (tracks.length === 0) continue;
    let onPlane = 0;
    let offPlane = 0;
    for (const track of tracks) {
      const length = Math.hypot(track.x2 - track.x1, track.y2 - track.y1);
      const steps = Math.max(1, Math.ceil(length));
      for (let index = 0; index <= steps; index += 1) {
        const t = index / steps;
        const x = track.x1 + (track.x2 - track.x1) * t;
        const y = track.y1 + (track.y2 - track.y1) * t;
        if (polygons.some((polygon) => pointInPolygon(x, y, polygon))) onPlane += 1;
        else offPlane += 1;
      }
    }
    const total = onPlane + offPlane;
    if (total === 0) continue;
    const ratio = offPlane / total;
    reports.push({
      referenceLayer: planeLayer,
      onPlane,
      offPlane,
      ratio: Math.round(ratio * 1000) / 1000,
      ok: ratio <= 0.2,
      note: signalLayer,
    });
  }
  void netNames;
  return reports;
}

function analyzeCrosstalk(segments: readonly DeepSegment[]): CrosstalkRun[] {
  const runs: CrosstalkRun[] = [];
  for (let i = 0; i < segments.length; i += 1) {
    const a = segments[i] as DeepSegment;
    if (a.netName === "") continue;
    for (let j = i + 1; j < segments.length; j += 1) {
      const b = segments[j] as DeepSegment;
      if (a.layer !== b.layer || a.net === b.net || b.netName === "") continue;
      // 差分对内部两条线本来就贴着走：那是设计意图，不算串扰；串扰只看「与别的网络并行」。
      if (isPairOf(a.netName, b.netName) || isPairOf(b.netName, a.netName)) continue;
      const gap = segmentDistance(a, b);
      if (gap >= GAP_MM) continue;
      const parallel = parallelRun(a, b);
      if (parallel < PARALLEL_MM) continue;
      runs.push({
        aggressor: a.netName,
        victim: b.netName,
        layer: a.layer,
        parallelMm: Math.round(parallel * 10) / 10,
        gapMm: Math.round(gap * 1000) / 1000,
        ok: false,
      });
    }
  }
  runs.sort((left, right) => right.parallelMm - left.parallelMm);
  // 同一对网络只留最严重的一条，避免刷屏。
  const seen = new Set<string>();
  const unique: CrosstalkRun[] = [];
  for (const run of runs) {
    const key = [run.aggressor, run.victim].sort().join("|") + "|" + run.layer;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(run);
    if (unique.length >= 10) break;
  }
  return unique;
}

/** 两条平行线沿走向的重叠长度（mm）。 */
function parallelRun(a: DeepSegment, b: DeepSegment): number {
  const dx = a.x2 - a.x1;
  const dy = a.y2 - a.y1;
  const length = Math.hypot(dx, dy);
  if (length < 1e-6) return 0;
  const ux = dx / length;
  const uy = dy / length;
  const project = (x: number, y: number): number => (x - a.x1) * ux + (y - a.y1) * uy;
  const ta1 = 0;
  const ta2 = length;
  const tb1 = project(b.x1, b.y1);
  const tb2 = project(b.x2, b.y2);
  const overlap = Math.min(Math.max(ta1, ta2), Math.max(tb1, tb2)) - Math.max(Math.min(ta1, ta2), Math.min(tb1, tb2));
  if (overlap <= 0) return 0;
  // 方向必须大致相同：反向并行的投影重叠是负值，上面已经排除；再查一次点积。
  const bLength = Math.hypot(b.x2 - b.x1, b.y2 - b.y1);
  if (bLength < 1e-6) return 0;
  const dot = ((b.x2 - b.x1) * ux + (b.y2 - b.y1) * uy) / bLength;
  return Math.abs(dot) < 0.9 ? 0 : overlap;
}

function segmentDistance(a: DeepSegment, b: DeepSegment): number {
  const d1 = pointSegmentDistance(a.x1, a.y1, b);
  const d2 = pointSegmentDistance(a.x2, a.y2, b);
  const d3 = pointSegmentDistance(b.x1, b.y1, a);
  const d4 = pointSegmentDistance(b.x2, b.y2, a);
  return Math.min(d1, d2, d3, d4);
}

function pointSegmentDistance(px: number, py: number, segment: DeepSegment): number {
  const dx = segment.x2 - segment.x1;
  const dy = segment.y2 - segment.y1;
  const lengthSquared = dx * dx + dy * dy;
  if (lengthSquared < 1e-12) return Math.hypot(px - segment.x1, py - segment.y1);
  let t = ((px - segment.x1) * dx + (py - segment.y1) * dy) / lengthSquared;
  if (t < 0) t = 0;
  if (t > 1) t = 1;
  return Math.hypot(px - (segment.x1 + dx * t), py - (segment.y1 + dy * t));
}

function pointInPolygon(x: number, y: number, polygon: readonly { x: number; y: number }[]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i, i += 1) {
    const pi = polygon[i] as { x: number; y: number };
    const pj = polygon[j] as { x: number; y: number };
    if (pi.y > y !== pj.y > y && x < ((pj.x - pi.x) * (y - pi.y)) / (pj.y - pi.y) + pi.x) inside = !inside;
  }
  return inside;
}

function isGroundNet(name: string): boolean {
  return /^(?:GND|AGND|DGND|VSS|GND\d*|EARTH)$/u.test(name.trim());
}

function adjacentSignalLayer(planeLayer: string): string {
  if (planeLayer === "In1.Cu") return "F.Cu";
  if (planeLayer === "In2.Cu") return "B.Cu";
  if (planeLayer === "In3.Cu") return "In4.Cu";
  if (planeLayer === "In4.Cu") return "In3.Cu";
  return "F.Cu";
}
