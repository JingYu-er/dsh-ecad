/**
 * 网络表快照与比对：把 readSchematic 的「元件 / 引脚 / 网络」压成一份可比较、可落盘的结构。
 *
 * 为什么需要它：写图（emit）之后要证明「电上没变」，靠肉眼看图不算证明。
 * 快照把「哪只器件的哪个引脚连到哪个网络」固定成排序后的纯文本：
 * 同一份输入重跑两次字节一致（DoD 的一条），写图前后的差异能逐引脚列出，
 * 而不是笼统地说「某网络不一样」。
 *
 * 约定：
 * - 引脚端点写成 `R1.2`（位号.引脚号）。这是全项目唯一的端点语法，
 *   生成端、比对端、报告端都认它，避免各自发明格式。
 * - 所有排序都用码点比较，不用 localeCompare：不同机器的区域设置不该改变产物字节。
 */

import { basename } from "node:path";

import type { SchComponent, SchNetView, SchematicReport } from "./model.js";

/** 快照里的一个引脚。 */
export interface SnapshotPin {
  readonly number: string;
  readonly name: string;
  /** 网络名；空串表示未接。 */
  readonly net: string;
}

/** 快照里的一只器件。 */
export interface SnapshotPart {
  readonly ref: string;
  readonly value: string;
  readonly footprint: string;
  readonly libId: string;
  readonly sheet: string;
  readonly pins: readonly SnapshotPin[];
}

/** 快照里的一个网络。`pins` 是排序后的端点。 */
export interface SnapshotNet {
  readonly name: string;
  readonly kind: SchNetView["kind"];
  readonly sheets: readonly string[];
  readonly pins: readonly string[];
}

export interface SnapshotSheet {
  readonly file: string;
  readonly paper: string;
  readonly symbols: number;
  readonly nets: number;
}

export interface SchematicSnapshot {
  readonly rootFile: string;
  readonly version: number;
  readonly generator: string;
  readonly sheets: readonly SnapshotSheet[];
  readonly parts: readonly SnapshotPart[];
  readonly nets: readonly SnapshotNet[];
}

/** 端点语法：位号.引脚号。 */
export function pinEndpoint(ref: string, number: string): string {
  return `${ref}.${number}`;
}

function cmp(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function byKey<T>(items: readonly T[], key: (item: T) => string): T[] {
  return [...items].sort((left, right) => cmp(key(left), key(right)));
}

/**
 * 端点排序按「位号自然段 + 数值段」比：R2.10 要排在 R2.2 之后，
 * 纯字典序会把 10 排到 2 前面，读报告时容易看错行。
 */
export function compareEndpoint(left: string, right: string): number {
  const split = (value: string): string[] => value.match(/[0-9]+|[^0-9]+/gu) ?? [value];
  const a = split(left);
  const b = split(right);
  const size = Math.min(a.length, b.length);
  for (let i = 0; i < size; i += 1) {
    const x = a[i] as string;
    const y = b[i] as string;
    const xNum = /^[0-9]+$/u.test(x);
    const yNum = /^[0-9]+$/u.test(y);
    if (xNum && yNum) {
      const delta = Number(x) - Number(y);
      if (delta !== 0) return delta < 0 ? -1 : 1;
    } else if (xNum !== yNum) {
      // 数字段排在字符串段之前，保证 R1 与 R1A 的相对次序稳定。
      return xNum ? -1 : 1;
    } else {
      const delta = cmp(x, y);
      if (delta !== 0) return delta;
    }
  }
  return a.length - b.length;
}

function partOf(component: SchComponent): SnapshotPart {
  return {
    ref: component.ref,
    value: component.value,
    footprint: component.footprint,
    libId: component.libId,
    sheet: component.sheet,
    pins: [...component.pins]
      .map((pin) => ({ number: pin.number, name: pin.name, net: pin.net }))
      .sort((left, right) => compareEndpoint(`x.${left.number}`, `x.${right.number}`)),
  };
}

function netOf(net: SchNetView): SnapshotNet {
  return {
    name: net.name,
    kind: net.kind,
    sheets: [...net.sheets].sort(cmp),
    pins: net.pins.map((pin) => pinEndpoint(pin.ref, pin.number)).sort(compareEndpoint),
  };
}

/** 由读图结果生成快照。纯函数：同一份 report 必得同一份快照。 */
export function snapshotOf(report: SchematicReport): SchematicSnapshot {
  return {
    rootFile: report.rootFile,
    version: report.version,
    generator: report.generator,
    sheets: [...report.sheets]
      .map((sheet) => ({ file: sheet.file, paper: sheet.paper, symbols: sheet.symbols, nets: sheet.nets }))
      .sort((left, right) => cmp(left.file, right.file)),
    parts: byKey(report.components.map(partOf), (part) => part.ref),
    nets: byKey(report.nets.map(netOf), (net) => net.name),
  };
}

/**
 * 稳定序列化：JSON 但键序固定。写盘做回归基线时用它的字节相等作为判据，
 * 所以不能依赖对象字面量的插入顺序（组装顺序一变就会假阳性）。
 */
function stableJson(value: unknown, depth: number): string {
  const pad = "  ".repeat(depth + 1);
  const close = "  ".repeat(depth);
  if (value === null || value === undefined) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    const items = value.map((item: unknown) => `${pad}${stableJson(item, depth + 1)}`);
    return `[\n${items.join(",\n")}\n${close}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort(cmp);
  if (keys.length === 0) return "{}";
  const items = keys.map((key) => `${pad}${JSON.stringify(key)}: ${stableJson(record[key], depth + 1)}`);
  return `{\n${items.join(",\n")}\n${close}}`;
}

export function serializeSnapshot(snapshot: SchematicSnapshot): string {
  // rootFile 只留文件名：绝对路径随仓库位置变，进不了可比产物（换台机器就全都"不一致"）。
  return `${stableJson({ ...snapshot, rootFile: basename(snapshot.rootFile) }, 0)}\n`;
}

/** 器件字段差异：只记真正变了的那几项，便于一眼看出是改了值还是改了封装。 */
export interface PartFieldChange {
  readonly ref: string;
  readonly field: "value" | "footprint" | "libId" | "sheet";
  readonly before: string;
  readonly after: string;
}

/** 引脚归属变化：最容易出错、也最需要逐条盯的差异。 */
export interface PinNetChange {
  readonly ref: string;
  readonly pin: string;
  /** 空串表示该侧未接。 */
  readonly before: string;
  readonly after: string;
}

export interface NetPinChange {
  readonly net: string;
  /** 只在改前出现的端点。 */
  readonly onlyInBefore: readonly string[];
  /** 只在改后出现的端点。 */
  readonly onlyInAfter: readonly string[];
}

export interface SnapshotDiff {
  /** 表级完全一致才为 true；引脚与器件任一差异都算失败。 */
  readonly ok: boolean;
  readonly partsOnlyInBefore: readonly string[];
  readonly partsOnlyInAfter: readonly string[];
  readonly changedParts: readonly PartFieldChange[];
  readonly netsOnlyInBefore: readonly string[];
  readonly netsOnlyInAfter: readonly string[];
  readonly changedNetKinds: readonly { net: string; before: string; after: string }[];
  readonly netPinChanges: readonly NetPinChange[];
  readonly pinNetChanges: readonly PinNetChange[];
  /** 电连接分区差异：忽略网名的等价判据，重画图能不能替代原图看这一项。 */
  readonly partitions: PartitionDiff;
  /** 人话总结，一两句；详细清单看上面的数组。 */
  readonly summary: string;
}

function pinMapOf(snapshot: SchematicSnapshot): Map<string, string> {
  const map = new Map<string, string>();
  for (const part of snapshot.parts) {
    for (const pin of part.pins) {
      map.set(pinEndpoint(part.ref, pin.number), pin.net);
    }
  }
  return map;
}

function netMapOf(snapshot: SchematicSnapshot): Map<string, SnapshotNet> {
  const map = new Map<string, SnapshotNet>();
  for (const net of snapshot.nets) map.set(net.name, net);
  return map;
}

/** 比对两份快照，差异全部列出（不截断，调用方自己决定怎么显示）。 */
export function diffSnapshots(before: SchematicSnapshot, after: SchematicSnapshot): SnapshotDiff {
  const beforeParts = new Map(before.parts.map((part) => [part.ref, part]));
  const afterParts = new Map(after.parts.map((part) => [part.ref, part]));

  const partsOnlyInBefore = [...beforeParts.keys()].filter((ref) => !afterParts.has(ref)).sort(cmp);
  const partsOnlyInAfter = [...afterParts.keys()].filter((ref) => !beforeParts.has(ref)).sort(cmp);

  const changedParts: PartFieldChange[] = [];
  for (const [ref, left] of [...beforeParts.entries()].sort((a, b) => cmp(a[0], b[0]))) {
    const right = afterParts.get(ref);
    if (right === undefined) continue;
    for (const field of ["value", "footprint", "libId", "sheet"] as const) {
      if (left[field] !== right[field]) {
        changedParts.push({ ref, field, before: left[field], after: right[field] });
      }
    }
  }

  const beforeNets = netMapOf(before);
  const afterNets = netMapOf(after);
  const netsOnlyInBefore = [...beforeNets.keys()].filter((name) => !afterNets.has(name)).sort(cmp);
  const netsOnlyInAfter = [...afterNets.keys()].filter((name) => !beforeNets.has(name)).sort(cmp);

  const changedNetKinds: { net: string; before: string; after: string }[] = [];
  const netPinChanges: NetPinChange[] = [];
  for (const [name, left] of [...beforeNets.entries()].sort((a, b) => cmp(a[0], b[0]))) {
    const right = afterNets.get(name);
    if (right === undefined) continue;
    if (left.kind !== right.kind) changedNetKinds.push({ net: name, before: left.kind, after: right.kind });
    const leftPins = new Set(left.pins);
    const rightPins = new Set(right.pins);
    const onlyInBefore = left.pins.filter((pin) => !rightPins.has(pin));
    const onlyInAfter = right.pins.filter((pin) => !leftPins.has(pin));
    if (onlyInBefore.length > 0 || onlyInAfter.length > 0) {
      netPinChanges.push({ net: name, onlyInBefore, onlyInAfter });
    }
  }

  const beforePins = pinMapOf(before);
  const afterPins = pinMapOf(after);
  const pinNetChanges: PinNetChange[] = [];
  for (const endpoint of [...beforePins.keys()].sort(compareEndpoint)) {
    const right = afterPins.get(endpoint);
    if (right === undefined) continue;
    const left = beforePins.get(endpoint) as string;
    if (left !== right) {
      const dot = endpoint.lastIndexOf(".");
      pinNetChanges.push({ ref: endpoint.slice(0, dot), pin: endpoint.slice(dot + 1), before: left, after: right });
    }
  }

  // 网名一改、两个网并成一个，上面那些按网名比对的差异都会爆炸增长，
  // 但电连接可能一条没变。分区比对回答的正是"这根线到底连没连对"。
  const partitions = partitionDiff(before.nets, after.nets);

  const ok =
    partsOnlyInBefore.length === 0 &&
    partsOnlyInAfter.length === 0 &&
    changedParts.length === 0 &&
    netsOnlyInBefore.length === 0 &&
    netsOnlyInAfter.length === 0 &&
    changedNetKinds.length === 0 &&
    netPinChanges.length === 0 &&
    pinNetChanges.length === 0;

  const summary = ok
    ? `一致：${String(before.parts.length)} 只器件 / ${String(before.nets.length)} 个网络`
    : [
        `器件 少了 ${String(partsOnlyInBefore.length)} 多了 ${String(partsOnlyInAfter.length)} 改了 ${String(changedParts.length)}`,
        `网络 少了 ${String(netsOnlyInBefore.length)} 多了 ${String(netsOnlyInAfter.length)} 引脚集合变了 ${String(netPinChanges.length)}`,
        `引脚归属变了 ${String(pinNetChanges.length)} 条`,
        `分区 ${partitions.ok ? "等价" : "不等价"}`,
      ].join("；");

  return {
    ok,
    partsOnlyInBefore,
    partsOnlyInAfter,
    changedParts,
    netsOnlyInBefore,
    netsOnlyInAfter,
    changedNetKinds,
    netPinChanges,
    pinNetChanges,
    partitions,
    summary,
  };
}

/** 分区里的一次变化：同一簇引脚在两侧被切成了不同的组。 */
export interface PartitionChange {
  /** 这一簇里出现过的全部引脚（两侧并集，已排序）。 */
  readonly pins: readonly string[];
  /** 改前这些引脚分成几组。 */
  readonly before: readonly (readonly string[])[];
  /** 改后这些引脚分成几组。 */
  readonly after: readonly (readonly string[])[];
  /**
   * merged=改前多团被并成一团；split=改前一团被拆成多团；mixed=既有并又有拆；
   * moved=组数没变但成员变了（某只脚挪到了隔壁组，例如悬空脚被接上）。
   */
  readonly kind: "merged" | "split" | "mixed" | "moved";
}

export interface PartitionDiff {
  /** 两边的引脚分区完全一样才为 true，与网名无关。 */
  readonly ok: boolean;
  /** 只在改前出现的引脚（例如改后被删掉的器件脚）。 */
  readonly pinsOnlyInBefore: readonly string[];
  readonly pinsOnlyInAfter: readonly string[];
  /** 有变化的簇；1:1 对上且引脚集合相同的组不算变化。 */
  readonly changes: readonly PartitionChange[];
  readonly summary: string;
}

interface PinSetLike {
  readonly pins: readonly string[];
}

/**
 * 按"引脚分区"比对两份网络表：把同一网络里的引脚视为一团，忽略网名与 sheet 前缀。
 * 为什么需要：KiCad 里同一个电连接可以有无数种写法（一条网名对、两个网名靠导线接上、
 * 上层用电源符号），按网名比对会把"完全等价的两种画法"报成一大堆差异；
 * 反过来，两个网被误短在一起时按网名比对又可能只报"少了 1 个网"，看不出是哪几只脚。
 * 判据只看"哪些脚连在一起"，有差异就点名是哪一簇引脚、在两侧各被切成几团。
 *
 * 以 # 开头的虚拟器件（电源符号 #PWR 等）两边编号往往不同，不参与比对。
 */
export function partitionDiff(before: readonly PinSetLike[], after: readonly PinSetLike[]): PartitionDiff {
  const groupOf = (nets: readonly PinSetLike[]): { groups: string[][]; pinToGroup: Map<string, number> } => {
    const pinToGroup = new Map<string, number>();
    const groups: string[][] = [];
    for (const net of nets) {
      const members: string[] = [];
      for (const endpoint of net.pins) {
        if (endpoint.startsWith("#")) continue;
        if (pinToGroup.has(endpoint)) continue;
        pinToGroup.set(endpoint, groups.length);
        members.push(endpoint);
      }
      if (members.length > 0) groups.push(members.sort(compareEndpoint));
      else {
        // 空团不要占位，否则下面按索引回查会错位。
        for (const endpoint of members) pinToGroup.delete(endpoint);
      }
    }
    return { groups, pinToGroup };
  };

  const left = groupOf(before);
  const right = groupOf(after);
  const pinsOnlyInBefore = [...left.pinToGroup.keys()].filter((pin) => !right.pinToGroup.has(pin)).sort(compareEndpoint);
  const pinsOnlyInAfter = [...right.pinToGroup.keys()].filter((pin) => !left.pinToGroup.has(pin)).sort(compareEndpoint);

  // 只比两边都有的引脚：器件被删掉时它的脚不算"连接变了"。
  const common = [...left.pinToGroup.keys()].filter((pin) => right.pinToGroup.has(pin)).sort(compareEndpoint);

  // 二部图：左侧组 - 引脚 - 右侧组。一个连通簇就是一"处"连接被改写。
  const adjacency = new Map<string, Set<string>>();
  const link = (a: string, b: string): void => {
    let from = adjacency.get(a);
    if (from === undefined) {
      from = new Set<string>();
      adjacency.set(a, from);
    }
    from.add(b);
    let back = adjacency.get(b);
    if (back === undefined) {
      back = new Set<string>();
      adjacency.set(b, back);
    }
    back.add(a);
  };
  for (const pin of common) {
    const leftGroup = left.pinToGroup.get(pin) as number;
    const rightGroup = right.pinToGroup.get(pin) as number;
    link("b" + String(leftGroup), "a" + String(rightGroup));
  }

  const seen = new Set<string>();
  const changes: PartitionChange[] = [];
  for (const start of [...adjacency.keys()].sort(cmp)) {
    if (seen.has(start)) continue;
    const stack = [start];
    const leftGroups = new Set<number>();
    const rightGroups = new Set<number>();
    const pins = new Set<string>();
    seen.add(start);
    while (stack.length > 0) {
      const node = stack.pop() as string;
      if (node.startsWith("b")) leftGroups.add(Number(node.slice(1)));
      else rightGroups.add(Number(node.slice(1)));
      for (const next of adjacency.get(node) ?? []) {
        if (!seen.has(next)) {
          seen.add(next);
          stack.push(next);
        }
      }
    }
    for (const group of leftGroups) {
      for (const pin of left.groups[group] as string[]) {
        if (right.pinToGroup.has(pin)) pins.add(pin);
      }
    }
    const leftSide = [...leftGroups]
      .sort((a, b) => a - b)
      .map((index) => (left.groups[index] as string[]).filter((pin) => right.pinToGroup.has(pin)))
      .filter((group) => group.length > 0);
    const rightSide = [...rightGroups]
      .sort((a, b) => a - b)
      .map((index) => (right.groups[index] as string[]).filter((pin) => left.pinToGroup.has(pin)))
      .filter((group) => group.length > 0);
    // 1:1 且成员一模一样 = 只是网名换了个写法，不算连接差异。
    // 但组数相同、成员不同（悬空脚被接上 / 某只脚挪走）必须报出来，否则会漏掉真实的短路。
    if (leftSide.length === 1 && rightSide.length === 1) {
      const only = (leftSide[0] as string[]).join(",");
      if (only === (rightSide[0] as string[]).join(",")) continue;
    }
    const kind =
      leftSide.length > 1 && rightSide.length > 1
        ? "mixed"
        : leftSide.length > 1
          ? "merged"
          : rightSide.length > 1
            ? "split"
            : "moved";
    changes.push({ pins: [...pins].sort(compareEndpoint), before: leftSide, after: rightSide, kind });
  }

  const ok = pinsOnlyInBefore.length === 0 && pinsOnlyInAfter.length === 0 && changes.length === 0;
  const parts: string[] = [];
  parts.push(ok ? "电连接分区一致（忽略网名）" : "电连接分区不一致");
  parts.push(`${String(common.length)} 只引脚参与比对`);
  if (changes.length > 0) parts.push(`${String(changes.length)} 处连接被改写`);
  if (pinsOnlyInBefore.length > 0 || pinsOnlyInAfter.length > 0) {
    parts.push(`引脚 少了 ${String(pinsOnlyInBefore.length)} 多了 ${String(pinsOnlyInAfter.length)}`);
  }
  return { ok, pinsOnlyInBefore, pinsOnlyInAfter, changes, summary: parts.join("；") };
}

/** 差异转成人读的 Markdown 清单，给闸门报告与开发笔记共用。 */
export function describeDiff(diff: SnapshotDiff): string {
  const lines: string[] = [];
  if (diff.ok) return `- ${diff.summary}\n`;

  // 分区结论放最前面：它决定"这张重画的图能不能替代原图"。
  // 按网名比对失败、但分区等价，说明差异只是网名/写法不同，不是接错。
  lines.push(`### 电连接分区：${diff.partitions.ok ? "等价" : "不等价"}`, "");
  lines.push(`- ${diff.partitions.summary}`);
  for (const change of diff.partitions.changes) {
    const before = change.before.map((group) => `[${group.join(", ")}]`).join(" + ");
    const after = change.after.map((group) => `[${group.join(", ")}]`).join(" + ");
    const kindLabel =
      change.kind === "merged" ? "并网" : change.kind === "split" ? "拆网" : change.kind === "moved" ? "脚位变动" : "又并又拆";
    lines.push(`- ${kindLabel}：改前 ${before} → 改后 ${after}`);
  }
  lines.push("");
  if (diff.partitions.pinsOnlyInBefore.length > 0) {
    lines.push(`- 只在改前出现的引脚：${diff.partitions.pinsOnlyInBefore.join(", ")}`);
  }
  if (diff.partitions.pinsOnlyInAfter.length > 0) {
    lines.push(`- 只在改后出现的引脚：${diff.partitions.pinsOnlyInAfter.join(", ")}`);
  }
  if (!diff.partitions.ok && diff.partitions.changes.length === 0) lines.push("");
  else if (diff.partitions.ok) {
    lines.push("");
    lines.push("> 分区等价：下面的网名/字段差异不影响电连接。", "");
  }
  const group = (title: string, items: readonly string[]): void => {
    if (items.length === 0) return;
    lines.push(`### ${title}（${String(items.length)}）`, "");
    for (const item of items) lines.push(`- ${item}`);
    lines.push("");
  };
  group("改前有、改后没有的器件", diff.partsOnlyInBefore);
  group("改后有、改前没有的器件", diff.partsOnlyInAfter);
  if (diff.changedParts.length > 0) {
    lines.push(`### 器件字段变了（${String(diff.changedParts.length)}）`, "");
    for (const change of diff.changedParts) {
      lines.push(`- ${change.ref} ${change.field}: ${JSON.stringify(change.before)} → ${JSON.stringify(change.after)}`);
    }
    lines.push("");
  }
  group("改前有、改后没有的网络", diff.netsOnlyInBefore);
  group("改后有、改前没有的网络", diff.netsOnlyInAfter);
  if (diff.netPinChanges.length > 0) {
    lines.push(`### 网络端点变了（${String(diff.netPinChanges.length)}）`, "");
    for (const change of diff.netPinChanges) {
      const removed = change.onlyInBefore.length > 0 ? `-${change.onlyInBefore.join(" -")}` : "";
      const added = change.onlyInAfter.length > 0 ? ` +${change.onlyInAfter.join(" +")}` : "";
      lines.push(`- ${change.net}: ${removed}${added}`);
    }
    lines.push("");
  }
  if (diff.pinNetChanges.length > 0) {
    lines.push(`### 引脚归属变了（${String(diff.pinNetChanges.length)}）`, "");
    for (const change of diff.pinNetChanges) {
      lines.push(`- ${change.ref}.${change.pin}: ${change.before === "" ? "(未接)" : change.before} → ${change.after === "" ? "(未接)" : change.after}`);
    }
    lines.push("");
  }
  lines.unshift(`- ${diff.summary}`, "");
  return `${lines.join("\n")}`;
}
