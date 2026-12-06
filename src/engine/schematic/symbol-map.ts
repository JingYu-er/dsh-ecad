/**
 * 符号来源：把原理图里的 Lib:Name 解析到磁盘上真实的 .kicad_sym 文件。
 *
 * 只判断文件存在是不够的：官方库一个文件装几十到上千条 symbol 记录，文件在并不代表
 * 符号在，而 KiCad 没有给符号建索引，所以命中必须落到文本内容上。匹配串带上右引号，
 * 是为了不把派生单元当成本体——KiCad 把每个 body 写成 (symbol "R_0_1" 这样的独立记录，
 * 只匹配前缀会让 "R" 命中 "R_0_1"。
 *
 * 参考子集优先：它是参考工程抽出的常用符号，几十 KB 就能判命中；子集里的名字不带库
 * 前缀，所以按 Name 匹配、忽略库名，命中的 libId 仍保留调用方写的库名。
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface SymbolSource {
  readonly libId: string;
  readonly libraryPath: string;
  readonly symbolName: string;
  readonly source: "subset" | "kicad";
}

export interface SymbolLookup {
  readonly found: SymbolSource | null;
  /** 未命中时给出原因，调用方据此判断该补符号还是该装库。 */
  readonly reason?: string;
  /** 实际查过的路径，报错时可直接让人核对安装与命名。 */
  readonly searched: readonly string[];
}

/**
 * 随包的参考符号子集（S287）。
 *
 * 以前这里写死成作者机器上的绝对路径，换机后子集查不到、静默退回官方库，
 * 同一份 source.project.json 在不同机器上出的图就可能不一样。现在子集随包发布
 * （`assets/reference-symbols.kicad_sym`，`package.json` 的 files 已含 assets），
 * 解析顺序：env `ECAD_SYMBOL_SUBSET` → 随包文件 → 兼容旧的参考工程路径。
 */
const BUNDLED_SUBSET = fileURLToPath(new URL("../../../assets/reference-symbols.kicad_sym", import.meta.url));

/** 旧的参考工程路径，只作兼容；新环境不该依赖它。 */
const LEGACY_SUBSET = "D:/Admin/Desktop/ecad改进/参考/kicad-schematic-design/assets/drawing-patterns/reference-symbols.kicad_sym";

/** 本机可能装 KiCad 的位置；只保留真实存在的目录，searched 才不会出现假路径。 */
const DEFAULT_KICAD_DIRS = [
  "D:/app/KiCad/10.0/share/kicad/symbols",
  "C:/Program Files/KiCad/10.0/share/kicad/symbols",
  "C:/Program Files/KiCad/9.0/share/kicad/symbols",
  "C:/Program Files/KiCad/8.0/share/kicad/symbols",
];

/** 缓存作用域与缓存键的分隔符：路径里不会出现 NUL，拼键不会撞。 */
const SEP = "\u0000";

/** 按文件缓存正文；null 表示文件不存在或读不了，避免反复碰盘。 */
const textCache = new Map<string, string | null>();

/** 按 libId + 偏好缓存结论：未命中也要缓存，否则每次调用都要重扫几十 MB 文本。 */
const lookupCache = new Map<string, SymbolLookup>();

/** 当前的 env 快照；env 或安装位置一变就整片作废。 */
let cachedScope = "";

/**
 * 官方符号库目录，按优先级排列。
 *
 * 每次调用都重算：目录列表一旦缓存，测试里改 env、或者换机器装到别的位置，
 * 都会拿到陈旧的判断。
 */
export function kicadSymbolDirs(): string[] {
  const envDirs = (process.env.KICAD_SYMBOL_DIR ?? "")
    .split(delimiter)
    .flatMap((part) => part.split(/[\r\n]+/u))
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

  const dirs: string[] = [];
  const seen = new Set<string>();
  for (const dir of [...envDirs, ...DEFAULT_KICAD_DIRS]) {
    const key = dir.replace(/[\\/]+$/u, "").toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (isDirectory(dir)) dirs.push(dir);
  }
  return dirs;
}

/**
 * 参考子集文件路径；每次重算（测试会改 env）。
 *
 * env 显式给了就用它（测试与特殊工程）；否则优先随包文件，再退回旧参考工程路径；
 * 都没有时返回随包路径——`searched` 里能直接看到「该有的那个文件不在」。
 */
export function subsetSymbolFile(): string {
  const fromEnv = (process.env.ECAD_SYMBOL_SUBSET ?? "").trim();
  if (fromEnv.length > 0) return fromEnv;
  if (existsSync(BUNDLED_SUBSET)) return BUNDLED_SUBSET;
  if (existsSync(LEGACY_SUBSET)) return LEGACY_SUBSET;
  return BUNDLED_SUBSET;
}

/**
 * 查找一个符号。
 *
 * 顺序：参考子集（按 Name，忽略库名）→ 官方 <Lib>.kicad_sym。preferSubset 默认开，
 * 关掉时直接走官方库，用于确认"官方库到底有没有这个符号"。
 */
export function findSymbol(libId: string, opts: { preferSubset?: boolean } = {}): SymbolLookup {
  const preferSubset = opts.preferSubset !== false;
  const scope = subsetSymbolFile() + SEP + kicadSymbolDirs().join(SEP);
  if (scope !== cachedScope) {
    cachedScope = scope;
    textCache.clear();
    lookupCache.clear();
  }

  // preferSubset 会改变结论，缓存键必须带上它，否则先后的两次调用互相污染。
  const key = (preferSubset ? "s" : "k") + SEP + libId;
  const cached = lookupCache.get(key);
  if (cached !== undefined) return cached;

  const result = resolveSymbol(libId, preferSubset);
  lookupCache.set(key, result);
  return result;
}

function resolveSymbol(libId: string, preferSubset: boolean): SymbolLookup {
  const parsed = parseLibId(libId);
  if (parsed === null) return { found: null, reason: "bad-lib-id", searched: [] };

  const canonical = parsed.lib + ":" + parsed.name;
  const searched: string[] = [];
  const subset = subsetSymbolFile();

  let subsetText: string | null = null;
  if (preferSubset) {
    searched.push(subset);
    subsetText = readSymbolFile(subset);
    if (subsetText !== null && hasSymbol(subsetText, parsed.name)) {
      return { found: { libId: canonical, libraryPath: subset, symbolName: parsed.name, source: "subset" }, searched };
    }
  }

  const dirs = kicadSymbolDirs();
  let librarySeen = false;
  for (const dir of dirs) {
    const file = join(dir, parsed.lib + ".kicad_sym");
    searched.push(file);
    const text = readSymbolFile(file);
    if (text === null) continue;
    librarySeen = true;
    if (hasSymbol(text, parsed.name)) {
      return { found: { libId: canonical, libraryPath: file, symbolName: parsed.name, source: "kicad" }, searched };
    }
  }

  let reason: string;
  if (dirs.length === 0) {
    // 本机一个官方符号目录都没有：细分"是不是连子集也没了"，否则给出的下一步是错的。
    reason = preferSubset && subsetText === null ? "subset-missing" : "library-missing";
  } else {
    reason = librarySeen ? "symbol-missing" : "library-missing";
  }
  return { found: null, reason, searched };
}

/**
 * 解析 Lib:Name。
 *
 * 库名与符号名都是标识符；带路径分隔符的值会把 join 带出符号目录，按非法处理，
 * 不让调用方能拼出任意路径去读盘。
 */
function parseLibId(libId: string): { lib: string; name: string } | null {
  const raw = libId.trim();
  const at = raw.indexOf(":");
  if (at <= 0 || at === raw.length - 1) return null;
  const lib = raw.slice(0, at).trim();
  const name = raw.slice(at + 1).trim();
  if (lib.length === 0 || name.length === 0) return null;
  if (/[\\/]/u.test(lib) || /[\\/]/u.test(name)) return null;
  if (lib === ".." || name === "..") return null;
  return { lib, name };
}

function readSymbolFile(file: string): string | null {
  // Windows 路径大小写不敏感；键统一小写，避免同一个文件被读两遍。
  const key = file.toLowerCase();
  const cached = textCache.get(key);
  if (cached !== undefined) return cached;
  let text: string | null = null;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    text = null;
  }
  textCache.set(key, text);
  return text;
}

/** 右引号闭合是必须的：只匹配前缀会把 R_0_1 当成 R。 */
function hasSymbol(text: string, name: string): boolean {
  return text.includes('(symbol "' + name + '"');
}

function isDirectory(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}
