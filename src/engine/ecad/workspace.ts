/**
 * ECAD 工作区规划（S290）。
 *
 * 从 tsci.ts 拆出来：tscircuit 构建整条流水线已移除，工作区本身不再依赖任何
 * 外部构建后端。名字若还叫 tsci，会让人以为插件仍然靠它建板。
 *
 * 目录约定：hardware/{schematic,kicad,libs,out}。
 *   schematic/ 手绘层与手写模型出图的目标位置
 *   kicad/     原理图与板子的成品目录（读写的唯一位置）
 *   libs/      从 KiCad 库抽取的符号/封装与 3D 模型
 *   out/       gerber / step / svg 成品
 */

import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { pickRootSchematic } from "./schematic-set.js";

/** 初始化时真正创建的四个目录（S290：不再建 circuit/）。 */
export const ECAD_DIRS = ["schematic", "kicad", "libs", "out"] as const;
export type EcadDirName = (typeof ECAD_DIRS)[number];

export interface EcadWorkspace {
  /** 工程根（含 program/、hardware/ 的那一层）。 */
  readonly projectDir: string;
  /** `hardware/`：ECAD 工作区根。 */
  readonly root: string;
  /**
   * 旧 tscircuit 源码目录的**路径**（不再创建、不再读取）。
   * 保留字段只是为了不让老工程里遗留的 circuit/ 被误判成别的目录（S290）。
   */
  readonly circuitDir: string;
  readonly schematicDir: string;
  readonly kicadDir: string;
  readonly libsDir: string;
  readonly outDir: string;
  /** 是否已初始化（kicad/ 存在）。 */
  readonly initialized: boolean;
}

/** 在 `hardware/` 下规划目录；不建目录（初始化由 initEcadWorkspace 负责）。 */
const KICAD_SUBDIR_NAMES = new Set(["kicad", "pcb", "hw"]);

export function planEcadWorkspace(projectDir: string, hardwareDir: string): EcadWorkspace {
  // hardwareDir 有两种形态：`hardware/`（工程自带子目录）或 `hardware/kicad`（只有 KiCad 子目录）。
  // 后一种要回到它的上一级，否则子目录会被算成 hardware/kicad/schematic（S133）。
  const root = hardwareDir !== ""
    ? (KICAD_SUBDIR_NAMES.has(basename(hardwareDir)) ? dirname(hardwareDir) : hardwareDir)
    : join(projectDir, "hardware");
  return {
    projectDir,
    root,
    circuitDir: join(root, "circuit"),
    schematicDir: join(root, "schematic"),
    kicadDir: join(root, "kicad"),
    libsDir: join(root, "libs"),
    outDir: join(root, "out"),
    initialized: existsSync(join(root, "kicad")),
  };
}

export interface InitResult {
  readonly ok: boolean;
  readonly error: string;
  readonly created: readonly string[];
  readonly workspace: EcadWorkspace;
}

/**
 * 建 hardware/{schematic,kicad,libs,out} 四个目录。
 *
 * 只建目录：以前还会写 circuit/package.json 固定 tscircuit 版本，现在没有任何
 * 需要预先安装的依赖，写一份空工程骨架反而会让人以为还得 npm install（S290）。
 */
export function initEcadWorkspace(workspace: EcadWorkspace): InitResult {
  const created: string[] = [];
  try {
    for (const dir of [workspace.root, workspace.schematicDir, workspace.kicadDir, workspace.libsDir, workspace.outDir]) {
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
        created.push(dir);
      }
    }
    return { ok: true, error: "", created, workspace };
  } catch (error) {
    return {
      ok: false,
      error: "初始化 ECAD 工作区失败：" + (error instanceof Error ? error.message : String(error)),
      created,
      workspace,
    };
  }
}

export interface LatestKicadBuild {
  readonly ok: boolean;
  readonly error: string;
  readonly kicadDir: string;
  readonly pcbFile: string;
  readonly schematicFile: string;
}

/**
 * 布线器的工作目录与派生板子不算「最近一次构建」。
 *
 * KiCadRoutingTools 把每一步的中间结果写在 `<板名>.kicad_pcb.autoroute/` 下（`step04_route.kicad_pcb`
 * 这类文件比成品板新），不排除掉的话面板与工具报的「最近构建」会指向中间步骤——那份板子没有
 * 原理图、也不是最终产物。
 */
function isRouterWorkingPath(name: string): boolean {
  return (
    name.includes(".autoroute") ||
    name.endsWith(".auto.kicad_pcb") ||
    name.endsWith(".norm.kicad_pcb") ||
    // 自有规则布线的两份中间产物（S195/S198）：它们不是构建产物，
    // 上次布线的输出不该在下一轮被当成「最新构建」再布一次。
    name.endsWith(".own.kicad_pcb") ||
    name.endsWith(".own-plane.kicad_pcb")
  );
}

/** 在若干根目录下找最新的 `.kicad_pcb`，同目录里的 `.kicad_sch` 一并返回。 */
function newestKicadProject(roots: readonly string[]): { kicadDir: string; pcbFile: string; schematicFile: string } | null {
  let best: { kicadDir: string; pcbFile: string; schematicFile: string; mtimeMs: number } | null = null;
  const stack = roots.filter((root) => existsSync(root));
  while (stack.length > 0) {
    const current = stack.pop() as string;
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || isRouterWorkingPath(entry.name)) continue;
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(path);
        continue;
      }
      if (!entry.name.endsWith(".kicad_pcb")) continue;
      let mtimeMs = 0;
      try {
        mtimeMs = statSync(path).mtimeMs;
      } catch {
        continue;
      }
      // 同一毫秒内写完的两份产物在 Windows 上时间戳可能相等；相等时按路径字典序定胜负，
      // 否则遍历顺序（readdir 的实现细节）会让「取最新」变成不确定的行为。
      if (best !== null && (mtimeMs < best.mtimeMs || (mtimeMs === best.mtimeMs && path <= best.pcbFile))) continue;
      // 分页图里 readdir 先命中 _p1 的情况很常见，入口一律按根图认（S288）。
      const schematicFile = pickRootSchematic(current) || undefined;
      best = { kicadDir: current, pcbFile: path, schematicFile: schematicFile ?? "", mtimeMs };
    }
  }
  return best === null ? null : { kicadDir: best.kicadDir, pcbFile: best.pcbFile, schematicFile: best.schematicFile };
}

/**
 * 取最近一次建出的 KiCad 工程。
 *
 * S290 起只剩 `hardware/kicad/` 一处产物目录（tscircuit 的 circuit/dist 已不再生成），
 * 找不到时给一句能照着做的错误，而不是让调用方拿到空路径。
 */
export function findLatestKicadBuild(workspace: EcadWorkspace): LatestKicadBuild {
  const found = newestKicadProject([workspace.kicadDir]);
  if (found === null) {
    return {
      ok: false,
      error: "还没有可用的 KiCad 工程：把 .kicad_sch 放进 hardware/ 后跑一次 ecad_design（或先 ecad_sch_emit 出手绘图）",
      kicadDir: "",
      pcbFile: "",
      schematicFile: "",
    };
  }
  return { ok: true, error: "", ...found };
}
