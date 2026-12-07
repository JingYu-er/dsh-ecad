/**
 * 建网：把一张图纸上的导线、标号、电源符号、引脚算成连通分量。
 *
 * 做法是几何吸附 + 并查集：
 * 1. 坐标按 0.02 mm 取整做节点键，导线两端合并；
 * 2. 标号与引脚先吸附到最近的导线端点/线身（0.35 mm 内），吸附不到就落在自己坐标上；
 * 3. 同名电源符号合并（KiCad 里同名电源就是同一网络），电源优先于标号作为网络名；
 *    PWR_FLAG 例外：它只是电源输出标记，不定义网名，否则两块 flag 会把两条轨并成一个网；
 * 4. `no_connect` 标记单独记录，供检查规则判断「既接网络又标了不连接」。
 *
 * 这里只做单张图纸。跨图纸的全局标号与同名电源由 `model.ts` 合并；
 * 层级图纸引脚（hierarchical_label）暂不跨页解析，属于已知边界。
 */

import type { SchFile, SchLabelKind, SchPoint, SchSymbol } from "./kicad-sch.js";
import { placePin } from "./transform.js";

/** 坐标吸附精度（mm）。KiCad 的默认栅格是 1.27 mm，0.02 mm 足以区分同一点。 */
const GRID_MM = 0.02;
/** 标号/引脚吸附到导线的容差（mm）。 */
const SNAP_MM = 0.35;

export interface NetPin {
  readonly ref: string;
  readonly number: string;
  readonly name: string;
  /** 引脚电气类型（`power_in` / `bidirectional` / `passive`…），来自库定义。 */
  readonly type: string;
  readonly noConnect: boolean;
}

export interface SheetNet {
  /** 网络名；空串表示未命名，由上层分配 `N$n`。 */
  readonly name: string;
  readonly kind: "label" | "power" | "unnamed";
  readonly sheet: string;
  readonly labels: readonly string[];
  readonly power: readonly string[];
  readonly pins: readonly NetPin[];
  readonly hasNoConnect: boolean;
  /** 含全局标号或层级标号：跨图纸按名字合并。 */
  readonly global: boolean;
  /** 这个网上的 PWR_FLAG 数量：ERC 靠它判断电源有没有驱动源。 */
  readonly powerFlags: number;
}

export interface SheetNetResult {
  readonly file: SchFile;
  readonly nets: readonly SheetNet[];
  /** `ref:number` → 网络下标（`nets` 中的位置）。 */
  readonly pinNet: ReadonlyMap<string, number>;
  /** 因吸附失败而未接任何导线的引脚数，用于告警。 */
  readonly floatingPins: readonly string[];
}

/** 量化到 0.0001 mm 再分桶：引脚坐标是算出来的（库坐标 + 符号变换），导线端点是从文件里读的十进制，
 * 同一个点可能带着 1e-14 的尾巴落到 0.02 格的两侧（172.72999999999996 与 172.73），键就会分家。
 * 先收到 4 位小数，两边再按 0.02 分桶，结果就一致了。 */
function quantize(value: number): number {
  return Math.round(value * 1e4) / 1e4;
}

function pointKey(x: number, y: number): string {
  return `${Math.round(quantize(x) / GRID_MM)}:${Math.round(quantize(y) / GRID_MM)}`;
}

class DisjointSet {
  private readonly parent = new Map<string, string>();

  find(node: string): string {
    const current = this.parent.get(node);
    if (current === undefined) {
      this.parent.set(node, node);
      return node;
    }
    if (current === node) return node;
    const root = this.find(current);
    this.parent.set(node, root);
    return root;
  }

  union(a: string, b: string): void {
    const rootA = this.find(a);
    const rootB = this.find(b);
    if (rootA !== rootB) this.parent.set(rootA, rootB);
  }
}

function distance(a: SchPoint, b: SchPoint): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

interface WireSnap {
  readonly point: SchPoint;
  readonly wire: { a: SchPoint; b: SchPoint };
}

/**
 * 把点吸附到最近的导线端点；超出容差返回 null。
 *
 * 只看端点，不看线身：KiCad 里引脚必须落在导线端点上才算连通，
 * 导线从引脚旁边/身上穿过去不算（实测 U1.VSSA 落在 VSS 引出线的中段，
 * kicad-cli 判它悬空，而按线身投影会把它并进 GND —— 对账就凭空多出端点）。
 * 标号压线中段的场景走 attach 的线身分支，不要用这个函数。
 */
function snapToWire(wires: readonly { a: SchPoint; b: SchPoint }[], point: SchPoint): WireSnap | null {
  let best: SchPoint | null = null;
  let bestWire: { a: SchPoint; b: SchPoint } | null = null;
  let bestDistance = SNAP_MM;
  for (const wire of wires) {
    for (const end of [wire.a, wire.b]) {
      const d = distance(end, point);
      if (d < bestDistance) {
        bestDistance = d;
        best = end;
        bestWire = wire;
      }
    }
  }
  return best === null || bestWire === null ? null : { point: best, wire: bestWire };
}

function pinsOfSymbol(sheet: SchFile, symbol: SchSymbol): readonly { number: string; name: string; x: number; y: number; kind: string }[] {
  const pins = sheet.libPins.get(symbol.libId) ?? [];
  if (pins.length === 0) return [];
  const wanted = symbol.unit;
  const matched = pins.filter((pin) => pin.unit === 0 || pin.unit === wanted);
  const usable = matched.length > 0 ? matched : pins;
  return usable.map((pin) => {
    const placed = placePin(pin, symbol);
    return { number: pin.number, name: pin.name, x: placed.x, y: placed.y, kind: pin.kind };
  });
}

/** 读一张图纸的网络。 */
export function buildSheetNets(sheet: SchFile): SheetNetResult {
  const dsu = new DisjointSet();
  const node = (x: number, y: number): string => {
    const key = pointKey(x, y);
    dsu.find(key);
    return key;
  };

  for (const wire of sheet.wires) {
    dsu.union(node(wire.a.x, wire.a.y), node(wire.b.x, wire.b.y));
  }

  const attach = (point: SchPoint, allowBody = true): string => {
    // 一、端点：解析出来的坐标可能只差一点点，用容差吸附到最近的端点。
    let nearest: SchPoint | null = null;
    let nearestDistance = SNAP_MM;
    for (const wire of sheet.wires) {
      for (const end of [wire.a, wire.b]) {
        const d = distance(end, point);
        if (d < nearestDistance) {
          nearestDistance = d;
          nearest = end;
        }
      }
    }
    if (nearest !== null) return node(nearest.x, nearest.y);
    // 二、线身：KiCad 允许标号压在线中间，但只有真正落在这条线上才算连通。
    // 容差必须极小，否则「从旁边擦过」的导线会把两个互不相干的网络焊在一起
    // （实测 0.35 mm 就能把 VCC/GND 连成同一个网，而 kicad-cli 认为它们是分开的）。
    // 引脚不许走这条分支（allowBody=false）：引脚在线身中段不等于连通，见 snapToWire 注释；
    // 除非那个点上有结点（junction）——有结点就是 KiCad 明确判定的三通/四通。
    const atJunction = sheet.junctions.some((junction) => distance(junction, point) <= SNAP_MM);
    const onWireMm = 0.01;
    for (const wire of allowBody || atJunction ? sheet.wires : []) {
      const dx = wire.b.x - wire.a.x;
      const dy = wire.b.y - wire.a.y;
      const lengthSquared = dx * dx + dy * dy;
      if (lengthSquared === 0) continue;
      const t = Math.max(0, Math.min(1, ((point.x - wire.a.x) * dx + (point.y - wire.a.y) * dy) / lengthSquared));
      const px = wire.a.x + t * dx;
      const py = wire.a.y + t * dy;
      if (distance({ x: px, y: py }, point) > onWireMm) continue;
      const key = node(px, py);
      dsu.union(key, node(wire.a.x, wire.a.y));
      dsu.union(key, node(wire.b.x, wire.b.y));
      return key;
    }
    return node(point.x, point.y);
  };

  const labelRecords: { name: string; kind: SchLabelKind; node: string }[] = [];
  for (const label of sheet.labels) {
    labelRecords.push({ name: label.name, kind: label.kind, node: attach(label.at) });
  }

  const powerRecords: { name: string; node: string }[] = [];
  const stubRecords: string[] = [];
  const pinRecords: {
    key: string;
    ref: string;
    node: string;
    pin: { number: string; name: string; kind: string };
    marker: string;
  }[] = [];
  const floating: string[] = [];

  for (const symbol of sheet.symbols) {
    const placedPins = pinsOfSymbol(sheet, symbol);
    if (symbol.isPower) {
      // PWR_FLAG 不是「网名」，是挂在某个网上的电源输出标记：它自己不定义网络。
      // 早先按同名合并，两块 PWR_FLAG（一块在 +5V、一块在 GND）都把名字记成 PWR_FLAG，
      // 于是 +5V 和 GND 被并成同一个网（C3 两个脚同网、J2 两脚同网），lint 里看着像短路，
      // 而 kicad-cli 的网表本来是分开的。这里只把它挂在线节点上，名字不参与合并与命名。
      const stub = /PWR_FLAG/iu.test(symbol.value) || /pwr_flag/iu.test(symbol.libId);
      for (const pin of placedPins) {
        const node = attach({ x: pin.x, y: pin.y });
        if (stub) stubRecords.push(node);
        else powerRecords.push({ name: symbol.value, node });
      }
      continue;
    }
    if (symbol.ref === "" || symbol.ref.startsWith("#")) continue;
    for (const pin of placedPins) {
      const snapped = snapToWire(sheet.wires, { x: pin.x, y: pin.y });
      if (snapped === null) floating.push(`${symbol.ref}.${pin.number}`);
      // 引脚压在线身中段时也要并进这条线（否则「引脚悬空 0 条」但网是断的）。
      pinRecords.push({
        key: `${symbol.ref}:${pin.number}`,
        ref: symbol.ref,
        node: attach({ x: pin.x, y: pin.y }, false),
        pin: { number: pin.number, name: pin.name, kind: pin.kind },
        marker: pointKey(pin.x, pin.y),
      });
    }
  }

  const noConnectNodes = new Set<string>();
  for (const marker of sheet.noConnects) noConnectNodes.add(pointKey(marker.x, marker.y));

  // 同名电源合并：一个电源符号的引脚压在 MCU 引脚上时，几何上已经同节点，
  // 但两块 GND 符号之间的「同名即同网」必须显式合并，否则 GND 会被拆成多段。
  const byPower = new Map<string, string[]>();
  for (const record of powerRecords) {
    const list = byPower.get(record.name) ?? [];
    list.push(record.node);
    byPower.set(record.name, list);
  }
  for (const nodes of byPower.values()) {
    for (let i = 1; i < nodes.length; i += 1) {
      const first = nodes[0];
      const other = nodes[i];
      if (first !== undefined && other !== undefined) dsu.union(first, other);
    }
  }

  const labelNodes = new Map<string, string[]>();
  for (const record of labelRecords) {
    const list = labelNodes.get(record.name) ?? [];
    list.push(record.node);
    labelNodes.set(record.name, list);
  }
  for (const nodes of labelNodes.values()) {
    for (let i = 1; i < nodes.length; i += 1) {
      const first = nodes[0];
      const other = nodes[i];
      if (first !== undefined && other !== undefined) dsu.union(first, other);
    }
  }

  // 同一张图纸里，电源符号与标号同名就是同一个网：KiCad 的网名在这张图内是统一的
  // （电源符号只是"把名字画成器件"，标号是"把名字写在线旁"，同名即同网）。
  // 少了这一步，VCC 会以 power 与 label 两种身份各成一张网：同一张图上出现两个同名网络，
  // 一个带 18 只脚、一个带 3 只脚，按名称比对的差异看不出来，只有引脚分区能抓到。
  for (const [name, powerNodes] of byPower) {
    const labelOnes = labelNodes.get(name);
    const first = powerNodes[0];
    if (first === undefined || labelOnes === undefined) continue;
    for (const other of labelOnes) dsu.union(first, other);
  }

  interface Group {
    labels: string[];
    power: string[];
    pins: NetPin[];
    noConnect: boolean;
    global: boolean;
    powerFlags: number;
  }
  const groups = new Map<string, Group>();
  const groupOf = (nodeKey: string): Group => {
    const root = dsu.find(nodeKey);
    let group = groups.get(root);
    if (group === undefined) {
      group = { labels: [], power: [], pins: [], noConnect: false, global: false, powerFlags: 0 };
      groups.set(root, group);
    }
    return group;
  };

  for (const record of labelRecords) {
    const group = groupOf(record.node);
    if (!group.labels.includes(record.name)) group.labels.push(record.name);
    if (record.kind !== "label") group.global = true;
  }
  for (const record of powerRecords) {
    const group = groupOf(record.node);
    if (!group.power.includes(record.name)) group.power.push(record.name);
  }
  for (const node of stubRecords) groupOf(node).powerFlags += 1;
  for (const record of pinRecords) {
    const group = groupOf(record.node);
    const noConnect = noConnectNodes.has(record.marker);
    group.pins.push({
      ref: record.ref,
      number: record.pin.number,
      name: record.pin.name,
      type: record.pin.kind,
      noConnect,
    });
    if (noConnect) group.noConnect = true;
  }

  const nets: SheetNet[] = [];
  const pinNet = new Map<string, number>();
  let unnamed = 0;
  for (const group of groups.values()) {
    const labels = [...group.labels].sort();
    const power = [...group.power].sort();
    const kind: SheetNet["kind"] = power.length > 0 ? "power" : labels.length > 0 ? "label" : "unnamed";
    const name = power.length > 0 ? power.join("/") : labels.length > 0 ? labels.join("/") : `N$${unnamed += 1}`;
    const index = nets.length;
    nets.push({
      name,
      kind,
      sheet: sheet.relFile,
      labels,
      power,
      pins: group.pins,
      hasNoConnect: group.noConnect,
      global: group.global,
      powerFlags: group.powerFlags,
    });
    for (const pin of group.pins) pinNet.set(`${pin.ref}:${pin.number}`, index);
  }
  return { file: sheet, nets, pinNet, floatingPins: floating };
}
