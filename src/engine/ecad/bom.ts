/**
 * BOM 与元件成本（S156）。
 *
 * 数据源优先 tscircuit 的 `circuit.json`：`source_component` 给位号、值、立创编号候选，
 * 没有它的工程（网表建板 / 只改过图纸）用 `buildBomFromSchematic` 从 `.kicad_sch` 折成同一套四件套，
 * `cad_component.model_step_url` 给「真库名/真封装名」。价格来自缓存（`price.ts`），
 * 拿不到价就空着并计入「未定价」，不按型号猜价。
 *
 * 立创的 `supplier_part_numbers.jlcpcb` 是多选一：第一个是主选，后面是替代料。
 * BOM 只按主选计价，替代料在「替代」列里列出来，便于缺货时换料。
 */

import { readFileSync } from "node:fs";
import { basename } from "node:path";

import type { PriceQuote } from "../datasheet/price.js";
import { findRootSchematic, readSchematic } from "../schematic/model.js";

export interface BomLine {
  /** 分组键：主选编号 + 值 + 封装。 */
  readonly key: string;
  readonly refs: string[];
  readonly qty: number;
  readonly value: string;
  readonly footprint: string;
  readonly lcsc: string;
  readonly alternatives: string[];
  readonly unitPriceUsd: number | null;
  readonly stock: number | null;
  readonly mpn: string;
  readonly brand: string;
  readonly subtotalUsd: number | null;
}

export interface BomReport {
  readonly ok: boolean;
  readonly error: string;
  readonly circuitFile: string;
  readonly lines: BomLine[];
  readonly componentCount: number;
  /** 有价格的行数与总行数。 */
  readonly priced: number;
  /** 有价格的行覆盖的元件数（按数量算）。 */
  readonly pricedComponents: number;
  readonly partsUsd: number;
  /** 没有立创编号的行数。 */
  readonly missingLcsc: number;
  readonly notes: string[];
}

const EMPTY_REPORT: BomReport = {
  ok: false,
  error: "",
  circuitFile: "",
  lines: [],
  componentCount: 0,
  priced: 0,
  pricedComponents: 0,
  partsUsd: 0,
  missingLcsc: 0,
  notes: [],
};

const MODEL_LIB = /kicad-mod-cache\.tscircuit\.com\/[\d.]*\/?([^/]+)\/([^/]+)\.(?:step|wrl)/iu;
const VALUE_KEYS = [
  "display_resistance",
  "display_capacitance",
  "display_inductance",
  "display_value",
  "display_name",
  "display_current",
  "display_voltage",
  "display_frequency",
] as const;

interface CircuitElement {
  readonly type?: unknown;
  readonly [key: string]: unknown;
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** 元件值的展示文本：优先 tscircuit 给的 `display_*`，否则退到型号。 */
function valueOf(component: CircuitElement): string {
  for (const key of VALUE_KEYS) {
    const text = textOf(component[key]);
    if (text !== "") return text;
  }
  const mpn = textOf(component["manufacturer_part_number"]);
  if (mpn !== "") return mpn;
  // tscircuit 的类型名形如 `simple_connector`：去掉前缀当兜底值，比空白好认。
  return textOf(component["ftype"]).replace(/^simple_/u, "");
}

function lcscCodes(component: CircuitElement): string[] {
  const supplier = component["supplier_part_numbers"] as { jlcpcb?: unknown } | undefined;
  const list = supplier?.jlcpcb;
  if (!Array.isArray(list)) return [];
  return list.map((item) => textOf(item)).filter((code) => /^C\d+$/u.test(code));
}

function refCompare(a: string, b: string): number {
  const split = (ref: string): [string, number] => {
    const found = /^([A-Za-z_]+)(\d+)$/u.exec(ref);
    return found === null ? [ref, 0] : [found[1] ?? ref, Number(found[2] ?? 0)];
  };
  const [prefixA, numA] = split(a);
  const [prefixB, numB] = split(b);
  return prefixA === prefixB ? numA - numB : prefixA.localeCompare(prefixB);
}

/** 解析 `circuit.json`，按「主选编号 + 值 + 封装」分组。 */
export function buildBom(circuitJsonText: string, circuitFile = ""): BomReport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(circuitJsonText);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { ...EMPTY_REPORT, circuitFile, error: "读不懂 circuit.json：" + reason };
  }
  if (!Array.isArray(parsed)) {
    return { ...EMPTY_REPORT, circuitFile, error: "circuit.json 不是数组，应该是一串元件与走线" };
  }
  const elements = parsed as CircuitElement[];
  const footprints = new Map<string, string>();
  for (const element of elements) {
    if (element.type !== "cad_component") continue;
    const model = textOf(element["model_step_url"]);
    const found = MODEL_LIB.exec(model);
    const sourceId = textOf(element["source_component_id"]);
    if (found === null || sourceId === "") continue;
    footprints.set(sourceId, (found[1] ?? "") + ":" + (found[2] ?? ""));
  }

  const parts: BomPart[] = [];
  for (const element of elements) {
    if (element.type !== "source_component") continue;
    const ref = textOf(element["name"]);
    if (ref === "") continue;
    const codes = lcscCodes(element);
    parts.push({
      ref,
      value: valueOf(element),
      footprint: footprints.get(textOf(element["source_component_id"])) ?? "",
      lcsc: codes[0] ?? "",
      alternatives: codes.slice(1),
    });
  }
  return buildBomFromParts(parts, circuitFile);
}

/** 「位号 / 值 / 封装 / 立创编号」四件套：circuit.json 与原理图都能折成它。 */
export interface BomPart {
  readonly ref: string;
  readonly value: string;
  readonly footprint: string;
  /** 主选立创编号；没有就空串。 */
  readonly lcsc?: string;
  /** 替代料编号。 */
  readonly alternatives?: readonly string[];
}

/**
 * 由「四件套」生成 BOM（S265）。
 *
 * 为什么要它：BOM 原来只认 tscircuit 的 circuit.json——一旦不跑 tscircuit（网表建板 / 只改了原理图），
 * 整条成本链就断了。原理图里本来就有位号、值、封装，缺的只是立创编号，所以先把能算的算出来，
 * 缺的列在说明里，而不是让工具直接失败。分组口径与 circuit.json 那条路完全一致。
 */
export function buildBomFromParts(parts: readonly BomPart[], sourceFile = "", sourceNote = ""): BomReport {
  const groups = new Map<string, { refs: string[]; value: string; footprint: string; lcsc: string; alternatives: string[] }>();
  for (const part of parts) {
    const lcsc = (part.lcsc ?? "").trim();
    const value = part.value.trim();
    const footprint = part.footprint.trim();
    const key = lcsc + "|" + value + "|" + footprint;
    const group = groups.get(key) ?? { refs: [], value, footprint, lcsc, alternatives: [] };
    group.refs.push(part.ref);
    for (const code of part.alternatives ?? []) {
      const text = code.trim();
      if (text !== "" && !group.alternatives.includes(text)) group.alternatives.push(text);
    }
    groups.set(key, group);
  }

  const lines: BomLine[] = [...groups.entries()]
    .map(([key, group]) => {
      const refs = group.refs.slice().sort(refCompare);
      return {
        key,
        refs,
        qty: refs.length,
        value: group.value,
        footprint: group.footprint,
        lcsc: group.lcsc,
        alternatives: group.alternatives,
        unitPriceUsd: null,
        stock: null,
        mpn: "",
        brand: "",
        subtotalUsd: null,
      };
    })
    .sort((a, b) => refCompare(a.refs[0] ?? "", b.refs[0] ?? ""));

  const missingLcsc = lines.filter((line) => line.lcsc === "").length;
  const notes: string[] = [];
  if (sourceNote !== "") notes.push(sourceNote);
  if (missingLcsc > 0) notes.push(missingLcsc + " 行没有立创编号：这些行按位号照列，价格留空");
  if (lines.some((line) => line.alternatives.length > 0)) notes.push("有替代料的行只按主选计价，替代编号列在表里");
  return {
    ...EMPTY_REPORT,
    ok: true,
    circuitFile: sourceFile,
    lines,
    componentCount: parts.length,
    missingLcsc,
    notes,
  };
}

/**
 * 从一份原理图折 BOM：没跑 tscircuit（没有 circuit.json）时，位号 / 值 / 封装图纸里本来就有，
 * 缺的只是立创编号与价格——列留空，分组仍走 buildBomFromParts。
 */
export function buildBomFromSchematicFile(schematicFile: string): BomReport {
  const read = readSchematic(schematicFile);
  const parts: BomPart[] = read.report.components
    .filter((component) => !component.dnp)
    .map((component) => ({ ref: component.ref, value: component.value, footprint: component.footprint }));
  return buildBomFromParts(
    parts,
    schematicFile,
    "BOM 来自原理图 " + basename(schematicFile) + "：图纸里没有立创编号，价格列留空（可按位号补编号后查价）",
  );
}

/**
 * 在若干候选目录里找一份能读的原理图并折成 BOM；一份都没有返回 null。
 *
 * 候选顺序由调用方给：构建产物目录在前（图纸就在板子旁边），手绘层放最后。
 */
export function buildBomFromSchematic(roots: readonly string[]): BomReport | null {
  for (const root of roots) {
    if (root.trim() === "") continue;
    const schematicFile = findRootSchematic(root);
    if (schematicFile === null) continue;
    try {
      const report = buildBomFromSchematicFile(schematicFile);
      if (report.componentCount > 0) return report;
    } catch {
      // 读不懂就换下一份图纸；这里不替调用方决定报错文案。
    }
  }
  return null;
}

/** 把缓存里的报价贴到 BOM 上，重算合计。 */
export function applyQuotes(report: BomReport, quotes: Record<string, PriceQuote>): BomReport {
  const lines = report.lines.map((line) => {
    const quote = quotes[line.lcsc];
    if (quote === undefined) return line;
    return {
      ...line,
      unitPriceUsd: quote.priceUsd,
      stock: quote.stock,
      mpn: quote.mpn,
      brand: quote.brand,
      subtotalUsd: Math.round(quote.priceUsd * line.qty * 10000) / 10000,
    };
  });
  const priced = lines.filter((line) => line.unitPriceUsd !== null);
  const partsUsd = Math.round(priced.reduce((sum, line) => sum + (line.subtotalUsd ?? 0), 0) * 10000) / 10000;
  const unpriced = lines.length - priced.length;
  const notes = report.notes.slice();
  if (unpriced > 0 && priced.length > 0) notes.push(unpriced + " 行还没有价格：点「查价」联网取，或稍后再看");
  return {
    ...report,
    lines,
    priced: priced.length,
    pricedComponents: priced.reduce((sum, line) => sum + line.qty, 0),
    partsUsd,
    notes,
  };
}

/** 读工程里的 `circuit.json`（与 kicad 目录同级）并出 BOM。 */
export function readBom(circuitFile: string): BomReport {
  try {
    return buildBom(readFileSync(circuitFile, "utf8"), circuitFile);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { ...EMPTY_REPORT, circuitFile, error: "读不到 circuit.json：" + reason };
  }
}

const money = (value: number | null): string => (value === null ? "" : value.toFixed(4));

export function renderBomMarkdown(report: BomReport): string {
  const rows = [
    "| 位号 | 数量 | 值 | 封装 | 立创 | 替代 | 单价 USD | 小计 USD | 库存 |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...report.lines.map((line) =>
      "| " +
      [
        line.refs.join(", "),
        String(line.qty),
        line.value,
        line.footprint,
        line.lcsc,
        line.alternatives.join(", "),
        money(line.unitPriceUsd),
        money(line.subtotalUsd),
        line.stock === null ? "" : String(line.stock),
      ].join(" | ") +
      " |",
    ),
    "",
    "共 " + String(report.lines.length) + " 行 / " + String(report.componentCount) + " 个元件；元件成本 $" + report.partsUsd.toFixed(4) +
      "（" + String(report.priced) + "/" + String(report.lines.length) + " 行有价）",
  ];
  if (report.notes.length > 0) rows.push("", ...report.notes.map((note) => "- " + note));
  return rows.join("\n") + "\n";
}

function csvCell(value: string): string {
  return /[",\n]/u.test(value) ? '"' + value.replace(/"/gu, '""') + '"' : value;
}

/** 嘉立创贴片 BOM 的常用列顺序；价格列放最后，方便直接导入表格。 */
export function renderBomCsv(report: BomReport): string {
  const header = ["Comment", "Designator", "Footprint", "LCSC Part #", "Quantity", "MPN", "Brand", "Unit Price USD", "Subtotal USD", "Alternatives"];
  const rows = report.lines.map((line) => [
    line.value,
    line.refs.join(","),
    line.footprint,
    line.lcsc,
    String(line.qty),
    line.mpn,
    line.brand,
    money(line.unitPriceUsd),
    money(line.subtotalUsd),
    line.alternatives.join(","),
  ]);
  return [header, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
}
