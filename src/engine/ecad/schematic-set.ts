/**
 * 分页原理图整套搬运 + 根图识别（S288）。
 *
 * ecad_design 建板前要把源图搬进 hardware/kicad。分页图的子页不是靠目录列表连的，而是根图里
 * 每条 (sheet ... (property "Sheetfile" "xxx_p1.kicad_sch")) 记住相对文件名：只搬根图，
 * KiCad 打开就只剩一页（子页断链）。所以搬的时候必须整套一起搬，名字一个都不改。
 *
 * 反方向同样要管：上一版是分页图、这一版换成单页时，目标目录里遗留的 _p*.kicad_sch 会让
 * KiCad 仍然展开过期分页；只清 <根名>_p<数字>.kicad_sch 这一种模式，别的一概不碰。
 */

import { copyFileSync, existsSync, readdirSync, rmSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const SCH_EXT = ".kicad_sch";
const PRO_EXT = ".kicad_pro";

function fileStem(name: string): string {
  return name.endsWith(SCH_EXT) ? name.slice(0, name.length - SCH_EXT.length) : name;
}

/** 是不是 <根名>_p<数字>.kicad_sch 这一种子页。 */
function isPageOf(name: string, stem: string): boolean {
  if (!name.endsWith(SCH_EXT)) return false;
  const prefix = stem + "_p";
  if (!name.startsWith(prefix)) return false;
  return /^\d+$/u.test(name.slice(prefix.length, name.length - SCH_EXT.length));
}

/**
 * 目录里哪张是根图（层次图的入口）。
 *
 * 认法按可信度递减：与 .kicad_pro 同名的那张 → 不带 _p<数字> 后缀的那张 → 只剩子页时退第一张。
 * 不能直接 readdirSync().find(name => name.endsWith(".kicad_sch"))：分页目录里第一个命中的
 * 往往就是 _p1，读进 KiCad 会当成单页图。
 */
export function pickRootSchematic(dir: string): string {
  let names: string[];
  try {
    names = readdirSync(dir).filter((name) => name.endsWith(SCH_EXT)).sort();
  } catch {
    return "";
  }
  if (names.length === 0) return "";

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

  const root = names.find((name) => !/_p\d+\.kicad_sch$/u.test(name));
  if (root !== undefined) return join(dir, root);
  return join(dir, names[0] as string);
}

export interface SchematicSetCopy {
  /** 这次搬过去的文件名（根图在前）。 */
  readonly copied: readonly string[];
  /** 从目标目录清掉的过期子页；只有 <根名>_p<数字>.kicad_sch 这一种会被清。 */
  readonly removed: readonly string[];
}

/**
 * 把 fromDir 里属于 rootName 这套分页图的所有文件搬到 toDir，名字保持不变。
 *
 * 搬：根图 + 所有 <根名>_p<数字>.kicad_sch + <根名>.kicad_pro（有才搬）。
 * 清：toDir 里同一套图遗留、这一版源图已经没有的子页。不碰别的文件，也不动源目录。
 */
export function copySchematicSet(fromDir: string, toDir: string, rootName: string): SchematicSetCopy {
  const root = basename(rootName);
  if (!root.endsWith(SCH_EXT)) throw new Error("分页拷贝：根图必须是 .kicad_sch（" + root + "）");
  const stem = fileStem(root);
  const source = join(fromDir, root);
  if (!existsSync(source)) throw new Error("分页拷贝：源图不存在（" + source + "）");
  const sameDir = resolve(fromDir) === resolve(toDir);

  const copied: string[] = [];
  const keep = new Set<string>();
  const place = (name: string): void => {
    if (!sameDir) copyFileSync(join(fromDir, name), join(toDir, name));
    copied.push(name);
    keep.add(name);
  };

  place(root);
  for (const name of readdirSync(fromDir).sort()) {
    if (isPageOf(name, stem)) place(name);
  }
  const project = stem + PRO_EXT;
  if (existsSync(join(fromDir, project))) place(project);

  const removed: string[] = [];
  for (const name of readdirSync(toDir)) {
    if (!isPageOf(name, stem) || keep.has(name)) continue;
    rmSync(join(toDir, name), { force: true });
    removed.push(name);
  }
  return { copied, removed };
}
