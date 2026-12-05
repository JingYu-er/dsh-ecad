import { existsSync, readdirSync } from "node:fs";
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
  "grid-check-BgWU7a8j.js": "01b733f37f936b58fce285d508ecfaad80977c522209b2c2323672e12ca6f108",
};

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
