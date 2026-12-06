import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** 仓库内锁定副本。lib/engine/schematic/ 与 src/engine/schematic/ 向上三级都是包根。 */
export const VENDORED_BUILDER = resolve(dirname(fileURLToPath(import.meta.url)), "../../../vendor/huaqiu-schematic-builder/builder.js");

/** 仓库内锁定的模板目录：frame-style.json / module-frame.kicad_sch.fragment / project.kicad_pro。 */
export const VENDORED_TEMPLATES = resolve(dirname(fileURLToPath(import.meta.url)), "../../../vendor/huaqiu-schematic-builder");

export type UpstreamPoint = [number, number];
export type UpstreamEndpoint = UpstreamPoint | { reference: string; pin: string };

/** 与 vendor/huaqiu-schematic-builder/PROVENANCE.md 里的指纹表一致；换文件必须同时改这里。 */
export const VENDORED_FILES: Readonly<Record<string, string>> = {
  "builder.js": "f6974f1d8e65d27dbf7c4e8024cc554ed9a071b556703f88137879579ed93fc8",
  "grid-check-BgWU7a8j.js": "3d82ea60a3a66bf366b1aee2018e590563e1e4f492429cc53094b711a6e5e6c3",
};

/**
 * vendored 副本校验时发现的不一致。
 *
 * 只记录、不抛：指纹对不上通常是副本被手改过或打包漏了文件，画面仍可能对；
 * 直接 throw 会把所有出图路径一起判死。调用方把它并进产物 warnings，让人自己判断。
 */
export const vendoredWarnings: string[] = [];

let vendoredChecked = false;

/** 按 VENDORED_FILES 逐个核 sha256；缺文件也算不一致。只跑一次（副本在进程生命周期内不变）。 */
function verifyVendored(): void {
  if (vendoredChecked) return;
  vendoredChecked = true;
  const vendorDir = dirname(VENDORED_BUILDER);
  for (const [name, expected] of Object.entries(VENDORED_FILES)) {
    const file = join(vendorDir, name);
    if (!existsSync(file)) {
      vendoredWarnings.push("vendor 缺文件：" + name + "，构建器可能来自已安装插件");
      continue;
    }
    const actual = createHash("sha256").update(readFileSync(file)).digest("hex");
    if (actual !== expected) {
      // 只报前 12 位：warning 会进产物，全量哈希对看的人没有信息量。
      vendoredWarnings.push("vendor 副本指纹不符：" + name + "（期望 " + expected.slice(0, 12) + "…，实际 " + actual.slice(0, 12) + "…）");
    }
  }
}

export interface UpstreamPlacement {
  libraryPath: string;
  libId: string;
  reference: string;
  at: UpstreamPoint;
  value?: string;
  angle?: 0 | 90 | 180 | 270;
  mirror?: "x" | "y";
  unit?: number;
  footprint?: string;
  referenceAt?: UpstreamPoint;
  valueAt?: UpstreamPoint;
  fieldAngle?: number;
  hideReference?: boolean;
  hideValue?: boolean;
}

export interface UpstreamFrame {
  name: string;
  description: string;
  start: UpstreamPoint;
  end: UpstreamPoint;
}

export interface UpstreamRegion {
  at(local: UpstreamPoint): UpstreamPoint;
  addSymbol(spec: UpstreamPlacement): string;
  pin(reference: string, number: string): UpstreamPoint;
  wire(from: UpstreamEndpoint, to: UpstreamEndpoint, via?: UpstreamPoint[]): string[];
  label(name: string, at: UpstreamEndpoint, angle?: number): string;
  marker(kind: "junction" | "no_connect", at: UpstreamEndpoint): string;
  hierarchicalLabel(name: string, at: UpstreamEndpoint, angle?: number): string;
}

export interface UpstreamSchematic {
  region(spec: { name: string; description: string; origin: UpstreamPoint; size: UpstreamPoint }): UpstreamRegion;
  addSymbol(spec: UpstreamPlacement): string;
  pin(reference: string, number: string): UpstreamPoint;
  wire(from: UpstreamEndpoint, to: UpstreamEndpoint, via?: UpstreamPoint[]): string[];
  label(name: string, at: UpstreamEndpoint, angle?: number): string;
  marker(kind: "junction" | "no_connect", at: UpstreamEndpoint): string;
  hierarchicalLabel(name: string, at: UpstreamEndpoint, angle?: number): string;
  frame(spec: { name: string; description: string; start: UpstreamPoint; end: UpstreamPoint } | { name: string; description: string; autoBounds: true; objectUuids?: string[]; excludeUuids?: string[] }): void;
  planPowerPlacements(spec: { libraryPath: string; nets: Record<string, string>; clearanceMm?: number; maxMoveMm?: number }): { placements: Record<string, { at: UpstreamPoint; via?: UpstreamPoint[]; angle?: 0 | 90 | 180 | 270; valueAt?: UpstreamPoint }> };
  replacePowerLabels(spec: { libraryPath: string; nets: Record<string, string>; placements?: Record<string, { at: UpstreamPoint; via?: UpstreamPoint[]; angle?: 0 | 90 | 180 | 270; valueAt?: UpstreamPoint }> }): unknown[];
  render(): { schematic: string; project: string; resolvedFrames: UpstreamFrame[]; changes: Record<string, number> };
  save(directory: string): { schematicPath: string; projectPath: string; frames: UpstreamFrame[]; layoutWarnings: unknown[] };
}

/** readDesignPlan 的返回值：builder 要求同时给出路径与 sha256，缺一不可。 */
export interface UpstreamDesignPlan {
  path: string;
  sha256: string;
  text: string;
}

export interface UpstreamPinLabelSpec {
  reference: string;
  pins: { pin: string; net: string }[];
  direction: "left" | "right" | "up" | "down";
  length?: number;
  alignAt?: number;
  minPitch?: number;
  textPosition?: "overWire" | "outside";
}

export interface UpstreamPinLabelResult {
  items: { pin: string; net: string; at: UpstreamPoint; end: UpstreamPoint; label: unknown }[];
  warnings: { code: string; pins?: string[]; pitch?: number }[];
}

export interface UpstreamBuilder {
  Schematic: new (options: {
    designPlan?: { path: string; sha256: string };
    projectName: string;
    templateDir: string;
    paper: "A4" | "A3" | "A2" | "A1" | "A0";
    title: string;
    requiredPowerSymbols?: Record<string, string>;
  }) => UpstreamSchematic;
  snapGrid(value: number): number;
  gridPoint(point: readonly number[]): UpstreamPoint;
  SCHEMATIC_GRID_MM: number;
  resolveKiCadPaths(executable?: string, env?: NodeJS.ProcessEnv): { kicadCliPath: string; symbolDir?: string };
  readDesignPlan(path: string): UpstreamDesignPlan;
  attachPinLabels(target: UpstreamRegion, spec: UpstreamPinLabelSpec): UpstreamPinLabelResult;
}

/** 已安装的华秋插件里的同一入口；仅在仓库内副本缺失时作为回退。 */
function installedBuilders(): string[] {
  const root = join(homedir(), ".dsh", "hq", "builtin-plugins");
  if (!existsSync(root)) return [];
  const found: string[] = [];
  for (const version of readdirSync(root)) {
    const entry = join(root, version, "dsh-tool-kicad-schematic-gen", "lib", "builder.js");
    if (existsSync(entry)) found.push(entry);
  }
  return found.reverse();
}

async function importBuilder(): Promise<UpstreamBuilder> {
  // 先用指纹确认仓库内副本没被动过；结果只进 warnings，副本坏了也照用它（见 vendoredWarnings）。
  if (existsSync(VENDORED_BUILDER)) verifyVendored();
  const candidates = [...(existsSync(VENDORED_BUILDER) ? [VENDORED_BUILDER] : []), ...installedBuilders()];
  const failures: string[] = [];
  for (const candidate of candidates) {
    try {
      const loaded = (await import(pathToFileURL(candidate).href)) as unknown as Partial<UpstreamBuilder>;
      if (typeof loaded.Schematic !== "function") {
        failures.push(`${candidate}：未导出 Schematic`);
        continue;
      }
      return loaded as UpstreamBuilder;
    } catch (error) {
      failures.push(`${candidate}：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(`找不到原理图构建器。已尝试 ${candidates.length} 个入口：${failures.join("；") || "（没有候选）"}`);
}

let pending: Promise<UpstreamBuilder> | null = null;

/** 取原理图构建器：先仓库内锁定副本，再回退已安装的华秋插件。结果缓存，失败不缓存。 */
export function loadUpstreamBuilder(): Promise<UpstreamBuilder> {
  if (pending) return pending;
  const attempt = importBuilder();
  pending = attempt;
  attempt.catch(() => {
    pending = null;
  });
  return attempt;
}
