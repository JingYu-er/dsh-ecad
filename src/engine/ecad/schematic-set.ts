/**
 * 分页原理图整套搬运 + 根图识别（S288；S293 改成参照式清理）。
 *
 * ecad_design 建板前要把源图搬进 hardware/kicad。分页图的子页不是靠目录列表连的，而是根图里
 * 每条 (sheet ... (property "Sheetfile" "HT7533-3_POWER_SUPPLY.kicad_sch")) 记住相对文件名：
 * 只搬根图，KiCad 打开就只剩一页（子页断链）。所以搬的时候必须整套一起搬，名字一个都不改。
 *
 * 反方向同样要管：上一版是分页图、这一版换成单页时，目标目录里遗留的子页会让 KiCad 仍然展开
 * 过期分页。S293 起子页按模块名命名，不再有 _p<数字> 后缀，所以「哪些文件属于这套图」只能
 * 从根图的 Sheetfile 清单里读——改了模块名之后旧文件名不符合任何模式，模式匹配永远抓不到。
 * 清理 = 上一版根图引用的清单 − 这一版引用的清单；_p<数字> 作为 S288 的兼容模式一并认。
 */

import { copyFileSync, existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const SCH_EXT = ".kicad_sch";
const PRO_EXT = ".kicad_pro";
/** 根图里引用子页的那条属性；KiCad 10 写的是 (property "Sheetfile" "名字.kicad_sch" …)。 */
const SHEETFILE = /\(property\s+"Sheetfile"\s+"((?:[^"\\]|\\.)*)"/gu;

function fileStem(name: string): string {
  return name.endsWith(SCH_EXT) ? name.slice(0, name.length - SCH_EXT.length) : name;
}

/** 兼容 S288 之前的 <根名>_p<数字>.kicad_sch；新命名不产生这种文件，但老工程里还会有。 */
function isPageOf(name: string, stem: string): boolean {
  if (!name.endsWith(SCH_EXT)) return false;
  const prefix = stem + "_p";
  if (!name.startsWith(prefix)) return false;
  return /^\d+$/u.test(name.slice(prefix.length, name.length - SCH_EXT.length));
}

/** 根图里引用的子页文件名（Sheetfile）；不是层次图、读不到时为数组空。 */
export function sheetFiles(rootPath: string): string[] {
  if (!existsSync(rootPath)) return [];
  let text = "";
  try {
    text = readFileSync(rootPath, "utf8");
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const match of text.matchAll(SHEETFILE)) {
    const raw = match[1] ?? "";
    // 属性值里的引号/反斜杠是转义的；文件名不可能带这些字符，还原后再比对才认得出同一套图。
    const name = raw.replace(/\\(["\\])/gu, "$1").trim();
    if (name !== "" && !out.includes(name)) out.push(name);
  }
  return out;
}

/**
 * 目录里哪张是根图（层次图的入口）。
 *
 * 认法按可信度递减：与 .kicad_pro 同名的那张 → 不是任何一份图引用的那张（根图不会被别人
 * 当子页引用）→ 不带 _p<数字> 后缀的那张 → 第一张。不能直接取 readdir 第一个：分页目录里
 * 第一个命中的往往就是子页，读进 KiCad 会当成单页图。
 */
export function pickRootSchematic(dir: string): string {
  let names: string[];
  try {
    names = readdirSync(dir).filter((name) => name.endsWith(SCH_EXT)).sort();
  } catch {
    return "";
  }
  if (names.length === 0) return "";
  if (names.length === 1) return join(dir, names[0] as string);

  let projects: string[];
  try {
    projects = readdirSync(dir).filter((name) => name.endsWith(PRO_EXT)).sort();
  } catch {
    projects = [];
  }
  for (const project of projects) {
    const wanted = fileStem(project) + SCH_EXT;
    if (names.includes(wanted)) return join(dir, wanted);
  }

  // 谁没被别的图引用，谁就是入口：这条对「按模块名命名、没有工程前缀」的命名是唯一可靠判据。
  const children = new Set<string>();
  for (const name of names) {
    for (const file of sheetFiles(join(dir, name))) children.add(basename(file));
  }
  const roots = names.filter((name) => !children.has(name));
  const pool = roots.length > 0 ? roots : names;
  const flat = pool.find((name) => !/_p\d+\.kicad_sch$/u.test(name));
  return join(dir, flat ?? (pool[0] as string));
}

export interface SchematicSetCopy {
  /** 这次搬过去的文件名（根图在前）。 */
  readonly copied: readonly string[];
  /** 从目标目录清掉的过期子页：上一版引用过、这一版不要了的那些，加上 _p<数字> 兼容模式。 */
  readonly removed: readonly string[];
}

/**
 * 把 fromDir 里属于 rootName 这套分页图的所有文件搬到 toDir，名字保持不变。
 *
 * 搬：根图 + 根图 Sheetfile 引用的子页 + <根名>.kicad_pro（有才搬）。
 * 清：toDir 里同一套图遗留、这一版已经没有的子页。不碰别的文件，也不动源目录。
 */
export function copySchematicSet(fromDir: string, toDir: string, rootName: string): SchematicSetCopy {
  const root = basename(rootName);
  if (!root.endsWith(SCH_EXT)) throw new Error("分页拷贝：根图必须是 .kicad_sch（" + root + "）");
  const stem = fileStem(root);
  const source = join(fromDir, root);
  if (!existsSync(source)) throw new Error("分页拷贝：源图不存在（" + source + "）");
  const sameDir = resolve(fromDir) === resolve(toDir);
  const targetRoot = join(toDir, root);
  // 覆盖之前先记下上一版引用了哪些子页：覆盖之后这份清单就变成这一版的了。
  const previous = sheetFiles(targetRoot);
  const fresh = new Set(sheetFiles(source));

  const copied: string[] = [];
  const keep = new Set<string>();
  const place = (name: string): void => {
    if (!sameDir) copyFileSync(join(fromDir, name), join(toDir, name));
    copied.push(name);
    keep.add(name);
  };

  place(root);
  for (const name of readdirSync(fromDir).sort()) {
    if (name === root) continue;
    if (!fresh.has(name) && !isPageOf(name, stem)) continue;
    place(name);
  }
  const project = stem + PRO_EXT;
  if (existsSync(join(fromDir, project))) place(project);

  const removed: string[] = [];
  const newSheets = new Set(sheetFiles(targetRoot));
  const referenced = new Set<string>([...previous, ...newSheets]);
  for (const name of readdirSync(toDir).sort()) {
    if (name === root) continue;
    // 只删两种情况：上一版引用过而这一版不要了（改模块名/删模块），或 _p<数字> 兼容残留。
    const stale = referenced.has(name) ? !newSheets.has(name) : isPageOf(name, stem);
    if (!stale || keep.has(name)) continue;
    rmSync(join(toDir, name), { force: true });
    removed.push(name);
  }
  return { copied, removed };
}
