/**
 * 原理图一致性闸门（T6）。
 *
 * 判据来源：`03-验收检查.ps1`（冒烟级文本体检）。这里不另立口径，只把那 8 条
 * 换成可被代码调用的形式；ps1 自己也承认它只是"这一版比上一版好没好"的粗查。
 *
 * 为什么不照抄 ps1 的正则：ps1 用"全文匹配 + 手工括号配对"来认 `(hide yes)`
 * 属于哪个 property，块边界靠截取，遇到换行/属性顺序变化就会把相邻属性的隐藏
 * 标志算错。解析成语法树之后，属性块与坐标天然带归属，口径反而更稳。
 *
 * 与脚本的两处差异（都写进 detail，让人能自己判断）：
 *   · 层次图纸数：ps1 的判定是 `$sheetCount -ge 2`（注释里写"按功能块"、目标是
 *     >=5）。按"脚本优先"取 >=2，但 detail 会标出目标 >=5。
 *   · text 数：ps1 只判 >=1，接口要求 >= 功能块数，所以缺省用层次图纸数估功能块。
 *
 * 离格检查在 ps1 点名的 symbol 原点与 wire 端点之外，补了标号（label /
 * global_label / hierarchical_label）与 junction：这几处同样是用 1.27 栅格画的，
 * 放歪了照样会连不上，只是 ps1 没查。
 */
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { atomOf, childOf, childrenOf, headOf, numberOf, parseSexpr } from "./sexpr.js";
/** KiCad 的默认栅格；与 ps1 的 $GRID 一致。 */
const GRID = 1.27;
/** 坐标判离格的容差；与 ps1 的 $TOL 一致。 */
const TOLERANCE = 0.001;
/** ps1 认定的"电源网络名"，用普通 global_label 画就是错。 */
const POWER_LABEL = /^(?:GND|VCC|VDD|\+?\d+V\d*)$/;
/** ps1 认定的通用占位符号。 */
const PLACEHOLDER = "Device:U_chip";
/** ps1 在 sheetCount > 0 分支里用的阈值（注释与计划写的是 5）。 */
const SHEET_THRESHOLD = 2;
function isList(node) {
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
function isHidden(node, insideEffects = false) {
    if (!Array.isArray(node))
        return false;
    for (const item of node) {
        if (!Array.isArray(item)) {
            // 裸原子只在 effects 里才是隐藏标志；别的上下文里可能是某个值。
            if (insideEffects && item === "hide")
                return true;
            continue;
        }
        if (headOf(item) === "hide") {
            if (atomOf(item, 1) !== "no")
                return true;
            continue;
        }
        if (isHidden(item, insideEffects || headOf(item) === "effects"))
            return true;
    }
    return false;
}
function isOffGrid(value) {
    return Math.abs(value - Math.round(value / GRID) * GRID) > TOLERANCE;
}
/** 记录一组图纸坐标（symbol 原点、wire 端点、标号、结点）。 */
function countPoint(tally, at) {
    if (at === null)
        return;
    for (const value of [numberOf(at, 1), numberOf(at, 2)]) {
        if (!Number.isFinite(value))
            continue;
        tally.coordinates += 1;
        if (isOffGrid(value))
            tally.offGrid += 1;
    }
}
/** 深度优先遍历所有列表，用于属性块这种可能出现任意深度的节点。 */
function walk(node, visit) {
    if (!Array.isArray(node))
        return;
    // 库定义不是图纸对象：里面的 Value 是符号自带字段，算进来会冤枉每一份内嵌符号缓存的图纸。
    if (headOf(node) === 'lib_symbols')
        return;
    visit(node);
    for (const item of node) {
        if (Array.isArray(item))
            walk(item, visit);
    }
}
function tallyOf(root) {
    const tally = {
        placeholderChip: 0,
        emptyValue: 0,
        hiddenReference: 0,
        hiddenValue: 0,
        powerLabels: 0,
        hierarchicalLabels: 0,
        labels: 0,
        sheets: 0,
        texts: 0,
        offGrid: 0,
        coordinates: 0,
    };
    // 属性块可能出现在符号实例里，也可能在别处；ps1 也是全文统计，这里同样扫全树。
    walk(root, (list) => {
        if (headOf(list) !== "property")
            return;
        const name = atomOf(list, 1);
        if (name === "Reference" && isHidden(list))
            tally.hiddenReference += 1;
        if (name !== "Value")
            return;
        if (isHidden(list))
            tally.hiddenValue += 1;
        if (atomOf(list, 2) === "")
            tally.emptyValue += 1;
    });
    // 顶层元素才代表图纸上的对象；库定义嵌在 lib_symbols 里，不能重复计数。
    for (const element of root) {
        if (!Array.isArray(element))
            continue;
        switch (headOf(element)) {
            case "symbol": {
                // 只有带 lib_id 的才是实例；lib_symbols 里的定义没有 lib_id。
                const libId = childOf(element, "lib_id");
                if (libId === null)
                    break;
                if (atomOf(libId, 1).includes(PLACEHOLDER))
                    tally.placeholderChip += 1;
                countPoint(tally, childOf(element, "at"));
                break;
            }
            case "wire": {
                const pts = childOf(element, "pts");
                if (pts === null)
                    break;
                for (const xy of childrenOf(pts, "xy"))
                    countPoint(tally, xy);
                break;
            }
            case "junction":
            case "label":
            case "hierarchical_label":
            case "global_label": {
                countPoint(tally, childOf(element, "at"));
                const name = headOf(element);
                if (name === "hierarchical_label")
                    tally.hierarchicalLabels += 1;
                if (name === "label")
                    tally.labels += 1;
                if (name === "global_label" && POWER_LABEL.test(atomOf(element, 1)))
                    tally.powerLabels += 1;
                break;
            }
            case "sheet": {
                // ps1 的口径是 `(sheet (at`：没有 at 的 sheet 不计。
                if (childOf(element, "at") !== null)
                    tally.sheets += 1;
                break;
            }
            case "text": {
                // ps1 的口径是 `(text "`：首项必须是字符串字面量。
                if (typeof element[1] === "string")
                    tally.texts += 1;
                break;
            }
            default:
                break;
        }
    }
    return tally;
}
function report(checks) {
    const text = checks.map((check) => `${check.passed ? "[PASS]" : "[FAIL]"} ${check.id} ${check.detail}`).join("\n");
    return { ok: checks.every((check) => check.passed), checks, text };
}
function syntaxReport(id, label, detail) {
    return report([{ id, label, passed: false, count: 0, detail }]);
}
function messageOf(error) {
    return error instanceof Error ? error.message : String(error);
}
/**
 * 对一份原理图文本跑 8 项判据。
 *
 * 解析失败时返回单条 `syntax` 判据（而不是假装 8 项都是 0）：连括号都不配平的
 * 文件，任何计数都没有意义，把原因直接摆在报告第一行更有用。
 */
export function checkSchematicText(text, opts = {}) {
    let root;
    try {
        root = parseSexpr(text);
    }
    catch (error) {
        return syntaxReport("syntax", "图纸语法可解析", `S-expression 解析失败：${messageOf(error)}`);
    }
    const tally = tallyOf(root);
    const given = opts.blockCount;
    const useGiven = given !== undefined && Number.isFinite(given) && given > 0;
    // 功能块数：调用方能给就给；否则用层次图纸数当代理（无层次页时没有可用的分块信号，取 1）。
    const requiredBlocks = useGiven ? Math.floor(given ?? 1) : tally.sheets > 0 ? tally.sheets : 1;
    const requiredSource = useGiven ? "由调用方给定" : tally.sheets > 0 ? "按层次图纸数估" : "无分块信号，取 1";
    const checks = [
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
            passed: tally.hiddenReference === 0,
            count: tally.hiddenReference,
            detail: `隐藏 Reference 的属性 ${tally.hiddenReference} 个（目标 0）`,
        },
        {
            id: "hidden-value",
            label: "被隐藏的 Value",
            passed: tally.hiddenValue === 0,
            count: tally.hiddenValue,
            detail: `隐藏 Value 的属性 ${tally.hiddenValue} 个（目标 0）`,
        },
        {
            id: "power-label",
            label: "电源网络用了普通 global_label",
            passed: tally.powerLabels === 0,
            count: tally.powerLabels,
            detail: `电源名 global_label ${tally.powerLabels} 个（目标 0，应改电源符号）`,
        },
        {
            id: "hierarchy-sheets",
            label: "层次图纸数量",
            passed: tally.sheets === 0
                ? tally.hierarchicalLabels + tally.labels > 0
                : tally.sheets >= SHEET_THRESHOLD,
            count: tally.sheets,
            detail: tally.sheets === 0
                ? `无层次图纸；回退看端口/标签：端口 ${tally.hierarchicalLabels} / 标签 ${tally.labels}（至少 1 个）`
                : `层次图纸 ${tally.sheets} 张（ps1 判据 >=${SHEET_THRESHOLD}，计划目标 >=5）`,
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
export function checkSchematicFile(file, opts = {}) {
    let text;
    try {
        text = readFileSync(file, "utf8");
    }
    catch (error) {
        const code = error.code ?? "unknown";
        return syntaxReport("file", "图纸可读取", `读取 ${basename(file)} 失败（${code}）`);
    }
    return checkSchematicText(text, opts);
}
