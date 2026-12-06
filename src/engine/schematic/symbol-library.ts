/**
 * 符号库定位：把 libId 落到「一个能读的 .kicad_sym 文件 + 库里那条记录的名字」。
 *
 * 三层来源，顺序固定：
 *   1. 参考子集（ECAD_SYMBOL_SUBSET 可覆盖）——本工程校对过的符号
 *   2. 本机 KiCad 官方库
 *   3. 源图自带的 `lib_symbols`
 * 前两层由 symbol-map 判定（库目录、原因码、缓存都在它那儿），这一层只补第三层：
 * 自定义符号（`1_Amplifier:ADA4505-1` 这种）在官方库里不存在，但原理图的符号缓存
 * 里带着完整定义，抽出来就是一份合法的符号库，整页写出器因此不必去改源图。
 *
 * 为什么必须改名：builder 按 libId 冒号后半段在文件里找记录（官方 Device.kicad_sym
 * 的记录名就是裸 "R"），缓存里的记录名却是 "Device:R"；原样写出去它一条也找不到。
 *
 * 为什么切片而不是把 AST 重新序列化：sexpr.ts 的原子不保留「原来有没有引号」，
 * 重新序列化会把 `(exclude_from_sim no)` 写成 `(exclude_from_sim "no")`，或者反过来
 * 把带空格的名字写坏。所以树只用来判定「有没有、是哪条」，写出用原文切片。
 *
 * 实测口径（test/fixtures/kicad-10-d-nfc/col1.kicad_sch）：符号单元
 * （`ADA4505-1_1_1` 这类）嵌在父记录内部，切片自带整套单元，不用另外拼。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { atomOf, childOf, childrenOf, headOf, parseSexpr } from "./sexpr.js";
import { findSymbol } from "./symbol-map.js";

export interface LibraryResolution {
  readonly libraryPath: string;
  readonly symbolName: string;
  readonly source: "subset" | "kicad" | "embedded";
}

export interface ResolveSymbolLibraryOptions {
  /** 器件所在图纸的绝对路径：自定义符号的定义在这个文件的 `lib_symbols` 里。 */
  readonly sourceSchematic?: string;
  /** 抽取结果的落盘目录；默认由调用方给 os.tmpdir() 下的子目录。 */
  readonly cacheDir: string;
  /** 子集优先（默认 true）。关掉只剩官方库优先，源图仍是最后兜底。 */
  readonly preferSubset?: boolean;
}

export interface EmbeddedSymbolExtraction {
  readonly file: string;
  readonly extracted: string[];
  readonly missing: string[];
}

/** KiCad 8 的库文件版本号：builder 只检查顶层是 kicad_symbol_lib，写一个被广泛接受的值比跟着版本号漂移稳。 */
const LIB_VERSION = "20231120";
const GENERATOR = "ecad-symbol-library";
/** 文件名里的源图哈希取前 16 位：够区分，又不会把临时目录路径顶到 Windows 上限。 */
const HASH_CHARS = 16;
const SLUG_CHARS = 40;

/** 拆 libId，并挡掉会让缓存文件名跨目录的名字。 */
function splitLibId(libId: string): { library: string; symbol: string } | null {
  const separator = libId.indexOf(":");
  if (separator < 1 || separator === libId.length - 1) return null;
  if (/[\\/]/u.test(libId)) return null;
  return { library: libId.slice(0, separator), symbol: libId.slice(separator + 1) };
}

/**
 * 从 `start` 处的 `(` 找到配对的 `)` 之后的位置。
 *
 * 这不是第二个解析器：结构判定全部交给 sexpr.ts，这里只负责「原文的哪一段属于这条记录」。
 * 字符串里的括号不算结构，转义字符跟着一起跳过。
 */
function endOfRecord(source: string, start: number): number {
  let depth = 0;
  for (let index = start; index < source.length; index += 1) {
    const char = source[index];
    if (char === '"') {
      index += 1;
      while (index < source.length && source[index] !== '"') {
        if (source[index] === "\\") index += 1;
        index += 1;
      }
      continue;
    }
    if (char === "(") {
      depth += 1;
      continue;
    }
    if (char === ")") {
      depth -= 1;
      if (depth === 0) return index + 1;
      if (depth < 0) return -1;
    }
  }
  return -1;
}

/** 取 `(symbol "Lib:Name" ...)` 的原文切片；同名文字也可能出现在属性值里，所以切片要回解析器复核。 */
function sliceRecord(source: string, libId: string): string | null {
  const needle = `(symbol "${libId}"`;
  let from = 0;
  for (;;) {
    const start = source.indexOf(needle, from);
    if (start < 0) return null;
    const end = endOfRecord(source, start);
    if (end > 0) {
      const slice = source.slice(start, end);
      try {
        const node = parseSexpr(slice);
        if (headOf(node) === "symbol" && atomOf(node, 1) === libId) return slice;
      } catch {
        // 片段不完整（理论上不该发生），继续找下一处同名文字。
      }
    }
    from = start + needle.length;
  }
}

/** 供外部按名字切片的稳定入口：边界由 parseSexpr 复核，不靠正则猜（emit 的 powerOutPins 用它）。 */
export function sliceSymbolRecord(source: string, libId: string): string | null {
  return sliceRecord(source, libId);
}

/** 只改记录头部的名字；内部单元名本来就是裸名。 */
function renameRecord(record: string, libId: string, bare: string): string {
  const head = `(symbol "${libId}"`;
  return head === record.slice(0, head.length) ? `(symbol "${bare}"` + record.slice(head.length) : record;
}

/** 包成合法的 kicad_symbol_lib；每条记录整体缩进两格，读出来和 KiCad 自己写的形状一致。 */
function renderLibrary(records: readonly string[]): string {
  const body = records.map((record) =>
    record
      .replace(/\r\n/gu, "\n")
      .split("\n")
      .map((line) => `  ${line}`)
      .join("\n"),
  );
  return ["(kicad_symbol_lib", `  (version ${LIB_VERSION})`, `  (generator "${GENERATOR}")`, ...body, ")", ""].join("\n");
}

/** 缓存文件名 = 这批 libId + 源图 sha256：同一份源图反复解析不会越写越多，源图一改就换文件。 */
function cacheFileFor(libIds: readonly string[], source: string, cacheDir: string): string {
  const digest = createHash("sha256").update(source, "utf8").digest("hex").slice(0, HASH_CHARS);
  const slug = [...libIds]
    .sort()
    .join("+")
    .replace(/[^A-Za-z0-9._-]+/gu, "_")
    .slice(0, SLUG_CHARS);
  return join(cacheDir, `embedded-${slug}-${digest}.kicad_sym`);
}

/** 内容一致就不写：重复调用要复用同一个文件（mtime 都不变），而不是每跑一次换一份。 */
function writeIfChanged(file: string, content: string): void {
  if (existsSync(file)) {
    try {
      if (readFileSync(file, "utf8") === content) return;
    } catch {
      // 读不动就当内容不一致，直接覆盖。
    }
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content, "utf8");
}

/**
 * 批量把源图 `lib_symbols` 里的记录抽成一份符号库。
 *
 * 返回 null 的情形：源图不存在或读不了、不是 KiCad 原理图、一条都没抽到（没有可写的文件）。
 * 部分命中时 `missing` 里留着没定义的名字，调用方据此决定报错还是换库。
 */
export function extractEmbeddedSymbols(
  sourceSchematic: string,
  names: readonly string[],
  cacheDir: string,
): EmbeddedSymbolExtraction | null {
  if (!existsSync(sourceSchematic)) return null;
  let source: string;
  try {
    source = readFileSync(sourceSchematic, "utf8");
  } catch {
    return null;
  }

  let definitions: Set<string>;
  try {
    const root = parseSexpr(source);
    if (headOf(root) !== "kicad_sch") return null;
    const libSymbols = childOf(root, "lib_symbols");
    definitions = new Set(
      childrenOf(libSymbols, "symbol")
        .map((node) => atomOf(node, 1))
        .filter((name) => name !== ""),
    );
  } catch {
    return null;
  }

  const records: string[] = [];
  const extracted: string[] = [];
  const missing: string[] = [];
  for (const libId of new Set(names)) {
    const parts = splitLibId(libId);
    if (parts === null || !definitions.has(libId)) {
      missing.push(libId);
      continue;
    }
    const record = sliceRecord(source, libId);
    if (record === null) {
      missing.push(libId);
      continue;
    }
    records.push(renameRecord(record, libId, parts.symbol));
    extracted.push(libId);
  }
  if (extracted.length === 0) return null;

  const file = cacheFileFor(extracted, source, cacheDir);
  writeIfChanged(file, renderLibrary(records));
  return { file, extracted, missing };
}

/**
 * 给一只器件找符号库文件。找不到就返回 null（调用方自己决定是报错还是跳过）。
 *
 * 先问 symbol-map：子集命中 / 官方库命中都用它给的路径与记录名，保持与其它模块同一口径；
 * 只有两边都没有、又给了源图时，才从源图的符号缓存里抽一份。
 */
export function resolveSymbolLibrary(
  libId: string,
  options: ResolveSymbolLibraryOptions,
): LibraryResolution | null {
  const parts = splitLibId(libId);
  if (parts === null) return null;

  const lookup = findSymbol(libId, { preferSubset: options.preferSubset !== false });
  if (lookup.found !== null) {
    return {
      libraryPath: lookup.found.libraryPath,
      symbolName: lookup.found.symbolName,
      source: lookup.found.source,
    };
  }

  if (options.sourceSchematic === undefined || options.sourceSchematic === "") return null;
  const extraction = extractEmbeddedSymbols(options.sourceSchematic, [libId], options.cacheDir);
  if (extraction === null || extraction.extracted.length === 0) return null;
  return { libraryPath: extraction.file, symbolName: parts.symbol, source: "embedded" };
}
