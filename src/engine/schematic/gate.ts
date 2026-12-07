/**
 * 原理图一致性闸门（T6）：对写出的 .kicad_sch 做冒烟级文本体检。
 *
 * 八条判据（id 与 checkSchematicText 里的一一对应）：
 *   1. generic-chip      通用占位符号 Device:U_chip 不出现；
 *   2. empty-value       每个器件都有非空 Value；
 *   3. off-grid          symbol 原点 / wire 端点 / label 类标号 / junction 全在 1.27mm 栅格；
 *   4. hidden-reference  Reference 不得被隐藏；
 *   5. hidden-value      Value 同样不得隐藏；
 *   6. power-label       电源网不得用普通 global_label，必须挂电源符号；
 *   7. hierarchy-sheets  层次图纸数 >= 2（目标是 >=5，detail 里标出差距）；
 *   8. text-blocks       说明文字数 >= 功能块数（缺省用层次图纸数估功能块）。
 *
 * 判据只认写出的文本，不认「这一版比上一版好没好」：同一份产物重跑结论不变。
 *
 * 不用全文正则认属性隐藏：块边界靠截取，遇到换行/属性顺序变化会把相邻属性的隐藏
 * 标志算错；解析成语法树后属性块与坐标天然带归属，口径更稳。
 *
 * 离格检查覆盖 symbol 原点与 wire 端点，另外补了标号（label / global_label /
 * hierarchical_label）与 junction：这几处同样按 1.27 栅格画，放歪了照样连不上。
 */

import { readFileSync } from "node:fs";
import { basename } from "node:path";

import { atomOf, childOf, childrenOf, headOf, numberOf, parseSexpr, type SExprNode } from "./sexpr.js";

/** 单项判据。count 是该项的实测数量（布尔类判据为违规数）。 */
export interface GateCheck {
  readonly id: string;
  readonly label: string;
  readonly passed: boolean;
  readonly count: number;
  readonly detail: string;
}

/** 整份图纸的判据集合；text 是给人看的纯文本报告，一行一项。 */
export interface GateReport {
  readonly ok: boolean;
  readonly checks: readonly GateCheck[];
  readonly text: string;
}

export interface GateOptions {
  /** 功能块数，用来判 text 是否够。缺省按层次图纸数估（无层次页时取 1）。 */
  readonly blockCount?: number;
}

/** KiCad 的默认栅格：判离格就按它算（符号、线、标号、结点都画在这个格上）。 */
const GRID = 1.27;

/** 坐标判离格的容差：吸收浮点误差，1e-3 远小于半格，不会漏判真正放歪的点。 */
const TOLERANCE = 0.001;

/** 电源网络名：这些网必须挂电源符号，用普通 global_label 画就是错的。 */
const POWER_LABEL = /^(?:GND|VCC|VDD|\+?\d+V\d*)$/;

/** 通用占位符号：真器件没落图时 builder 会塞它，出现即说明符号映射失败。 */
const PLACEHOLDER = "Device:U_chip";

/** 层次图纸数下限取 2：单页工程不建层次也能过；目标值是 5，差距写进 detail。 */
const SHEET_THRESHOLD = 2;

interface Tally {
  placeholderChip: number;
  emptyValue: number;
  hiddenReference: number;
  hiddenValue: number;
  /**
   * power:* 符号实例数。
   *
   * KiCad 的电源符号（power:GND / power:+3V3 / power:PWR_FLAG）自带隐藏的位号（#PWR01）
   * 与隐藏的值，这是符号库的既定写法，不是"人把器件字段藏起来了"。判据 4/5 要扣掉它们，
   * 否则一挂电源符号就必然判不合格（P3 换成电源符号后实测 hidden-reference / hidden-value 双双报错）。
   */
  powerSymbols: number;
  powerLabels: number;
  /** 根图纸里出现过的电源名 global_label（用来和 sheet pin 名比对）。 */
  powerLabelNames: string[];
  /** 层次图纸上声明过的 sheet pin 名：这些名字的 global_label 是跨页连通的正当写法。 */
  sheetPins: Set<string>;
  hierarchicalLabels: number;
  labels: number;
  sheets: number;
  texts: number;
  offGrid: number;
  coordinates: number;
}

function isList(node: SExprNode | null | undefined): node is SExprNode[] {
  return Array.isArray(node);
}

/**
 * 属性是否被隐藏。
 *
 * 要同时认三种写法，否则换一版 KiCad 就漏判：
 *   · `(property "Reference" "R1" ... (hide yes))`  —— KiCad 10 常见
 *   · `(property ... (effects (font ...) (hide yes)))` —— 嵌在 effects 里
 *   · `(property ... (effects (font ...) hide))`      —— 更老的裸标志
 * `(hide no)` 不算隐藏。
 */
function isHidden(node: SExprNode, insideEffects = false): boolean {
  if (!Array.isArray(node)) return false;
  for (const item of node) {
    if (!Array.isArray(item)) {
      // 裸原子只在 effects 里才是隐藏标志；别的上下文里可能是某个值。
      if (insideEffects && item === "hide") return true;
      continue;
    }
    if (headOf(item) === "hide") {
      if (atomOf(item, 1) !== "no") return true;
      continue;
    }
    if (isHidden(item, insideEffects || headOf(item) === "effects")) return true;
  }
  return false;
}

function isOffGrid(value: number): boolean {
  return Math.abs(value - Math.round(value / GRID) * GRID) > TOLERANCE;
}

/** 记录一组图纸坐标（symbol 原点、wire 端点、标号、结点）。 */
function countPoint(tally: Tally, at: SExprNode[] | null): void {
  if (at === null) return;
  for (const value of [numberOf(at, 1), numberOf(at, 2)]) {
    if (!Number.isFinite(value)) continue;
    tally.coordinates += 1;
    if (isOffGrid(value)) tally.offGrid += 1;
  }
}

/** 深度优先遍历所有列表，用于属性块这种可能出现任意深度的节点。 */
function walk(node: SExprNode, visit: (list: SExprNode[]) => void): void {
  if (!Array.isArray(node)) return;
  // 库定义不是图纸对象：里面的 Value 是符号自带字段，算进来会冤枉每一份内嵌符号缓存的图纸。
  if (headOf(node) === 'lib_symbols') return;
  visit(node);
  for (const item of node) {
    if (Array.isArray(item)) walk(item, visit);
  }
}

/**
 * 与 sheet pin 名对不上的电源 global_label。
 *
 * 根图纸给每个 sheet pin 拉一小段线再挂 global_label 是跨页连通的唯一写法
 * （sheet pin 之间不会自动互连），所以「名字能对上 sheet pin」的不算违规；
 * 对不上的仍要退回电源符号 —— 那是子页里画错了。
 */
function unmatchedPowerLabels(tally: Tally): string[] {
  return tally.powerLabelNames.filter((name) => !tally.sheetPins.has(name));
}

function tallyOf(root: SExprNode[]): Tally {
  const tally: Tally = {
    placeholderChip: 0,
    emptyValue: 0,
    hiddenReference: 0,
    hiddenValue: 0,
    powerSymbols: 0,
    powerLabels: 0,
    powerLabelNames: [],
    sheetPins: new Set<string>(),
    hierarchicalLabels: 0,
    labels: 0,
    sheets: 0,
    texts: 0,
    offGrid: 0,
    coordinates: 0,
  };

  // 属性块可能出现在符号实例里，也可能在别处；判据按全文统计，这里扫全树。
  walk(root, (list) => {
    if (headOf(list) === "symbol") {
      const libId = list.find((item) => Array.isArray(item) && headOf(item) === "lib_id");
      const id = libId === undefined ? "" : String(atomOf(libId, 1) ?? "");
      if (id.startsWith("power:")) tally.powerSymbols += 1;
      return;
    }
    if (headOf(list) !== "property") return;
    const name = atomOf(list, 1);
    if (name === "Reference" && isHidden(list)) tally.hiddenReference += 1;
    if (name !== "Value") return;
    if (isHidden(list)) tally.hiddenValue += 1;
    if (atomOf(list, 2) === "") tally.emptyValue += 1;
  });

  // 顶层元素才代表图纸上的对象；库定义嵌在 lib_symbols 里，不能重复计数。
  for (const element of root) {
    if (!Array.isArray(element)) continue;
    switch (headOf(element)) {
      case "symbol": {
        // 只有带 lib_id 的才是实例；lib_symbols 里的定义没有 lib_id。
        const libId = childOf(element, "lib_id");
        if (libId === null) break;
        if (atomOf(libId, 1).includes(PLACEHOLDER)) tally.placeholderChip += 1;
        countPoint(tally, childOf(element, "at"));
        break;
      }
      case "wire": {
        const pts = childOf(element, "pts");
        if (pts === null) break;
        for (const xy of childrenOf(pts, "xy")) countPoint(tally, xy);
        break;
      }
      case "junction":
      case "label":
      case "hierarchical_label":
      case "global_label": {
        countPoint(tally, childOf(element, "at"));
        const name = headOf(element);
        if (name === "hierarchical_label") tally.hierarchicalLabels += 1;
        if (name === "label") tally.labels += 1;
        if (name === "global_label" && POWER_LABEL.test(atomOf(element, 1))) {
          tally.powerLabels += 1;
          tally.powerLabelNames.push(atomOf(element, 1));
        }
        break;
      }
      case "sheet": {
        // 口径：没有 (at …) 的 sheet 不计——它不占图纸位置，数进来会虚增层次数。
        if (childOf(element, "at") !== null) tally.sheets += 1;
        // sheet pin 的名字就是跨页网络名：记录它，才能区分「根图纸上正当的端口标签」
        // 与「子页里拿 global_label 冒充电源符号」。
        for (const pin of childrenOf(element, "pin")) tally.sheetPins.add(atomOf(pin, 1));
        break;
      }
      case "text": {
        // 口径：text 首项必须是字符串字面量，否则不算一条说明文字。
        if (typeof element[1] === "string") tally.texts += 1;
        break;
      }
      default:
        break;
    }
  }

  return tally;
}

function report(checks: GateCheck[]): GateReport {
  const text = checks.map((check) => `${check.passed ? "[PASS]" : "[FAIL]"} ${check.id} ${check.detail}`).join("\n");
  return { ok: checks.every((check) => check.passed), checks, text };
}

function syntaxReport(id: string, label: string, detail: string): GateReport {
  return report([{ id, label, passed: false, count: 0, detail }]);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 对一份原理图文本跑 8 项判据。
 *
 * 解析失败时返回单条 `syntax` 判据（而不是假装 8 项都是 0）：连括号都不配平的
 * 文件，任何计数都没有意义，把原因直接摆在报告第一行更有用。
 */
export function checkSchematicText(text: string, opts: GateOptions = {}): GateReport {
  let root: SExprNode[];
  try {
    root = parseSexpr(text);
  } catch (error) {
    return syntaxReport("syntax", "图纸语法可解析", `S-expression 解析失败：${messageOf(error)}`);
  }

  const tally = tallyOf(root);
  const given = opts.blockCount;
  const useGiven = given !== undefined && Number.isFinite(given) && given > 0;
  // 功能块数：调用方能给就给；否则用层次图纸数当代理（无层次页时没有可用的分块信号，取 1）。
  const requiredBlocks = useGiven ? Math.floor(given ?? 1) : tally.sheets > 0 ? tally.sheets : 1;
  const requiredSource = useGiven ? "由调用方给定" : tally.sheets > 0 ? "按层次图纸数估" : "无分块信号，取 1";

  const checks: GateCheck[] = [
    {
      id: "generic-chip",
      label: "通用占位符号",
      passed: tally.placeholderChip === 0,
      count: tally.placeholderChip,
      detail: `Device:U_chip 占位符号 ${tally.placeholderChip} 个（目标 0）`,
    },
    {
      id: "empty-value",
      label: "空 Value 的器件",
      passed: tally.emptyValue === 0,
      count: tally.emptyValue,
      detail: `Value 为空的器件 ${tally.emptyValue} 个（目标 0）`,
    },
    {
      id: "off-grid",
      label: "不在 1.27mm 栅格的点",
      passed: tally.offGrid === 0,
      count: tally.offGrid,
      detail: `离格 ${tally.offGrid} / 共 ${tally.coordinates} 个坐标（符号原点、导线端点、标号、结点）`,
    },
    {
      id: "hidden-reference",
      label: "被隐藏的 Reference",
      passed: tally.hiddenReference - tally.powerSymbols <= 0,
      count: Math.max(0, tally.hiddenReference - tally.powerSymbols),
      detail: `隐藏 Reference 的属性 ${tally.hiddenReference} 个，其中电源符号自带 ${tally.powerSymbols} 个（目标 0）`,
    },
    {
      id: "hidden-value",
      label: "被隐藏的 Value",
      passed: tally.hiddenValue - tally.powerSymbols <= 0,
      count: Math.max(0, tally.hiddenValue - tally.powerSymbols),
      detail: `隐藏 Value 的属性 ${tally.hiddenValue} 个，其中电源符号自带 ${tally.powerSymbols} 个（目标 0）`,
    },
    {
      id: "power-label",
      label: "电源网络用了普通 global_label",
      // 根图纸上给 sheet pin 拉线挂 global_label 是跨页连通的**唯一**做法（sheet pin 之间
      // 不会自动互连，电源符号也接不到 sheet pin 上），所以有层次图纸时这条判据不打根图纸。
      // 单页与子页仍要求用电源符号，避免同一张图上电源网出现两种语义。
      passed: unmatchedPowerLabels(tally).length === 0,
      count: unmatchedPowerLabels(tally).length,
      detail:
        tally.sheets > 0
          ? `层次图纸上的电源名 global_label：${tally.powerLabels} 个，其中 ${unmatchedPowerLabels(tally).length} 个不匹配任何 sheet pin（匹配的按端口惯例豁免）`
          : `电源名 global_label ${tally.powerLabels} 个（目标 0，应改电源符号）`,
    },
    {
      id: "hierarchy-sheets",
      label: "层次图纸数量",
      passed:
        tally.sheets === 0
          ? tally.hierarchicalLabels + tally.labels > 0
          : tally.sheets >= SHEET_THRESHOLD,
      count: tally.sheets,
      detail:
        tally.sheets === 0
          ? `无层次图纸；回退看端口/标签：端口 ${tally.hierarchicalLabels} / 标签 ${tally.labels}（至少 1 个）`
          : `层次图纸 ${tally.sheets} 张（判据 >=${SHEET_THRESHOLD}，目标 >=5）`,
    },
    {
      id: "text-blocks",
      label: "说明文字覆盖功能块",
      passed: tally.texts >= requiredBlocks,
      count: tally.texts,
      detail: `text 元素 ${tally.texts} 个，功能块 ${requiredBlocks} 个（${requiredSource}）`,
    },
  ];

  return report(checks);
}

/**
 * 对一份原理图文件跑同一套判据。文件读不到时返回单条 `file` 判据：
 * 找不到图纸和图纸不合格是两件事，混在 8 项里会让人误读成"图有问题"。
 */
export function checkSchematicFile(file: string, opts: GateOptions = {}): GateReport {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown";
    return syntaxReport("file", "图纸可读取", `读取 ${basename(file)} 失败（${code}）`);
  }
  return checkSchematicText(text, opts);
}
