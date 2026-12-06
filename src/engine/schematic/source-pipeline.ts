/**
 * source 写出流水线：一份手写 source → 可验收的 KiCad 原理图。
 *
 * 为什么单独成层而不是塞进工具或 CLI：两边都要走同一条路径，而这条路径的验收判据
 * （验收 8 条 + 端点对账）一旦复制两份就会各自漂移；这里只做纯函数式编排，
 * 不打印、不读 argv、不决定目录，调用方负责把结论讲给人听。
 */

import { join } from "node:path";

import { emitSchematic, type EmitModel, type EmitResult, type EmitSkip, type EmitStats } from "./emit.js";
import { checkSchematicFile, type GateReport } from "./gate.js";
import { readSchematic } from "./model.js";
import { compareEndpoint, snapshotOf, type SchematicSnapshot } from "./netlist.js";
import {
  hasErrors,
  readSourceProject,
  SOURCE_FILE_CANDIDATES,
  sourceToEmitModel,
  type SourceDiagnostic,
} from "./source.js";

export interface SourcePipelineOptions {
  readonly projectDir: string;
  readonly outDir: string;
  /** 符号库优先用本工程校对过的参考子集；缺省 true（与重画入口一致）。 */
  readonly preferSubset?: boolean;
  /** 是否写 .kicad_pro；缺省交给写出器（true）。 */
  readonly writeProject?: boolean;
  /** uuid 稳定化种子；同一份 source 重复写出要靠它拿到逐字节一致的产物。 */
  readonly uuidSeed?: string;
  /** 设计计划想落到别处时透传；缺省 <outDir>/design-plan.md。 */
  readonly designPlanPath?: string;
}

/** 源端点 ↔ 网表端点的一致性；missing/extra 都为空才算对上。 */
export interface SourceParity {
  readonly ok: boolean;
  readonly summary: string;
  /** 源里声明了、图上却没有的端点。 */
  readonly missing: readonly string[];
  /** 图上接了、源里没声明的端点。 */
  readonly extra: readonly string[];
}

export interface SourcePipelineResult {
  readonly ok: boolean;
  /** 实际用到的 source 文件；工程里没有 source 时为空。 */
  readonly file?: string;
  readonly diagnostics: readonly SourceDiagnostic[];
  readonly schematicPath?: string;
  readonly projectPath?: string;
  readonly designPlanPath?: string;
  readonly stats?: EmitStats;
  readonly skips?: readonly EmitSkip[];
  readonly warnings: readonly string[];
  readonly gate?: GateReport;
  readonly parity?: SourceParity;
}

/** 报错里只点前几个端点：整份清单会刷屏，调用方要看全量就去读 missing/extra。 */
const SAMPLE_LIMIT = 6;

function sampleOf(endpoints: readonly string[]): string {
  const head = endpoints.slice(0, SAMPLE_LIMIT).join("、");
  return endpoints.length > SAMPLE_LIMIT ? head + " 等 " + String(endpoints.length) + " 个" : head;
}

/**
 * 源声明的端点集合取自写图模型而不是原始 nets。
 * 单端点网络不算连接：noConnect 的脚本来就没打算接，算进「声明」会让它永远显示成「缺失」。
 * 以 # 开头的虚拟器件（电源符号）两边编号不稳定，与 netlist 的分区对账口径保持一致，不参与比对。
 */
function declaredEndpoints(model: EmitModel): Set<string> {
  const declared = new Set<string>();
  for (const net of model.nets) {
    if (net.pins.length < 2) continue;
    for (const endpoint of net.pins) {
      if (endpoint.startsWith("#")) continue;
      declared.add(endpoint);
    }
  }
  return declared;
}

/**
 * 图上端点只取「真正连起来的」网络：回读把每个没接线的脚也报成一条单脚网络，
 * 那是 KiCad 的「这段没连」记账，不是连接。算进来会让每个未用脚都变成「多出的端点」，
 * 真实问题（声明了却没接上）反而被这堆噪声埋掉。
 */
function writtenEndpoints(snapshot: SchematicSnapshot): Set<string> {
  const written = new Set<string>();
  for (const net of snapshot.nets) {
    if (net.pins.length < 2) continue;
    for (const endpoint of net.pins) {
      if (endpoint.startsWith("#")) continue;
      written.add(endpoint);
    }
  }
  return written;
}

function paritySummary(declared: number, written: number, missing: readonly string[], extra: readonly string[]): string {
  if (missing.length === 0 && extra.length === 0) {
    return "端点对账通过：源声明 " + String(declared) + " 个端点，图上 " + String(written) + " 个，全部一致";
  }
  const parts: string[] = [];
  if (missing.length > 0) parts.push("缺 " + String(missing.length) + " 个端点（" + sampleOf(missing) + "）");
  if (extra.length > 0) parts.push("多 " + String(extra.length) + " 个端点（" + sampleOf(extra) + "）");
  return "端点对账未通过：" + parts.join("；");
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 走完整条流水线。
 *
 * 顺序是硬性的：source 自检有错就一个字节都不写——半张图比没有图更难收拾，
 * 后面所有步骤（验收、对账）也都以「图已经落在磁盘上」为前提。
 */
export async function runSourcePipeline(options: SourcePipelineOptions): Promise<SourcePipelineResult> {
  const read = readSourceProject(options.projectDir);
  if (read === null) {
    return {
      ok: false,
      diagnostics: [
        {
          severity: "error",
          code: "source.missing",
          message:
            options.projectDir + " 里没有 source 文件（" + SOURCE_FILE_CANDIDATES.join(" / ") + "）",
        },
      ],
      warnings: [],
    };
  }

  const diagnostics: SourceDiagnostic[] = [...read.diagnostics];
  const project = read.project;
  if (project === null || hasErrors(diagnostics)) {
    return { ok: false, file: read.file, diagnostics, warnings: [] };
  }

  const warnings: string[] = [];
  const model = sourceToEmitModel(project);

  let emitted: EmitResult;
  try {
    emitted = await emitSchematic(model, {
      outDir: options.outDir,
      symbolCacheDir: join(options.outDir, "symbols"),
      preferSubset: options.preferSubset !== false,
      ...(options.writeProject === undefined ? {} : { writeProject: options.writeProject }),
      ...(options.uuidSeed === undefined ? {} : { uuidSeed: options.uuidSeed }),
      ...(options.designPlanPath === undefined ? {} : { designPlanPath: options.designPlanPath }),
    });
  } catch (error) {
    // 写出器是「要么整张图、要么不做」的，抛错时磁盘上不会有可用产物；
    // 这里不吞错，也不假装写出成功，让调用方按 ok:false + 机器码决定怎么提示。
    return {
      ok: false,
      file: read.file,
      diagnostics: [
        ...diagnostics,
        { severity: "error", code: "source.emit_failed", message: "写出原理图失败：" + messageOf(error) },
      ],
      warnings,
    };
  }
  warnings.push(...emitted.warnings);

  const gate = checkSchematicFile(emitted.schematicPath, { blockCount: emitted.stats.blocks });

  let parity: SourceParity;
  try {
    const snapshot = snapshotOf(readSchematic(emitted.schematicPath).report);
    const declared = declaredEndpoints(model);
    const written = writtenEndpoints(snapshot);
    const missing = [...declared].filter((endpoint) => !written.has(endpoint)).sort(compareEndpoint);
    const extra = [...written].filter((endpoint) => !declared.has(endpoint)).sort(compareEndpoint);
    parity = {
      ok: missing.length === 0 && extra.length === 0,
      summary: paritySummary(declared.size, written.size, missing, extra),
      missing,
      extra,
    };
  } catch (error) {
    // 图写出来了却读不回来，说明产物本身有问题；给出一条前置错误而非空对账，免得被当「通过」。
    diagnostics.push({
      severity: "error",
      code: "source.readback_failed",
      message: "写出后回读原理图失败：" + messageOf(error),
    });
    return {
      ok: false,
      file: read.file,
      diagnostics,
      schematicPath: emitted.schematicPath,
      projectPath: emitted.projectPath,
      designPlanPath: emitted.designPlanPath,
      stats: emitted.stats,
      skips: emitted.skips,
      warnings,
      gate,
    };
  }

  if (!gate.ok) {
    diagnostics.push({
      severity: "error",
      code: "source.gate_failed",
      message: "验收判据未通过：" + gate.checks.filter((check) => !check.passed).map((check) => check.id).join("、"),
    });
  }
  if (!parity.ok) {
    diagnostics.push({ severity: "error", code: "source.parity", message: parity.summary });
  }

  return {
    ok: gate.ok && parity.ok,
    file: read.file,
    diagnostics,
    schematicPath: emitted.schematicPath,
    projectPath: emitted.projectPath,
    designPlanPath: emitted.designPlanPath,
    stats: emitted.stats,
    skips: emitted.skips,
    warnings,
    gate,
    parity,
  };
}
