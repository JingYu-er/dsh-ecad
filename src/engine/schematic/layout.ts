/**
 * 原理图模块框图的布局（S247）。
 *
 * 布局是纯函数（块 + 连线 → 坐标 + 折线 + 标签），与渲染无关。放在服务端算、面板只负责画，
 * 是因为「看着乱不乱」必须能离线钉住：压在框上、线穿框、标签飘到画布外，都要有断言。
 *
 * 为什么换掉环形（S90/S101）：环形按序号摆角度，框宽又随文字变，摆到第 7、8 个就开始互相压；
 * 连线绕半圈，标签落在空白处。参考 dsh-diagram 的做法改成**分层**：主控固定第 0 列，
 * 其余按 BFS 深度往右，列内按邻居的垂直中心排序（两遍 barycenter）。星形拓扑于是变成
 * 「左一列主控、右一列外设」，连线同向横进横出，不会交叉。
 *
 * 走线只走「通道」，不穿过任何框：
 * - 前向（目标在右边）：右边缘出、目标左边缘进，竖段落在两列之间的间隙里；
 * - 反向（图纸把外设写成 from，目标在左边）：从两侧底边出，走全图下方的通道再上去。
 *   为什么不走左外侧：横向那一段一定要跨过中间的列，只能从框的上方或下方绕；
 * - 同列（环上的邻居）：两侧右边缘出，绕该列右外侧。
 */

import type { SchBlock, SchLink, SchematicDiagram } from "./model.js";

/** 连线落在框的哪条边上。 */
export type DiagramSide = "left" | "right" | "bottom";

/** 一个模块框：坐标之外把 block 原样带着，渲染侧不用再回查。 */
export interface DiagramLayoutBox {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly block: SchBlock;
}

/** 一条连线：d 是算好的 SVG 路径，ports 是两端落在框边上的点。 */
export interface DiagramLayoutPath {
  readonly key: string;
  readonly label: string;
  readonly d: string;
  readonly lx: number;
  readonly ly: number;
  readonly anchor: "middle" | "start" | "end";
  readonly dx: number;
  readonly ports: readonly { readonly x: number; readonly y: number }[];
}

export interface DiagramLayout {
  /** 用的哪种摆法：中心辐射 / 分层 / 空图（测试与面板都靠它区分）。 */
  readonly kind: "hub" | "layered" | "empty";
  readonly width: number;
  readonly height: number;
  readonly boxW: number;
  readonly boxH: number;
  readonly columns: number;
  readonly boxes: readonly DiagramLayoutBox[];
  readonly paths: readonly DiagramLayoutPath[];
}

const BOX_H = 62;
const BOX_W = 200;
/** 列间距：要放得下折线的竖段（还要留标签的余地），否则线会贴着框走。 */
const GAP_X = 86;
const GAP_Y = 26;
const MARGIN = 26;
/** 同一段间隙里多条折线各占一条竖通道，避免多根线压成一根。 */
const LANE = 12;
/** 从框边先直着出来一小段再折：线看起来是从框「引出来」的，不是斜着擦过去。 */
const STUB = 16;
const RADIUS = 8;
/** 端口不贴框角：上下各留 14 px，箭头/圆点才不会被圆角切掉。 */
const SIDE_PAD = 14;
/** 反向边在图形下方留出的第一层通道高度。 */
const UNDER = 18;
const MIN_W = 96;
const MAX_W = 236;

/**
 * 框宽跟着文字走：两个字的「主控」不该占一个能放八个字的框。
 * 每个字符按 13 px 估——框里还有「12 个元件」那一行，宁可略宽也不要折行。
 */
function labelWidth(label: string): number {
  const chars = [...label].length;
  return Math.max(MIN_W, Math.min(MAX_W, 34 + chars * 13));
}

interface Placed {
  readonly block: SchBlock;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 直角折线 + 圆角：把拐点换成半径 8 的二次贝塞尔，线看起来是「走」过去的，不是硬折。 */
function roundedPath(points: readonly { x: number; y: number }[]): string {
  const first = points[0];
  if (first === undefined) return "";
  let d = `M ${first.x} ${first.y}`;
  for (let i = 1; i < points.length; i += 1) {
    const prev = points[i - 1];
    const curr = points[i];
    if (prev === undefined || curr === undefined) continue;
    const next = points[i + 1];
    if (next === undefined) {
      d += ` L ${curr.x} ${curr.y}`;
      continue;
    }
    const inX = curr.x - prev.x;
    const inY = curr.y - prev.y;
    const outX = next.x - curr.x;
    const outY = next.y - curr.y;
    const inLen = Math.hypot(inX, inY);
    const outLen = Math.hypot(outX, outY);
    if (inLen < 1 || outLen < 1 || Math.abs(inX * outY - inY * outX) < 0.01) {
      d += ` L ${curr.x} ${curr.y}`;
      continue;
    }
    const r = Math.min(RADIUS, inLen / 2, outLen / 2);
    const ax = curr.x - (inX / inLen) * r;
    const ay = curr.y - (inY / inLen) * r;
    const bx = curr.x + (outX / outLen) * r;
    const by = curr.y + (outY / outLen) * r;
    d += ` L ${ax} ${ay} Q ${curr.x} ${curr.y} ${bx} ${by}`;
  }
  return d;
}

/** 连线的三种走向：往右、往左、同列。 */
type EdgeKind = "forward" | "backward" | "same";

interface EdgePlan {
  readonly key: string;
  readonly label: string;
  readonly from: Placed;
  readonly to: Placed;
  readonly kind: EdgeKind;
  readonly fromSide: DiagramSide;
  readonly toSide: DiagramSide;
  fromT: number;
  toT: number;
  /** 通道偏移：前向/同列是横向偏移，反向是「在图形下方第几层」。 */
  lane: number;
}

/**
 * 计算模块框图布局。
 *
 * 纯函数：同样的输入永远得到同样的输出。断言（test/diagram-layout-units.test.mjs）盯着三件事：
 * 框之间不许重叠、线的两端必须落在框边上、线的每一段不许穿过任何一个框。
 */
export function layoutDiagram(diagram: SchematicDiagram | null | undefined): DiagramLayout {
  const empty: DiagramLayout = { kind: "empty", width: 360, height: 240, boxW: BOX_W, boxH: BOX_H, columns: 0, boxes: [], paths: [] };
  const blocks = (diagram?.blocks ?? []).filter((block) => typeof block?.id === "string" && block.id !== "");
  if (blocks.length === 0) return empty;
  const byId = new Map<string, SchBlock>();
  for (const block of blocks) if (!byId.has(block.id)) byId.set(block.id, block);
  const links = (diagram?.links ?? []).filter((link) => link.from !== link.to && byId.has(link.from) && byId.has(link.to));

  // 邻接：分层用无向边，否则「外设 → 主控」这种写法会把主控排到主控右边去。
  const neighbours = new Map<string, string[]>();
  const degree = new Map<string, number>();
  for (const id of byId.keys()) {
    neighbours.set(id, []);
    degree.set(id, 0);
  }
  for (const link of links) {
    neighbours.get(link.from)?.push(link.to);
    neighbours.get(link.to)?.push(link.from);
    degree.set(link.from, (degree.get(link.from) ?? 0) + 1);
    degree.set(link.to, (degree.get(link.to) ?? 0) + 1);
  }

  // 根：有主控就用主控；没有就取度数最高（同分取原始顺序靠前），保证确定性。
  const order = [...byId.keys()];
  const mcu = blocks.find((block) => block.kind === "mcu");
  const rootId =
    mcu?.id ??
    order.reduce((best, id) => ((degree.get(id) ?? 0) > (degree.get(best) ?? 0) ? id : best), order[0] ?? "");

  // 中心辐射：主控（或度数最高的块）吃掉绝大多数连线时，外设分左右两列、主控居中。
  // 参考 dsh-diagram 的 hub：手画的硬件框图是「主控在中间、外设围着」，
  // 一根竖直长列虽然不交叉，但画布又瘦又高，读起来像清单不像框图。
  if (isHubShaped(blocks.length, links, rootId)) return layoutHub(blocks, links, rootId);

  const layerOf = new Map<string, number>();
  layerOf.set(rootId, 0);
  const queue: string[] = [rootId];
  while (queue.length > 0) {
    const id = queue.shift();
    if (id === undefined) break;
    const depth = layerOf.get(id) ?? 0;
    for (const next of neighbours.get(id) ?? []) {
      if (layerOf.has(next)) continue;
      layerOf.set(next, depth + 1);
      queue.push(next);
    }
  }
  // 连不到的块（孤立器件、只挂在电源上的模块）：单独放最后一列，不要塞进主控那一列。
  let deepest = 0;
  for (const depth of layerOf.values()) deepest = Math.max(deepest, depth);
  const isolated = blocks.filter((block) => !layerOf.has(block.id));
  const isolatedLayer = deepest + 1;
  for (const block of isolated) layerOf.set(block.id, isolatedLayer);
  const columnCount = isolated.length > 0 ? isolatedLayer + 1 : deepest + 1;

  const columns: Placed[][] = [];
  for (let index = 0; index < columnCount; index += 1) columns.push([]);
  for (const block of blocks) {
    const depth = layerOf.get(block.id) ?? 0;
    const column = columns[depth];
    if (column === undefined) continue;
    column.push({ block, x: 0, y: 0, w: labelWidth(block.label), h: BOX_H });
  }

  // 列内排序：按上一层邻居的垂直中心（barycenter）排两遍，交叉数明显少于按 id 排。
  const positionOf = new Map<string, number>();
  columns.forEach((column) => column.forEach((entry, index) => positionOf.set(entry.block.id, index)));
  for (let pass = 0; pass < 2; pass += 1) {
    for (let depth = 1; depth < columns.length; depth += 1) {
      const column = columns[depth];
      if (column === undefined) continue;
      const barycenter = new Map<string, number>();
      for (const entry of column) {
        const values = (neighbours.get(entry.block.id) ?? [])
          .filter((id) => (layerOf.get(id) ?? 0) < depth)
          .map((id) => positionOf.get(id) ?? 0);
        barycenter.set(entry.block.id, values.length === 0 ? Number.MAX_SAFE_INTEGER : values.reduce((sum, value) => sum + value, 0) / values.length);
      }
      const anchor = new Map<string, number>();
      column.forEach((entry, index) => anchor.set(entry.block.id, index));
      column.sort((one, other) => {
        const diff = (barycenter.get(one.block.id) ?? 0) - (barycenter.get(other.block.id) ?? 0);
        if (Math.abs(diff) > 0.001) return diff;
        return (anchor.get(one.block.id) ?? 0) - (anchor.get(other.block.id) ?? 0);
      });
      column.forEach((entry, index) => positionOf.set(entry.block.id, index));
    }
  }

  // 列宽取列内最宽的框；整图纵向居中，短列不会贴在画布顶上。
  const columnWidths = columns.map((column) => column.reduce((max, entry) => Math.max(max, entry.w), 0));
  const columnHeights = columns.map((column) =>
    column.reduce((sum, entry, index) => sum + entry.h + (index === 0 ? 0 : GAP_Y), 0),
  );
  const contentHeight = Math.max(0, ...columnHeights);
  let cursorX = MARGIN;
  columns.forEach((column, depth) => {
    const width = columnWidths[depth] ?? BOX_W;
    let cursorY = MARGIN + (contentHeight - (columnHeights[depth] ?? 0)) / 2;
    for (const entry of column) {
      // 同列同宽：框宽随文字走，但一列里左边缘必须对齐——否则宽框会探进通道，
      // 窄框那一行的折线与标签就被别人的框盖住（S247 实拍抓到过）。
      entry.w = width;
      entry.x = cursorX;
      entry.y = cursorY;
      cursorY += entry.h + GAP_Y;
    }
    cursorX += width + GAP_X;
  });

  const placed = new Map<string, Placed>();
  for (const column of columns) for (const entry of column) placed.set(entry.block.id, entry);
  const centerY = (entry: Placed): number => entry.y + entry.h / 2;
  const centerX = (entry: Placed): number => entry.x + entry.w / 2;

  // 走向与出入边：往右走的从右边缘出、左边缘进；往左走的走下方通道；同列的绕右外侧。
  const plans: EdgePlan[] = [];
  for (const link of links) {
    const from = placed.get(link.from);
    const to = placed.get(link.to);
    if (from === undefined || to === undefined) continue;
    let kind: EdgeKind = "same";
    if (to.x >= from.x + from.w) kind = "forward";
    else if (to.x + to.w <= from.x) kind = "backward";
    const fromSide: DiagramSide = kind === "backward" ? "bottom" : "right";
    const toSide: DiagramSide = kind === "forward" ? "left" : kind === "backward" ? "bottom" : "right";
    plans.push({ key: link.from + "|" + link.to + "#" + String(plans.length), label: link.label, from, to, kind, fromSide, toSide, fromT: 0.5, toT: 0.5, lane: 0 });
  }

  // 同一个框同一条边上的多根线：按对端位置排序后均匀分槽，避免全落在中点叠成一根。
  const slotT = new Map<string, number>();
  for (const id of byId.keys()) {
    for (const side of ["left", "right", "bottom"] as const) {
      const list: { key: string; other: number }[] = [];
      for (const plan of plans) {
        const horizontal = side === "bottom";
        if (plan.from.block.id === id && plan.fromSide === side) list.push({ key: plan.key + "#from", other: horizontal ? centerX(plan.to) : centerY(plan.to) });
        if (plan.to.block.id === id && plan.toSide === side) list.push({ key: plan.key + "#to", other: horizontal ? centerX(plan.from) : centerY(plan.from) });
      }
      list.sort((one, other) => one.other - other.other);
      list.forEach((entry, index) => slotT.set(entry.key, (index + 1) / (list.length + 1)));
    }
  }
  for (const plan of plans) {
    plan.fromT = slotT.get(plan.key + "#from") ?? 0.5;
    plan.toT = slotT.get(plan.key + "#to") ?? 0.5;
  }

  // 通道分配：同一条通道上只允许一根竖线，否则两条线重合、看着像少画了一条。
  const byY = (one: EdgePlan, other: EdgePlan): number => centerY(one.from) + centerY(one.to) - (centerY(other.from) + centerY(other.to));
  const forwardGroups = new Map<string, EdgePlan[]>();
  const sameGroups = new Map<string, EdgePlan[]>();
  const backwards: EdgePlan[] = [];
  for (const plan of plans) {
    if (plan.kind === "forward") {
      const key = String(Math.round(plan.to.x));
      const group = forwardGroups.get(key) ?? [];
      group.push(plan);
      forwardGroups.set(key, group);
    } else if (plan.kind === "same") {
      const key = String(Math.round(plan.from.x + plan.from.w));
      const group = sameGroups.get(key) ?? [];
      group.push(plan);
      sameGroups.set(key, group);
    } else {
      backwards.push(plan);
    }
  }
  const spread = (group: EdgePlan[]): void => {
    group.sort(byY);
    const mid = (group.length - 1) / 2;
    group.forEach((plan, index) => {
      plan.lane = (index - mid) * LANE;
    });
  };
  for (const group of forwardGroups.values()) spread(group);
  // 同列的线全在框右侧：通道只能往外排，不能有负偏移（负偏移就是往框里描）。
  for (const group of sameGroups.values()) {
    group.sort(byY);
    group.forEach((plan, index) => {
      plan.lane = index * LANE;
    });
  }
  backwards.sort(byY);
  backwards.forEach((plan, index) => {
    plan.lane = UNDER + index * LANE;
  });

  const bottomEdge = [...placed.values()].reduce((max, entry) => Math.max(max, entry.y + entry.h), 0);
  const portY = (entry: Placed, t: number): number => entry.y + SIDE_PAD + t * (entry.h - SIDE_PAD * 2);
  const paths: DiagramLayoutPath[] = [];
  let maxX = 0;
  let maxY = 0;
  for (const plan of plans) {
    let fromX: number;
    let fromY: number;
    let toX: number;
    let toY: number;
    let corridor = 0;
    let labelX = 0;
    let labelY = 0;
    let straight = false;
    if (plan.kind === "backward") {
      // 底边出、底边进，走图形下方的通道：横向那一段在框外侧，不会穿任何框。
      fromX = plan.from.x + plan.from.w * plan.fromT;
      toX = plan.to.x + plan.to.w * plan.toT;
      fromY = plan.from.y + plan.from.h;
      toY = plan.to.y + plan.to.h;
      const laneY = bottomEdge + plan.lane;
      maxY = Math.max(maxY, laneY + MARGIN);
      labelX = (fromX + toX) / 2;
      labelY = laneY - 6;
      paths.push({
        key: plan.key,
        label: plan.label,
        d: roundedPath([{ x: fromX, y: fromY }, { x: fromX, y: laneY }, { x: toX, y: laneY }, { x: toX, y: toY }]),
        lx: labelX,
        ly: labelY,
        anchor: "middle",
        dx: 0,
        ports: [
          { x: fromX, y: fromY },
          { x: toX, y: toY },
        ],
      });
      continue;
    }
    fromX = plan.fromSide === "right" ? plan.from.x + plan.from.w : plan.from.x;
    toX = plan.toSide === "right" ? plan.to.x + plan.to.w : plan.to.x;
    fromY = portY(plan.from, plan.fromT);
    toY = portY(plan.to, plan.toT);
    // 竖段所在的 x：前向落目标列左侧的间隙，同列落到该列右外侧。
    if (plan.kind === "forward") {
      // 竖段落在两列间隙的中线上（多条边按 lane 错开），不要贴着目标框——贴框的线
      // 会和相邻行的宽框缠在一起。
      const low = fromX + STUB;
      const high = toX - STUB;
      const mid = (fromX + toX) / 2;
      corridor = Math.max(low, Math.min(high, mid + plan.lane));
    } else {
      corridor = Math.max(fromX, toX) + STUB + LANE + plan.lane;
      maxX = Math.max(maxX, corridor + MARGIN);
    }
    const points: { x: number; y: number }[] = [{ x: fromX, y: fromY }];
    if (Math.abs(toY - fromY) < 1.5 && plan.kind === "forward") {
      // 端口本来就等高：直着过去，不要为了「有折线」硬加两段。
      straight = true;
      points.push({ x: toX, y: toY });
      labelX = (fromX + toX) / 2;
      labelY = fromY - 6;
    } else {
      points.push({ x: corridor, y: fromY }, { x: corridor, y: toY }, { x: toX, y: toY });
      // 前向边的标签贴着目标端口放（在间隙里），放在竖段中点上会被别的行的框压住。
      labelX = plan.kind === "forward" ? Math.max(fromX + 18, Math.min(toX - 18, (fromX + toX) / 2)) : corridor;
      labelY = plan.kind === "forward" ? toY - 6 : (fromY + toY) / 2 + 4;
    }
    maxY = Math.max(maxY, Math.max(fromY, toY) + MARGIN);
    maxX = Math.max(maxX, toX + MARGIN);
    paths.push({
      key: plan.key,
      label: plan.label,
      d: roundedPath(points),
      lx: labelX,
      ly: labelY,
      anchor: "middle",
      dx: 0,
      ports: [
        { x: fromX, y: fromY },
        { x: toX, y: toY },
      ],
    });
  }

  const boxes: DiagramLayoutBox[] = [...placed.values()].map((entry) => ({
    x: entry.x,
    y: entry.y,
    w: entry.w,
    h: entry.h,
    block: entry.block,
  }));
  const boxRight = boxes.reduce((max, box) => Math.max(max, box.x + box.w), 0);
  const boxBottom = boxes.reduce((max, box) => Math.max(max, box.y + box.h), 0);
  return {
    kind: "layered",
    width: Math.max(maxX, boxRight + MARGIN, 360),
    height: Math.max(maxY, boxBottom + MARGIN, 240),
    boxW: BOX_W,
    boxH: BOX_H,
    columns: columnCount,
    boxes,
    paths,
  };
}

/** 中心辐射的参数：主控两侧各留 78 px，刚好容得下折线竖段与网络名。 */
const HUB_GAP = 78;
const HUB_MARGIN = 30;
/** 主控同一边上相邻两条边的通道间距（竖段各占一条 lane，压成一根就看不出连了几条）。 */
const HUB_LANE = 8;
/** 非主控边（外设之间）走图形下方的通道，离内容底部留出的第一层高度。 */
const UNDER_GAP = 16;

/**
 * 要不要用中心辐射：主控（或度数最高的块）至少吃掉 70% 的连线。
 * 阈值取 0.7 而不是「有主控就 hub」——主控只连两根线、其余全是外设互相连时，
 * 分层布局能把链路讲清楚，硬摆成辐射反而绕。
 */
function isHubShaped(blockCount: number, links: readonly SchLink[], centerId: string): boolean {
  if (blockCount < 3 || links.length < 2) return false;
  const incident = links.filter((link) => link.from === centerId || link.to === centerId).length;
  return incident / links.length >= 0.7;
}

/**
 * 中心辐射布局（S248）：主控居中，外设前一半在左、后一半在右，两列等高居中。
 *
 * 参考 dsh-diagram 的 hub（中心 + 环绕槽位），但槽位换成「左右两列等高分」：
 * 参考版的 8 个槽位是按 nodeW*2 + hGap 的画布宽算的，一列塞 3 个就会互相压，
 * 两列不会，而且 8 个外设时画布是 816×374，不是一根 553×760 的竖条。
 *
 * 走线三条规则：
 * - 主控边：横出 → 沿本列 lane 竖走 → 横进主控端口；主控边上的端口按外设顺序均分，
 *   两条边不会挤在同一个点上；
 * - 外设之间的边：从框底下来，走图形下方的通道，再上到对端框底；
 * - 标签一律贴外设那一端、落在间隙里：贴主控会被别的 lane 压，放中点会骑到框上。
 */
function layoutHub(blocks: readonly SchBlock[], links: readonly SchLink[], centerId: string): DiagramLayout {
  const center = blocks.find((block) => block.id === centerId);
  const others = blocks.filter((block) => block.id !== centerId);
  const half = Math.ceil(others.length / 2);
  const left = others.slice(0, half);
  const right = others.slice(half);
  const leftIds = new Set(left.map((block) => block.id));
  const rightIds = new Set(right.map((block) => block.id));
  const columnIndex = new Map<string, number>();
  left.forEach((block, index) => columnIndex.set(block.id, index));
  right.forEach((block, index) => columnIndex.set(block.id, index));

  const peersOf = (link: SchLink): boolean => link.from !== centerId && link.to !== centerId;
  const sameColumn = (link: SchLink): boolean =>
    (leftIds.has(link.from) && leftIds.has(link.to)) || (rightIds.has(link.from) && rightIds.has(link.to));
  const peerLinks = links.filter(peersOf);
  const crossLinks = peerLinks.filter((link) => !sameColumn(link));
  const sameLinks = peerLinks.filter(sameColumn);

  // 内间隙要同时装下主控的 lane 与本列外设之间的 lane：两排各从自己那一侧往外长，
  // 中间留 24 px，画布宽度只跟着真的用到的 lane 涨，不按最坏情况预留。
  const hubPeers = (column: readonly SchBlock[]): number =>
    column.filter((block) => links.some((link) => (link.from === centerId && link.to === block.id) || (link.to === centerId && link.from === block.id))).length;
  const portCount = Math.max(hubPeers(left), hubPeers(right), 1);
  // 同列边与跨列边都从内间隙竖着下/上（跨列边先落到本侧间隙再横过下方的通道），
  // 所以每条边都要占一条 lane：按两侧各用了几条算间隙。
  const touched = (columnIds: ReadonlySet<string>): number =>
    peerLinks.filter((link) => columnIds.has(link.from) || columnIds.has(link.to)).length;
  const peerLaneCount = Math.max(touched(leftIds), touched(rightIds));
  const gap = Math.max(HUB_GAP, 20 + (portCount - 1) * HUB_LANE + 14 + (peerLaneCount - 1) * HUB_LANE + 24);

  const rows = Math.max(left.length, right.length, 1);
  const stackH = rows * BOX_H + Math.max(0, rows - 1) * GAP_Y;
  const hubX = HUB_MARGIN + BOX_W + gap;
  const rightX = hubX + BOX_W + gap;
  const hubY = HUB_MARGIN + (stackH - BOX_H) / 2;

  const placed = new Map<string, Placed>();
  if (center !== undefined) placed.set(centerId, { block: center, x: hubX, y: hubY, w: BOX_W, h: BOX_H });
  const addColumn = (column: readonly SchBlock[], x: number): void => {
    const height = column.length * BOX_H + Math.max(0, column.length - 1) * GAP_Y;
    const top = HUB_MARGIN + (stackH - height) / 2;
    column.forEach((block, index) => {
      placed.set(block.id, { block, x, y: top + index * (BOX_H + GAP_Y), w: BOX_W, h: BOX_H });
    });
  };
  addColumn(left, HUB_MARGIN);
  addColumn(right, rightX);

  const contentBottom = HUB_MARGIN + stackH;
  const height =
    crossLinks.length === 0
      ? contentBottom + HUB_MARGIN
      : contentBottom + UNDER_GAP + (crossLinks.length - 1) * HUB_LANE + HUB_MARGIN;

  /** 主控边上的端口：k 条边把这边均分成 k+1 段，端口落在每段中点。 */
  const portY = (index: number, count: number): number => hubY + (BOX_H * (index + 1)) / (count + 1);

  let underLane = 0;
  let leftLane = 0;
  let rightLane = 0;
  const paths: DiagramLayoutPath[] = [];
  for (const link of links) {
    const from = placed.get(link.from);
    const to = placed.get(link.to);
    if (from === undefined || to === undefined) continue;
    const key = link.from + "|" + link.to + "#" + String(paths.length);
    const points: { x: number; y: number }[] = [];
    let lx = 0;
    let ly = 0;
    let anchor: DiagramLayoutPath["anchor"] = "middle";

    if (!peersOf(link)) {
      const peer = link.from === centerId ? to : from;
      const onLeft = leftIds.has(peer.block.id);
      const column = onLeft ? left : right;
      const index = columnIndex.get(peer.block.id) ?? 0;
      const corridorX = onLeft ? hubX - 20 - index * HUB_LANE : hubX + BOX_W + 20 + index * HUB_LANE;
      const peerEdgeX = onLeft ? peer.x + peer.w : peer.x;
      const hubEdgeX = onLeft ? hubX : hubX + BOX_W;
      const peerY = peer.y + peer.h / 2;
      const port = portY(index, column.length);
      if (link.from === centerId) {
        points.push({ x: hubEdgeX, y: port }, { x: corridorX, y: port }, { x: corridorX, y: peerY }, { x: peerEdgeX, y: peerY });
      } else {
        points.push({ x: peerEdgeX, y: peerY }, { x: corridorX, y: peerY }, { x: corridorX, y: port }, { x: hubEdgeX, y: port });
      }
      // 标签居中放在外设那一侧的间隙里：左列在框右侧 26 px，右列镜像。
      lx = onLeft ? peerEdgeX + 26 : peerEdgeX - 26;
      ly = peerY - 7;
    } else if (sameColumn(link)) {
      // 同一列的两块之间：走本列与主控之间的内间隙。走框下方的通道会从同列更靠下的
      // 那块框里穿过去（sensor→nfc 就是这样被框盖住的），内间隙两侧都是空的。
      const onLeft = leftIds.has(link.from);
      const lane = onLeft ? leftLane++ : rightLane++;
      const corridorX = onLeft ? HUB_MARGIN + BOX_W + 14 + lane * HUB_LANE : rightX - 14 - lane * HUB_LANE;
      const edgeX = onLeft ? from.x + from.w : from.x;
      const otherX = onLeft ? to.x + to.w : to.x;
      const fromY = from.y + from.h / 2;
      const toY = to.y + to.h / 2;
      points.push({ x: edgeX, y: fromY }, { x: corridorX, y: fromY }, { x: corridorX, y: toY }, { x: otherX, y: toY });
      // 标签往外侧偏，文字朝远离框的方向长：左列 anchor start，右列 anchor end。
      lx = onLeft ? corridorX + 4 : corridorX - 4;
      ly = (fromY + toY) / 2 - 7;
      anchor = onLeft ? "start" : "end";
    } else {
      // 跨列：从本侧内间隙竖着下去，沿内容下方的通道横过去，再从对侧内间隙上来。
      // 直接从框底往下会穿过同列更靠下的框（列的中间没有空隙可走），所以两端都先进间隙。
      const bandY = contentBottom + UNDER_GAP + underLane * HUB_LANE;
      underLane += 1;
      const fromLeft = leftIds.has(link.from);
      const fromCorridor = fromLeft
        ? HUB_MARGIN + BOX_W + 14 + leftLane++ * HUB_LANE
        : rightX - 14 - rightLane++ * HUB_LANE;
      const toCorridor = fromLeft
        ? rightX - 14 - rightLane++ * HUB_LANE
        : HUB_MARGIN + BOX_W + 14 + leftLane++ * HUB_LANE;
      const fromEdgeX = fromLeft ? from.x + from.w : from.x;
      const toEdgeX = fromLeft ? to.x : to.x + to.w;
      const fromY = from.y + from.h / 2;
      const toY = to.y + to.h / 2;
      points.push(
        { x: fromEdgeX, y: fromY },
        { x: fromCorridor, y: fromY },
        { x: fromCorridor, y: bandY },
        { x: toCorridor, y: bandY },
        { x: toCorridor, y: toY },
        { x: toEdgeX, y: toY },
      );
      lx = (fromCorridor + toCorridor) / 2;
      ly = bandY - 7;
    }

    paths.push({
      key,
      label: link.label,
      d: roundedPath(points),
      lx,
      ly,
      anchor,
      dx: 0,
      ports: points,
    });
  }

  const boxes: DiagramLayoutBox[] = blocks
    .map((block) => placed.get(block.id))
    .filter((entry): entry is Placed => entry !== undefined)
    .map((entry) => ({ x: entry.x, y: entry.y, w: entry.w, h: entry.h, block: entry.block }));

  return {
    kind: "hub",
    width: Math.max(rightX + BOX_W + HUB_MARGIN, 360),
    height: Math.max(height, 240),
    boxW: BOX_W,
    boxH: BOX_H,
    columns: 3,
    boxes,
    paths,
  };
}

