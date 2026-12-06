/**
 * 一键设计（S134）。
 *
 * 电路设计不是「点七个按钮」，而是一条流水线：构建 → 归一化 → 合并焊盘 → 导库 →
 * ERC/DRC → 可制造性与成本 → 制造文件。这里把它们串起来，每一步都留下痕迹，
 * 失败也继续往下走（只读检查与导出不依赖上一步的「全部成功」）。
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { SubprocessService } from "../../types.js";
import { exportFabrication } from "./fabrication.js";
import { exportStep, runDrc, runErc } from "./checks.js";
import { checkDfm, druRulesForLayers, fabRulesForLayers, writeDru } from "./dfm.js";
import { exportEmbeddedLibraries } from "./libs.js";
import { mergeCoincidentPads } from "./padmerge.js";

import { assignNetIds, krtRoot, krtStatus, quoteLayerNames, runKrtAutoroute, runKrtConnectedCheck } from "./pcb/krt.js";
import { readLayout } from "./pcb/layout-check.js";
import { readRouting } from "./pcb/routing.js";
import { readReference } from "./pcb/reference.js";
import { buildBoardFromSchematic } from "./pcb/netlist-board.js";
import { fillZones } from "./pcb/zone-fill.js";

import { copySchematicSet, pickRootSchematic } from "./schematic-set.js";
import { countCopperLayers, druFloorForLayers, ensureDesignRules } from "./pcb/rules.js";
import { findSourceFile, formatDiagnostics } from "../schematic/source.js";
import { runSourcePipeline } from "../schematic/source-pipeline.js";
import type { EcadToolchain } from "./toolchain.js";
import type { EcadWorkspace } from "./workspace.js";
import { sweepIntermediates } from "./workdir.js";

export interface DesignStep {
  readonly step: string;
  readonly ok: boolean;
  readonly detail: string;
  readonly ms: number;
}

export interface DesignResult {
  readonly ok: boolean;
  readonly error: string;
  readonly steps: readonly DesignStep[];
  readonly kicadDir: string;
  readonly pcbFile: string;
  readonly schematicFile: string;
  readonly notes: readonly string[];
}

export interface DesignRequest {
  readonly subprocess: SubprocessService;
  readonly toolchain: EcadToolchain;
  readonly workspace: EcadWorkspace;
  readonly entry?: string;
  /** 默认合并同坐标焊盘（S135）；传 false 可关。 */
  readonly mergePads?: boolean;
  readonly artifacts?: boolean;
  /** 构建前先放元件、构建后布线（S146）：默认关，开了才动板子。 */
  readonly pcb?: boolean;
  /** 网表建板时的原理图；缺省按 hardware/schematic → hardware 根找最新的 .kicad_sch（S255）。 */
  readonly schematicFile?: string;
  /** 收尾时不把中间产物归位到 .work/（S293）；默认归位，并在 kicad 目录写一份成品说明。 */
  readonly keepIntermediates?: boolean;
  readonly signal?: AbortSignal;
}


/**
 * 网表建板的原理图来源（S255）：显式参数 → hardware/schematic → hardware 根 → 上次构建目录。
 * 每个候选目录认「根图」而不是 mtime 最新的一份：分页图的子页 _p1.._pN 也是 *.kicad_sch，
 * 按时间挑会拿子页当入口，KiCad 里就只剩一页（S288）。
 */
function findSourceSchematic(workspace: EcadWorkspace, explicit?: string): string {
  if (explicit !== undefined && explicit !== "" && existsSync(explicit)) return explicit;
  // root 本身就是 hardware/（planEcadWorkspace 的约定），不能再拼一层 hardware，
  // 否则标准布局（项目/hardware/D_NFC.kicad_sch）永远找不到图，auto 会悄悄退回旧路。
  const roots = [join(workspace.root, "schematic"), workspace.root, workspace.kicadDir];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    const found = pickRootSchematic(root);
    if (found !== "") return found;
  }
  return "";
}

/** 旧板兜底来源：hardware 根与上次构建目录里的板子（排除刚生成的这块）。 */
function embeddedCandidates(workspace: EcadWorkspace, keep: string): string[] {
  const found: string[] = [];
  for (const dir of [join(workspace.root, "hardware"), workspace.kicadDir]) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".kicad_pcb")) continue;
      const file = join(dir, name);
      if (file !== keep && !found.includes(file)) found.push(file);
    }
  }
  return found;
}


/**
 * 建板与验收的纯判定（S290）：来源只剩网表，结果只需「采用 / 拒绝」。
 */
/**
 * 网表建板的结果是否采用（S290）。
 *
 * 缺件（找不到封装）或建板失败一律拒绝：没有第二条路可退，交一块缺件的板
 * 比报错更糟——用户看不出少装了哪几件，也查不到该补哪个封装。

 */
export function netlistAcceptance(input: {
  /** 只保留含义，不再参与分支：旧调用方仍会传，取值不影响结论。 */
  readonly explicit?: boolean;
  readonly ok: boolean;
  readonly skipped: number;
  /** 手写模型工程也只有这一条路，留着是为了不改调用方签名（S290）。 */
  readonly handwritten?: boolean;
}): "accept" | "reject" {
  // 缺件与失败一律拒绝（S290）：没有第二条建板路可退，交一块缺件的板比报错更糟。
  if (!input.ok) return "reject";
  // 手写模型建出的板缺件时同样只能拒绝：补封装后重跑，没有别的路可换。
  // 列出缺哪几件，用户才知道该补哪个封装（S285 / S290）。
  if (input.skipped > 0) return "reject";

  return "accept";
}

/**
 * 建板来源只剩网表一条路（S290）。
 *
 * `DSH_ECAD_PCB_SOURCE` 仍认 netlist / auto / 空值；写成 tscircuit 是旧配置，
 * 这里明确报错而不是静默换路——否则用户会以为自己还在用旧后端建板。
 */

export function choosePcbSource(envValue: string | undefined): { ok: true } | { ok: false; error: string } {





  const mode = (envValue ?? "").trim().toLowerCase();
  if (mode === "tscircuit") {
    return {
      ok: false,
      error: "tscircuit 构建已移除（S290）：删掉 DSH_ECAD_PCB_SOURCE=tscircuit；"
        + "建板改走原理图导网表（.kicad_sch 或 hardware/schematic 下的手写模型）。",
    };
  }
  return { ok: true };
}
export async function runEcadDesign(request: DesignRequest): Promise<DesignResult> {
  const { subprocess, toolchain, workspace } = request;
  const steps: DesignStep[] = [];
  const notes: string[] = [];
  const record = (step: string, ok: boolean, detail: string, startedAt: number): void => {
    steps.push({ step, ok, detail, ms: Date.now() - startedAt });
  };

  // 1. 预检（S290）：没有 .circuit.tsx 可预检了——建板从原理图网表出发，
  // 同坐标焊盘与缺件由网表建板自己报（缺件直接拒绝，见 netlistAcceptance）。
  let started = Date.now();

  // 2. 构建：从原理图导网表建板（S261）。S290 起这是唯一来源——旧的 tscircuit 回退已删除，
  // 环境变量写成 tscircuit 时直接报错，而不是静默换一条已经不存在的基础设施。
  // 产物统一是「kicadDir 里同时有 .kicad_sch 与 .kicad_pcb」，后面几步只认这两个文件。
  started = Date.now();
  const sourceDecision = choosePcbSource(process.env["DSH_ECAD_PCB_SOURCE"]);
  if (!sourceDecision.ok) {
    record("构建", false, sourceDecision.error, started);
    return { ok: false, error: sourceDecision.error, steps, kicadDir: "", pcbFile: "", schematicFile: "", notes };
  }
  let kicadDir = "";
  let pcbFile = "";
  let schematicFile = "";
  // 只有一个来源，块只是为了把建板变量限定在一处。
  {
    let source = findSourceSchematic(workspace, request.schematicFile);
    if (source === "") {
      // 没有 .kicad_sch 但有手写模型（source.project.json）时先出图（S280）：
      // 出图、闸门、端点对账都在流水线里做完，这里只把产物交给同一条网表建板路，
      // 后面几步因此不用区分「图是手画的还是刚生成的」。
      if (findSourceFile(workspace.projectDir) !== null) {
        const emitStep = Date.now();
        const emitted = await runSourcePipeline({ projectDir: workspace.projectDir, outDir: workspace.kicadDir });
        notes.push(...emitted.warnings);
        record(
          "构建",
          emitted.ok,
          emitted.ok
            ? "手写模型出图（" + String(emitted.stats?.parts ?? 0) + " 件 / " + String(emitted.stats?.nets ?? 0) + " 网 / "
              + String(emitted.stats?.blocks ?? 0) + " 块；" + (emitted.parity?.summary ?? "未对账") + "）"
            : formatDiagnostics(emitted.diagnostics),
          emitStep,
        );
        if (!emitted.ok || emitted.schematicPath === undefined) {
          return {
            ok: false,
            error: "手写模型出图失败：" + formatDiagnostics(emitted.diagnostics),
            steps, kicadDir: "", pcbFile: "", schematicFile: "", notes,
          };
        }
        source = emitted.schematicPath;
      }
    }
    if (source === "") {
      record("构建", false, "找不到原理图：先用 ecad_sch_redraw 生成，或把 .kicad_sch 放进 hardware/", started);
      return { ok: false, error: "找不到原理图", steps, kicadDir: "", pcbFile: "", schematicFile: "", notes };
    }
    kicadDir = workspace.kicadDir;
    mkdirSync(kicadDir, { recursive: true });
    // 分页图要整套搬：根图里的 (sheet ... (property "Sheetfile" "xxx_p1.kicad_sch")) 记住的是
    // 相对文件名，只搬根图会让子页断链，KiCad 打开就只剩一页（S288）。
    const schematicSet = copySchematicSet(dirname(source), kicadDir, basename(source));
    if (schematicSet.removed.length > 0) {
      notes.push(
        "分页原理图：整套 " + String(schematicSet.copied.length) + " 个文件已搬进 kicad，清掉上一版遗留子页 " + schematicSet.removed.join("、"),
      );
    }
    schematicFile = join(kicadDir, basename(source));
    pcbFile = schematicFile.replace(/\.kicad_sch$/u, ".kicad_pcb");
    const existingBoards = embeddedCandidates(workspace, pcbFile);
    const made = await buildBoardFromSchematic({
      subprocess,
      toolchain,
      schematicFile,
      outPcb: pcbFile,
      embeddedBoards: existingBoards,
      // 有旧板就沿用它的摆放：切来源只换建板方式，不该连布局一起换（S260）。
      ...(existingBoards[0] === undefined ? {} : { placementFrom: existingBoards[0] }),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    });
    notes.push(...made.notes);
    record(
      "构建",
      made.ok,
      made.ok
        ? "网表建板（" + String(made.placed) + " 件 / " + String(made.nets) + " 网 / " + String(made.seconds) + " s"
          + (made.skipped.length === 0 ? "）" : "，跳过 " + String(made.skipped.length) + "）")
        : made.error,
      started,
    );
    const handwritten = findSourceFile(workspace.projectDir) !== null;
    const verdict = netlistAcceptance({ ok: made.ok, skipped: made.skipped.length, handwritten });
    if (verdict === "reject") {
      const missing = made.skipped.slice(0, 8).join("、") + (made.skipped.length > 8 ? " 等" : "");
      return {
        ok: false,
        error: made.ok
          ? "网表建板缺 " + String(made.skipped.length) + " 件封装：" + missing
            + "。补齐 footprint（或在封装库里加上这几个）后重试。"
          : made.error,
        steps, kicadDir: "", pcbFile: "", schematicFile: "", notes,
      };
    }

  }

  // 工艺档按铜层数取（S149）：布线器、DRC 规则、可制造性判据共用同一档，
  // 否则线按 0.1 布、规则按 0.2 判，整板都会报间距不足。
  const copperLayers = countCopperLayers(kicadDir);
  const dfmRules = fabRulesForLayers(copperLayers);
  const druRules = druRulesForLayers(copperLayers);
  const rulesFloor = druFloorForLayers(copperLayers);
  // 可制造性规则要在布线与 DRC 之前写好：DRC 读的就是这份 .kicad_dru，
  // 规则留在 0.2 mm 而线按 0.09 mm 布，整板都会被判间距不足（S149）。
  const dru = writeDru(kicadDir, druRules);
  if (dru.ok) notes.push("可制造性规则：" + dru.file + "（间距 " + String(dfmRules.minClearanceMm) + " mm、线宽 " + String(dfmRules.minTrackMm) + " mm）");
  else notes.push("可制造性规则未写入：" + dru.error);

  // 3. 合并焊盘（可选）：同坐标、同网络的焊盘并成一个多编号焊盘。
  if (request.mergePads !== false && pcbFile !== "") {
    started = Date.now();
    const merged = mergeCoincidentPads(readFileSync(pcbFile, "utf8"));
    if (merged.merged.length > 0) writeFileSync(pcbFile, merged.text, "utf8");
    const detail = merged.merged.length === 0
      ? "没有需要合并的焊盘"
      : "合并 " + String(merged.merged.length) + " 组（" + merged.merged.map((group) => group.names.join("/")).join("、") + "）";
    notes.push(...merged.skipped.map((skip) => "未合并：" + skip.names.join("/") + "——" + skip.reason));
    record("合并焊盘", true, detail, started);
  }

  // 4. 导库：把内嵌封装与符号抽成工程自带库，KiCad 打开时不必再配库路径。
  started = Date.now();
  const libs = exportEmbeddedLibraries(workspace, pcbFile, schematicFile);
  record(
    "导库",
    libs.ok,
    libs.ok
      ? "封装库 " + String(libs.footprintLibs.length) + " 个、符号库 " + String(libs.symbolLibs.length) + " 个"
      : libs.error,
    started,
  );

  // 4.4 布局体检（S203）：布线之前先把「摆错了」的器件指出来。
  // 去耦电容离电源脚太远、晶振离主控太远这类问题，布线器不会修，只会绕着它们布线。
  if (request.pcb === true && pcbFile !== "") {
    started = Date.now();
    const layout = readLayout(pcbFile);
    const errors = layout.findings.filter((finding) => finding.severity === "error").length;
    const warnings = layout.findings.filter((finding) => finding.severity === "warning").length;
    record(
      "布局体检",
      layout.ok && errors === 0,
      layout.ok
        ? (errors === 0 ? "" : String(errors) + " 处错误 / ") + String(warnings) + " 处告警 / " + String(layout.findings.length) + " 条"
        : layout.error,
      started,
    );
    for (const finding of layout.findings.filter((item) => item.severity !== "info").slice(0, 3)) {
      notes.push("布局：" + finding.message + " —— " + finding.fix);
    }
    if (layout.findings.length > 3) notes.push("布局体检共 " + String(layout.findings.length) + " 条，完整清单用 ecad_pcb_layout 看。");
  }

  // 4.5 布线（S146）：外部引擎自带的平面/扇出/去耦/布线四步，缺引擎就跳过而不是失败。
  if (request.pcb === true && pcbFile !== "") {
    started = Date.now();
    // 布线器从 DSN 读间距与线宽，而 DSN 取自网络类；先把网络类抬到工艺下限（S149）。
    // 档位按铜层数取嘉立创常规档，与布线器 fab_tiers 同表——否则线按 0.1 布、规则按 0.2 判。
    const rules = ensureDesignRules(kicadDir, rulesFloor);
    notes.push(
      "设计规则按 " + String(copperLayers) + " 层嘉立创常规档：间距 " + String(dfmRules.minClearanceMm)
        + " mm、线宽 " + String(rules.floor.trackWidthMm) + " mm"
        + (rules.changed.length === 0 ? "（已是该档，无需改动）" : "（抬升：" + rules.changed.join("、") + "）"),
    );
    const root = krtRoot();
    const status = krtStatus(root);
    if (!status.ok) {
      record("布线", true, "跳过：KiCadRoutingTools 未安装（" + status.error + "）", started);
      notes.push("没有布线器：板子保持未布线状态，可在 KiCad 里手工布线或按 README 装 KiCadRoutingTools");
    } else {
      const quoted = quoteLayerNames(readFileSync(pcbFile, "utf8"));
      const nets = assignNetIds(quoted.text);
      if (quoted.quoted > 0 || nets.text !== quoted.text) writeFileSync(pcbFile, nets.text, "utf8");
      if (nets.nets > 0 && nets.text !== quoted.text) notes.push("补网络表：" + String(nets.nets) + " 个网络，否则布线器读不到网络");
      const routed = await runKrtAutoroute({
        subprocess,
        runtime: { root, python: toolchain.python },
        inputPcb: pcbFile,
        outputPcb: pcbFile,
        dryRun: false,
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      });
      // 优先用布线器自己报的未连接数（与它内部判据一致）；没有再看独立检查。
      const check = routed.ok && routed.openNets === null
        ? await runKrtConnectedCheck({ subprocess: subprocess, runtime: { root, python: toolchain.python }, pcbFile: pcbFile })
        : { unconnected: null };
      const openCount = routed.openNets === null ? check.unconnected : routed.openNets;
      record(
        "布线",
        routed.ok,
        routed.ok
          ? String(routed.seconds) + " s、" + String(routed.steps.length) + " 步、未连接 " + (openCount === null ? "未知" : String(openCount))
          : routed.error,
        started,
      );
      notes.push(...routed.warnings);
      // 布线器会把自己的设置写回 .kicad_pro，连带把我们抬上去的网络类覆盖回 0.09；
      // 再抬一次，DRC 才是按工艺下限判的（S149）。
      const again = ensureDesignRules(kicadDir, rules.floor);
      if (again.changed.length > 0) notes.push("布线器重写了网络类，已按同一档再次对齐：" + again.changed.join("、"));
      // 布线器的平面步骤只画 zone 边界、不填铜；不补这一步，kicad-cli 会把 GND 焊盘判成未连接（S254）。
      const filled = await fillZones(subprocess, toolchain, pcbFile, request.signal);
      if (filled.ok) notes.push("已重铺铜：" + pcbFile);
      else notes.push("重铺铜失败：" + filled.error);
    }
  }

  // 4.6 布线工整度（S227）：DRC 只判间距与连通，判不出「直角回头、连续短折、焊盘斜拉」。
  // 放在布线之后、DRC 之前：先让人看到线画得整不整，再看电气规则。
  if (request.pcb === true && pcbFile !== "") {
    started = Date.now();
    const routing = readRouting(pcbFile);
    const stats = routing.stats;
    record(
      "布线工整度",
      routing.ok,
      routing.ok
        ? "直角 " + String(stats.rightAngles) + " / 锐角 " + String(stats.acuteAngles) + " / 阶梯 " + String(stats.stairRuns)
          + " / 斜拉 " + String(stats.badExits)
        : routing.error,
      started,
    );
    if (routing.ok) {
      const worst = routing.findings.filter((finding) => finding.severity !== "info").slice(0, 2);
      for (const finding of worst) notes.push("布线：" + finding.message + " —— " + finding.fix);
      if (stats.rightAngles + stats.acuteAngles + stats.stairRuns > 0) {
        notes.push("布线工整度共 " + String(routing.findings.length) + " 条，完整清单用 ecad_pcb_routing 看。");
      }
    }
  }

  // 4.7 参考面复核（S231）：线画得整齐是一回事，回流路径有没有被铺铜缺口切断是另一回事。
  if (request.pcb === true && pcbFile !== "") {
    started = Date.now();
    const reference = readReference(pcbFile);
    const referenceStats = reference.stats;
    record(
      "参考面复核",
      reference.ok,
      reference.ok
        ? "跨出参考面 " + String(referenceStats.gaps) + " / 走线贴边 " + String(referenceStats.trackNearEdges)
          + " / 过孔贴边 " + String(referenceStats.viaNearEdges)
        : reference.error,
      started,
    );
    if (reference.ok) {
      const gaps = reference.findings.filter((finding) => finding.id === "reference.gap").slice(0, 2);
      for (const finding of gaps) notes.push("参考面：" + finding.message + " —— " + finding.fix);
      if (referenceStats.gaps > 0) {
        notes.push("参考面缺口共 " + String(referenceStats.gaps) + " 条，完整清单用 ecad_pcb_reference 看。");
      }
    }
  }

  // 5. ERC / DRC：只读检查，失败也继续（结果本身就是产物）。
  started = Date.now();
  const erc = await runErc(subprocess, toolchain, schematicFile, request.signal);
  notes.push(...erc.notes);
  record("ERC", erc.ok, erc.ok ? String(erc.summary.errors) + " 错误 / " + String(erc.summary.warnings) + " 警告" : erc.error, started);
  started = Date.now();
  const drc = await runDrc(subprocess, toolchain, pcbFile, request.signal);
  notes.push(...drc.notes);
  const missing = drc.summary.unconnected ?? [];
  record(
    "DRC",
    drc.ok,
    (drc.ok ? String(drc.summary.errors) + " 错误 / " + String(drc.summary.warnings) + " 警告" : drc.error) +
      (missing.length === 0 ? "" : "（未连接 " + String(missing.length) + " 条：" + missing.slice(0, 3).map((item) => (item.net === "" ? "?" : item.net) + " " + (item.from.ref !== "" ? item.from.ref : item.from.text) + "→" + (item.to.ref !== "" ? item.to.ref : item.to.text)).join("、") + (missing.length > 3 ? " 等" : "") + "）"),
    started,
  );

  // 6. 可制造性与成本：判据是嘉立创常规工艺，只有提示，不阻断。
  started = Date.now();
  const dfm = checkDfm(readFileSync(pcbFile, "utf8"), dfmRules);
  record(
    "可制造性",
    true,
    String(dfm.facts.widthMm.toFixed(1)) + "×" + String(dfm.facts.heightMm.toFixed(1)) + " mm、" +
      String(dfm.facts.layers) + " 层、最细走线 " + String(dfm.facts.minTrackMm) + " mm、打样约 " + String(dfm.cost.approxCny) + " 元",
    started,
  );

  // 7. 制造文件：STEP 与 Gerber/钻孔/坐标。
  if (request.artifacts !== false) {
    started = Date.now();
    const step = await exportStep(subprocess, toolchain, pcbFile, join(workspace.outDir, "board.step"), request.signal, { libsDir: workspace.libsDir });
    record("STEP", step.ok, step.ok ? String(Math.round(step.bytes / 1024)) + " KB（模型缺 " + String(step.missingModels.length) + " 个）" : step.error, started);
    started = Date.now();
    const fab = await exportFabrication(subprocess, toolchain, pcbFile, workspace.outDir, request.signal);
    record(
      "制造文件",
      fab.ok,
      fab.ok
        ? "Gerber " + String(fab.gerbers.length) + " 个、钻孔 " + String(fab.drillFiles.length) + " 个、坐标 " + (fab.posFile === "" ? "无" : "有")
        : fab.error,
      started,
    );
  }

  // 8. 收尾：中间产物归位（S293）。工具侧 S290 起就只认成品，但目录里堆着 .norm/.auto/.own
  // 候选板与 .autoroute/ 每一步的中间板时，人打开工程还是不知道该打开哪一个；
  // 顺手写一份「成品就是这几个文件」的说明，README 已有手写版就不覆盖。
  if (request.keepIntermediates !== true && kicadDir !== "") {
    started = Date.now();
    const sweep = sweepIntermediates(kicadDir, { apply: true });
    const headline = sweep.moved.length === 0
      ? "没有需要归位的中间产物"
      : "归位 " + String(sweep.moved.length) + " 项到 .work/（" +
        sweep.moved.slice(0, 4).join("、") + (sweep.moved.length > 4 ? " 等" : "") + "）";
    record("收尾", sweep.ok, sweep.readme === "" ? headline : headline + "，并写了 README.md", started);
    if (sweep.error !== "") notes.push("收尾：" + sweep.error);
    if (sweep.readmeSkipped !== "") notes.push("收尾：" + sweep.readmeSkipped);
  }

  const failed = steps.filter((step) => !step.ok);
  const checkErrors = (erc.ok ? erc.summary.errors : 0) + (drc.ok ? drc.summary.errors : 0);
  const problems = [
    ...failed.map((step) => step.step + "：" + step.detail),
    ...(checkErrors > 0 ? ["ERC/DRC 共 " + String(checkErrors) + " 条错误"] : []),
  ];
  return {
    ok: failed.length === 0 && checkErrors === 0,
    error: problems.join("；"),
    steps,
    kicadDir,
    pcbFile,
    schematicFile,
    notes,
  };
}
