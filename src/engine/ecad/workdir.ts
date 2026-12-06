/**
 * 中间产物归位（S293）。
 *
 * 为什么要有：一次构建会留下 .norm/.auto/.own 候选板、.kicad_pcb.autoroute/ 里每一步的中间板、
 * 以及 .bak 回滚点。工具侧早在 S290 就只认成品（pcb-file.ts 的 isWorkingArtifact），
 * 但人打开工程还是看到一堆版本、不知道该打开哪一个——这份代码解决的是人的问题。
 *
 * 口径：
 *   · 只归位已知的中间产物，不认识的用户文件一个都不动；
 *   · 归位到 <kicad 目录>/.work/：点开头的目录，KiCad 的最近工程与文件选择器都不列它；
 *   · .auto/.own 候选板在 apply 之前是「待验收成果」，所以只由 ecad_design 收尾或显式
 *     ecad_clean 触发，不在布线结束时偷偷搬；
 *   · .bak 是唯一不可重现的东西（KiCad 里手工改过、又不想丢的那一版），默认一份都不删；
 *     传 keepBackups 才按最新 N 份轮转。
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

import { pickBoardFile, pickProjectFile } from "./pcb-file.js";
import { pickRootSchematic, sheetFiles } from "./schematic-set.js";

export const WORK_DIR = ".work";
/** 我们自己写的 README 第一行标记；没有这个标记的 README 是用户手写的，不覆盖。 */
const AUTHORITY_MARK = "<!-- dsh-ecad:authority -->";

export interface IntermediateSweep {
  readonly ok: boolean;
  readonly error: string;
  /** 归位目标目录（apply 之前只是算出来的路径）。 */
  readonly workDir: string;
  /** 会被 / 已经被归位的文件与目录名。 */
  readonly moved: readonly string[];
  /** 判定为成品或用户文件、不动的名字。 */
  readonly kept: readonly string[];
  /** 写出的说明文件；空串表示没写。 */
  readonly readme: string;
  /** 没写说明的原因（目录里已有手写 README 等）。 */
  readonly readmeSkipped: string;
}

/** 已知的中间产物：只有这些会被归位，其余文件名一律当用户文件。 */
export function isIntermediateArtifact(name: string): boolean {
  if (name === WORK_DIR || name === "README.md") return false;
  if (name.endsWith(".bak")) return true;
  // KRT 每一步的中间板：<板名>.kicad_pcb.autoroute/step04_route.kicad_pcb
  if (name.endsWith(".autoroute")) return true;
  if (/\.kicad_pcb\.autoroute$/u.test(name)) return true;
  // 候选板与名字归一化副本：.auto / .own / .own-plane / .norm
  if (/\.(?:norm|auto|own|own-plane)\.kicad_pcb$/u.test(name)) return true;
  // 手工备份：PCB-backup.kicad_pcb / PCB_backup
  if (/[-_]backup(?:\.kicad_pcb)?$/u.test(name)) return true;
  return false;
}

/** 成品或用户文件：这些名字一个都不动。 */
function authorityNames(dir: string): Set<string> {
  const keep = new Set<string>(["README.md", "fp-lib-table", "sym-lib-table", ".kicad_dru"]);
  const project = pickProjectFile(dir);
  if (project !== "") keep.add(basename(project));
  const board = pickBoardFile(dir);
  if (board !== "") keep.add(basename(board));
  const root = pickRootSchematic(dir);
  if (root !== "") {
    keep.add(basename(root));
    for (const file of sheetFiles(root)) keep.add(basename(file));
  }
  return keep;
}

/** 只算不搬：给 dry-run 与测试用。 */
export function planSweep(dir: string): { moved: string[]; kept: string[] } {
  const keep = authorityNames(dir);
  const moved: string[] = [];
  const kept: string[] = [];
  let names: string[];
  try {
    names = readdirSync(dir).sort();
  } catch {
    return { moved, kept };
  }
  for (const name of names) {
    if (keep.has(name) || !isIntermediateArtifact(name)) kept.push(name);
    else moved.push(name);
  }
  return { moved, kept };
}

/** 同名文件已在 .work/ 里时顺延 -2、-3，绝不覆盖上一轮的现场。 */
function freeName(dir: string, name: string): string {
  if (!existsSync(join(dir, name))) return name;
  let index = 2;
  while (existsSync(join(dir, name + "-" + String(index)))) index += 1;
  return name + "-" + String(index);
}

/** 只保留最新 N 份 .bak，其余删除（默认不调用：.bak 是唯一不可重现的东西）。 */
function pruneBackups(workDir: string, keep: number): string[] {
  if (keep < 0) return [];
  let names: string[];
  try {
    names = readdirSync(workDir).filter((name) => name.includes(".bak")).sort();
  } catch {
    return [];
  }
  const dropped = names.slice(0, Math.max(0, names.length - keep));
  for (const name of dropped) rmSync(join(workDir, name), { force: true });
  return dropped;
}

/** 在 kicad 目录写一份「成品是哪几个文件」的说明；已有手写 README 时不覆盖。 */
function writeAuthorityReadme(dir: string): { path: string; skipped: string } {
  const target = join(dir, "README.md");
  if (existsSync(target)) {
    let text = "";
    try {
      text = readFileSync(target, "utf8");
    } catch {
      text = "";
    }
    if (!text.includes(AUTHORITY_MARK)) {
      return { path: "", skipped: "目录里已有一份手写的 README.md（没有插件标记），没有覆盖它" };
    }
  }
  const project = pickProjectFile(dir);
  const board = pickBoardFile(dir);
  const root = pickRootSchematic(dir);
  const pages = root === "" ? [] : sheetFiles(root);
  const lines = [
    AUTHORITY_MARK,
    "# 这个目录里哪些文件是成品",
    "",
    "打开工程就选这几个，其余都在 `.work/` 里，随时可以删：",
    "",
    "| 文件 | 作用 |",
    "| --- | --- |",
    ...(project === "" ? [] : ["| `" + basename(project) + "` | KiCad 工程文件，双击它打开 |"]),
    ...(root === "" ? [] : ["| `" + basename(root) + "` | 原理图根图纸（层次图入口） |"]),
    ...pages.map((page) => "| `" + page + "` | 原理图子页 |"),
    ...(board === "" ? [] : ["| `" + basename(board) + "` | PCB |"]),
    "",
    "- `.work/`：中间产物（候选板、布线中间步、备份）。删掉不影响成品，需要复现时重跑即可。",
    "- `.bak` 是唯一不可重现的回滚点（在 KiCad 里手工改过的那一版），默认保留。",
    "- 这份说明由 dsh-ecad 每次构建收尾时重写；自己改会被下一次覆盖。",
    "",
  ];
  writeFileSync(target, lines.join("\n"), "utf8");
  return { path: target, skipped: "" };
}

/**
 * 把中间产物归位到 .work/。
 *
 * 默认只算不搬（apply 默认 false）：ecad_clean 要人先看一眼清单。
 */
export function sweepIntermediates(
  dir: string,
  options: { readonly apply?: boolean; readonly keepBackups?: number } = {},
): IntermediateSweep {
  const empty = { ok: false, error: "", workDir: join(dir, WORK_DIR), moved: [], kept: [], readme: "", readmeSkipped: "" };
  if (!existsSync(dir)) {
    return { ...empty, error: "还没有可整理的目录（" + dir + "）：先跑一次 ecad_design 或 ecad_sch_emit" };
  }
  const plan = planSweep(dir);
  const workDir = join(dir, WORK_DIR);
  if (options.apply !== true) {
    return { ...empty, ok: true, moved: plan.moved, kept: plan.kept, workDir };
  }
  const moved: string[] = [];
  if (plan.moved.length > 0) {
    mkdirSync(workDir, { recursive: true });
    for (const name of plan.moved) {
      renameSync(join(dir, name), join(workDir, freeName(workDir, name)));
      moved.push(name);
    }
  }
  if (typeof options.keepBackups === "number") pruneBackups(workDir, options.keepBackups);
  const readme = writeAuthorityReadme(dir);
  return { ...empty, ok: true, workDir, moved, kept: plan.kept, readme: readme.path, readmeSkipped: readme.skipped };
}
