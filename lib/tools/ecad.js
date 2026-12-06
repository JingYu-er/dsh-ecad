/**
 * L3：电路设计工具（S97）——原理图导网表建板，用 kicad-cli 验收，导出 STEP。
 *
 * 本层工具的分工：
 *   ecad_init  一次性的工作区初始化（schematic/、kicad/、libs/、out/）
 *   ecad_design 一次跑完：出图或读 .kicad_sch → 导网表建板 → 检查 → 导出
 *   ecad_check 跑 kicad-cli ERC/DRC：把违规项收敛成结构化清单
 *   ecad_step  从 KiCad 板导出 STEP，并报告缺失的 3D 模型
 *   ecad_clean 把中间产物归位到 <kicad>/.work/（默认只算不搬），并写成品说明
 *
 * 写者只有一个：`.kicad_sch` / `.kicad_pcb` 由设计流水线生成，本层不直接改它们。
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { exportStep, findUnnamedNets, runDrc, runErc } from "../engine/ecad/checks.js";
import { checkDfm, druRulesForLayers, fabRulesForLayers, writeDru } from "../engine/ecad/dfm.js";
import { countCopperLayers } from "../engine/ecad/pcb/rules.js";
import { exportEmbeddedLibraries } from "../engine/ecad/libs.js";
import { runEcadDesign } from "../engine/ecad/design.js";
import { findLatestKicadBuild } from "../engine/ecad/workspace.js";
import { findSourceFile } from "../engine/schematic/source.js";
import { exportFabrication } from "../engine/ecad/fabrication.js";
import { locateEcadToolchain } from "../engine/ecad/toolchain.js";
import { initEcadWorkspace, planEcadWorkspace } from "../engine/ecad/workspace.js";
import { resolveProjectDir } from "./project-dir.js";
import { resolveProjectLayout } from "../engine/project-layout.js";
export const ECAD_INIT_TOOL = "ecad_init";
export const ECAD_DESIGN_TOOL = "ecad_design";
export const ECAD_CHECK_TOOL = "ecad_check";
export const ECAD_STEP_TOOL = "ecad_step";
export const ECAD_LIBS_TOOL = "ecad_libs";
export const ECAD_EXPORT_TOOL = "ecad_export";
/** 交付包身份复核：逐成员哈希、路径、清单一致性。 */
export const ECAD_VERIFY_TOOL = "ecad_verify";
export const ECAD_PACKAGE_TOOL = "ecad_package";
/** 中间产物归位：把候选板、布线中间步、备份收进 .work/，并写一份「成品是哪些文件」的说明。 */
export const ECAD_CLEAN_TOOL = "ecad_clean";
const fileSizeSchema = {
    type: "object",
    additionalProperties: false,
    properties: {
        name: { type: "string" },
        bytes: { type: "number" },
    },
    required: ["name", "bytes"],
};
const findingSchema = {
    type: "object",
    additionalProperties: false,
    properties: {
        rule: { type: "string" },
        severity: { type: "string" },
        message: { type: "string" },
        items: { type: "array", items: { type: "string" } },
        // 落点（S278）：每条违规带坐标/位号/网络，能在板图上定位。
        points: { type: "array", items: { type: "object", additionalProperties: true } },
    },
    required: ["rule", "severity", "message", "items"],
};
const checkSummarySchema = {
    type: "object",
    additionalProperties: false,
    properties: {
        errors: { type: "number" },
        warnings: { type: "number" },
        findings: { type: "array", items: findingSchema },
        // 未连接明细（S278）：只有 DRC 有。
        unconnected: { type: "array", items: { type: "object", additionalProperties: true } },
    },
    required: ["errors", "warnings", "findings"],
};
/** 工程根与 ECAD 工作区（`hardware/`），找不到硬件目录时按约定落到 `<工程>/hardware`。 */
function workspaceOf(projectDir) {
    const layout = resolveProjectLayout(projectDir);
    // 空串交给 planEcadWorkspace 处理：它会落到 <工程>/hardware，而不是把工程根当硬件目录。
    return planEcadWorkspace(projectDir, layout.hardwareDir);
}
async function projectDirOf(ctx, raw, exec) {
    const resolved = await resolveProjectDir(ctx, typeof raw === "string" ? raw : "", exec);
    if (resolved.projectDir === "") {
        return {
            ok: false,
            dir: "",
            error: "projectDir 不能为空：从工具栏「工程」下拉里选一个，或先打开调试会话",
        };
    }
    return { ok: true, dir: resolved.projectDir, error: "" };
}
function formatReport(name, report) {
    const lines = [name + "：" + String(report.summary.errors) + " error / " + String(report.summary.warnings) + " warning"];
    for (const finding of report.summary.findings.slice(0, 12)) {
        const items = finding.items.length > 0 ? "（" + finding.items.join("；") + "）" : "";
        lines.push("  [" + finding.severity + "] " + finding.rule + " " + finding.message + items);
    }
    if (report.summary.findings.length > 12)
        lines.push("  …还有 " + String(report.summary.findings.length - 12) + " 条");
    // 未连接单独列：网络 + 两端位号与坐标，照着补就行（S210）。
    const missing = report.summary.unconnected ?? [];
    for (const item of missing.slice(0, 8)) {
        const describe = (point) => {
            const where = point.ref !== "" ? point.ref : point.text;
            return point.x === null || point.y === null ? where : where + " @(" + point.x.toFixed(2) + ", " + point.y.toFixed(2) + ")";
        };
        lines.push("  未连接 [" + (item.net === "" ? "?" : item.net) + "] " + describe(item.from) + " → " + describe(item.to));
    }
    if (missing.length > 8)
        lines.push("  …还有 " + String(missing.length - 8) + " 条未连接");
    if (report.reportPath !== "")
        lines.push("  报告：" + report.reportPath);
    if (!report.ok && report.error !== "")
        lines.push("  命令输出：" + report.error.split(/\r?\n/u)[0]);
    return lines;
}
export function registerEcadTools(ctx) {
    ctx.tools.register({
        name: ECAD_INIT_TOOL,
        description: "初始化硬件工作区：只建 hardware/ 下的 schematic/、kicad/、libs/、out/ 四个目录。S290 起不再写 circuit/package.json、也不再有任何 node_modules 依赖。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                projectDir: { type: "string", description: "工程根目录；缺省为会话工作目录。" },
            },
            required: [],
        },
        output: {
            schema: {
                type: "object",
                additionalProperties: false,
                properties: {
                    ok: { type: "boolean" },
                    error: { type: "string" },
                    root: { type: "string" },
                    created: { type: "array", items: { type: "string" } },
                    notes: { type: "array", items: { type: "string" } },
                },
                required: ["ok", "error", "root", "created", "notes"],
            },
            render: (_args, value) => {
                const result = value;
                if (!result.ok)
                    return [{ type: "text", text: "初始化失败：" + result.error }];
                const lines = ["工作区：" + result.root];
                lines.push("依赖：不需要（S290 起建板只用 KiCad，不再有 node_modules）");
                if (result.created.length > 0)
                    lines.push("新建：" + result.created.join("、"));
                lines.push("目录：schematic/（图）· kicad/（板）· libs/ · out/");
                for (const note of result.notes)
                    lines.push("- " + note);
                return [{ type: "text", text: lines.join("\n") }];
            },
        },
        timeoutMs: 60_000,
        isConcurrencySafe: () => false,
        execute: async (args, exec) => {
            const project = await projectDirOf(ctx, args.projectDir, exec);
            if (!project.ok) {
                return {
                    ok: false,
                    error: project.error,
                    root: "",
                    created: [],
                    notes: [],
                };
            }
            const toolchain = locateEcadToolchain();
            const workspace = workspaceOf(project.dir);
            const source = findSourceFile(project.dir);
            const init = initEcadWorkspace(workspace);
            // S290：只建目录，不再检查/联接 node_modules。
            const notes = [...toolchain.toolchain?.notes ?? []];
            if (toolchain.toolchain === null)
                notes.push(toolchain.error);
            if (source !== null)
                notes.push("找到手写模型：" + source + "：出图与建板都走它");
            return {
                ok: init.ok,
                error: init.error,
                root: workspace.root,
                created: [...init.created],
                notes,
            };
        },
    });
    ctx.tools.register({
        name: ECAD_CHECK_TOOL,
        description: "检查电路：对生成的 KiCad 工程跑 kicad-cli ERC 与 DRC（含未连接项与原理图/PCB 一致性），把违规项收敛成清单。只读。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                projectDir: { type: "string", description: "工程根目录；缺省为会话工作目录。" },
                severity: {
                    type: "string",
                    enum: ["all", "warning", "error"],
                    description: "只返回不低于该级别的发现；默认 all。",
                },
            },
            required: [],
        },
        output: {
            schema: {
                type: "object",
                additionalProperties: false,
                properties: {
                    ok: { type: "boolean" },
                    error: { type: "string" },
                    kicadDir: { type: "string" },
                    schematicFile: { type: "string" },
                    pcbFile: { type: "string" },
                    erc: checkSummarySchema,
                    drc: checkSummarySchema,
                    libsFootprints: { type: "number" },
                    libsSymbols: { type: "number" },
                    unnamedNets: { type: "array", items: { type: "string" } },
                    dfm: {
                        type: "object",
                        additionalProperties: false,
                        properties: {
                            ok: { type: "boolean" },
                            widthMm: { type: "number" },
                            heightMm: { type: "number" },
                            layers: { type: "number" },
                            minTrackMm: { type: "number" },
                            minDrillMm: { type: "number" },
                            approxCny: { type: "number" },
                            basis: { type: "array", items: { type: "string" } },
                            surcharges: { type: "array", items: { type: "string" } },
                            druFile: { type: "string" },
                            findings: {
                                type: "array",
                                items: {
                                    type: "object",
                                    additionalProperties: false,
                                    properties: {
                                        rule: { type: "string" },
                                        severity: { type: "string", enum: ["error", "warning", "info"] },
                                        message: { type: "string" },
                                        fix: { type: "string" },
                                    },
                                    required: ["rule", "severity", "message", "fix"],
                                },
                            },
                        },
                        required: ["ok", "widthMm", "heightMm", "layers", "minTrackMm", "minDrillMm", "approxCny", "basis", "surcharges", "druFile", "findings"],
                    },
                },
                required: ["ok", "error", "kicadDir", "schematicFile", "pcbFile", "erc", "drc", "libsFootprints", "libsSymbols", "unnamedNets", "dfm"],
            },
            render: (_args, value) => {
                const result = value;
                if (!result.ok)
                    return [{ type: "text", text: "检查未执行：" + result.error }];
                const erc = result.erc;
                const drc = result.drc;
                const lines = [
                    ...formatReport("ERC", { ok: true, error: "", file: result.schematicFile, reportPath: "", summary: erc, raw: "", notes: [] }),
                    ...formatReport("DRC", { ok: true, error: "", file: result.pcbFile, reportPath: "", summary: drc, raw: "", notes: [] }),
                    "库：导出 " + String(result.libsFootprints) + " 个封装库 / " + String(result.libsSymbols) + " 个符号库（fp-lib-table / sym-lib-table 已补齐）",
                ];
                if (result.unnamedNets.length > 0) {
                    lines.push("未命名网络 " + String(result.unnamedNets.length) + " 条：" + result.unnamedNets.slice(0, 3).join("；"));
                    lines.push("  修法：在 tscircuit 里写 <net name=\"VDD\" />，trace 上加 net=\"VDD\"");
                }
                const dfm = result.dfm;
                lines.push("可制造性：板 " + String(dfm.widthMm) + "×" + String(dfm.heightMm) + " mm、" + String(dfm.layers) + " 层、" +
                    "最细走线 " + String(dfm.minTrackMm) + " mm、最小孔径 " + String(dfm.minDrillMm) + " mm" +
                    (dfm.druFile !== "" ? "（设计规则已写入 " + dfm.druFile + "）" : ""));
                for (const finding of dfm.findings.slice(0, 8)) {
                    const tag = finding.severity === "error" ? "错误" : finding.severity === "warning" ? "注意" : "提示";
                    lines.push("  [" + tag + "] " + finding.message);
                    lines.push("    修法：" + finding.fix);
                }
                lines.push("打样成本：约 " + String(dfm.approxCny) + " 元（" + dfm.basis.join("；") + "）");
                if (dfm.surcharges.length > 0)
                    lines.push("加价项：" + dfm.surcharges.join("；"));
                return [{ type: "text", text: lines.join("\n") }];
            },
        },
        timeoutMs: 240_000,
        isConcurrencySafe: () => true,
        execute: async (args, exec) => {
            const empty = { errors: 0, warnings: 0, findings: [] };
            const blank = {
                ok: false,
                error: "",
                kicadDir: "",
                schematicFile: "",
                pcbFile: "",
                erc: empty,
                drc: empty,
                libsFootprints: 0,
                libsSymbols: 0,
                unnamedNets: [],
                dfm: {
                    ok: false,
                    widthMm: 0,
                    heightMm: 0,
                    layers: 0,
                    minTrackMm: 0,
                    minDrillMm: 0,
                    approxCny: 0,
                    basis: [],
                    surcharges: [],
                    druFile: "",
                    findings: [],
                },
            };
            const project = await projectDirOf(ctx, args.projectDir, exec);
            if (!project.ok)
                return { ...blank, error: project.error };
            const located = locateEcadToolchain();
            if (located.toolchain === null)
                return { ...blank, error: located.error };
            const workspace = workspaceOf(project.dir);
            const latest = findLatestKicadBuild(workspace);
            if (!latest.ok)
                return { ...blank, error: latest.error };
            const sch = latest.schematicFile;
            const pcb = latest.pcbFile;
            // 先补齐库表：否则 DRC 会报「封装库 'tscircuit' 不在配置中」，那是在查环境而不是查电路。
            const libs = exportEmbeddedLibraries(workspace, pcb, sch);
            const pcbText = readFileSync(pcb, "utf8");
            const unnamedNets = findUnnamedNets(pcbText);
            // 工艺档按铜层数取（S149），与布线器 fab_tiers 的 standard 档一致。
            const layered = fabRulesForLayers(countCopperLayers(latest.kicadDir));
            const dru = writeDru(latest.kicadDir, druRulesForLayers(countCopperLayers(latest.kicadDir)));
            const dfm = checkDfm(pcbText, layered);
            const [erc, drc] = await Promise.all([
                runErc(ctx.subprocess, located.toolchain, sch, exec.signal),
                runDrc(ctx.subprocess, located.toolchain, pcb, exec.signal),
            ]);
            return {
                ok: erc.ok && drc.ok,
                error: erc.ok ? drc.error : erc.error,
                kicadDir: latest.kicadDir,
                schematicFile: sch,
                pcbFile: pcb,
                erc: erc.summary,
                drc: drc.summary,
                libsFootprints: libs.footprintLibs.length,
                libsSymbols: libs.symbolLibs.length,
                unnamedNets,
                dfm: {
                    ok: dfm.ok,
                    widthMm: dfm.facts.widthMm,
                    heightMm: dfm.facts.heightMm,
                    layers: dfm.facts.layers,
                    minTrackMm: dfm.facts.minTrackMm,
                    minDrillMm: dfm.facts.minDrillMm,
                    approxCny: dfm.cost.approxCny,
                    basis: [...dfm.cost.basis],
                    surcharges: [...dfm.cost.surcharges],
                    druFile: dru.file,
                    findings: dfm.findings.map((finding) => ({ ...finding })),
                },
            };
        },
    });
    ctx.tools.register({
        name: ECAD_LIBS_TOOL,
        description: "导出内嵌库：把生成的 KiCad 板与原理图里内嵌的封装/符号抽成 hardware/libs 下的真库，并补齐 fp-lib-table 与 sym-lib-table。不改 .kicad_pcb / .kicad_sch。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                projectDir: { type: "string", description: "工程根目录；缺省为会话工作目录。" },
            },
            required: [],
        },
        output: {
            schema: {
                type: "object",
                additionalProperties: false,
                properties: {
                    ok: { type: "boolean" },
                    error: { type: "string" },
                    footprints: {
                        type: "array",
                        items: {
                            type: "object",
                            additionalProperties: false,
                            properties: { lib: { type: "string" }, count: { type: "number" } },
                            required: ["lib", "count"],
                        },
                    },
                    symbols: {
                        type: "array",
                        items: {
                            type: "object",
                            additionalProperties: false,
                            properties: { lib: { type: "string" }, count: { type: "number" } },
                            required: ["lib", "count"],
                        },
                    },
                    fpLibTable: { type: "string" },
                    symLibTable: { type: "string" },
                    notes: { type: "array", items: { type: "string" } },
                },
                required: ["ok", "error", "footprints", "symbols", "fpLibTable", "symLibTable", "notes"],
            },
            render: (_args, value) => {
                const result = value;
                if (!result.ok)
                    return [{ type: "text", text: "库导出失败：" + result.error }];
                const lines = [];
                lines.push("封装库：" +
                    (result.footprints.length === 0
                        ? "无内嵌封装"
                        : result.footprints.map((item) => item.lib + "（" + String(item.count) + "）").join("、")));
                lines.push("符号库：" +
                    (result.symbols.length === 0
                        ? "无内嵌符号"
                        : result.symbols.map((item) => item.lib + "（" + String(item.count) + "）").join("、")));
                for (const note of result.notes)
                    lines.push("- " + note);
                return [{ type: "text", text: lines.join("\n") }];
            },
        },
        timeoutMs: 60_000,
        isConcurrencySafe: () => false,
        execute: async (args, exec) => {
            const blank = { ok: false, error: "", footprints: [], symbols: [], fpLibTable: "", symLibTable: "", notes: [] };
            const project = await projectDirOf(ctx, args.projectDir, exec);
            if (!project.ok)
                return { ...blank, error: project.error };
            const workspace = workspaceOf(project.dir);
            const latest = findLatestKicadBuild(workspace);
            if (!latest.ok)
                return { ...blank, error: latest.error };
            const exported = exportEmbeddedLibraries(workspace, latest.pcbFile, latest.schematicFile);
            return {
                ok: exported.ok,
                error: exported.error,
                footprints: exported.footprintLibs.map((item) => ({ lib: item.lib, count: item.count })),
                symbols: exported.symbolLibs.map((item) => ({ lib: item.lib, count: item.count })),
                fpLibTable: exported.fpLibTable,
                symLibTable: exported.symLibTable,
                notes: [...exported.notes],
            };
        },
    });
    ctx.tools.register({
        name: ECAD_EXPORT_TOOL,
        description: "导出制造文件：先真重铺铺铜（否则 Gerber 里覆铜是空心的），再导 Gerber、钻孔、贴片坐标（含平移到板左下角、Y 向上的 CPL）与 STEP。某一步失败只记提示，不阻断其它产物。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                projectDir: { type: "string", description: "工程根目录；缺省为会话工作目录。" },
                bundle: { type: "boolean", description: "另打一个整包 zip（Gerber + 钻孔 + CPL + BOM + manifest.txt），放在 out/ 下。板厂与 SMT 厂要「一次给全」时用。" },
            },
            required: [],
        },
        output: {
            schema: {
                type: "object",
                additionalProperties: false,
                properties: {
                    ok: { type: "boolean" },
                    error: { type: "string" },
                    outDir: { type: "string" },
                    gerberDir: { type: "string" },
                    gerbers: { type: "array", items: fileSizeSchema },
                    stepFile: { type: "string" },
                    stepBytes: { type: "number" },
                    posFile: { type: "string" },
                    cplFile: { type: "string", description: "平移到板左下角、Y 向上的贴片坐标；读不到板框时为空。" },
                    cplCount: { type: "number" },
                    drillFiles: { type: "array", items: fileSizeSchema },
                    bundleFile: { type: "string" },
                    bundleBytes: { type: "number" },
                    bundleFiles: { type: "number" },
                    notes: { type: "array", items: { type: "string" } },
                },
                required: ["ok", "error", "outDir", "gerberDir", "gerbers", "stepFile", "stepBytes", "posFile", "cplFile", "cplCount", "drillFiles", "bundleFile", "bundleBytes", "bundleFiles", "notes"],
            },
            render: (_args, value) => {
                const result = value;
                if (!result.ok)
                    return [{ type: "text", text: "导出失败：" + result.error }];
                const lines = [
                    "Gerber：" + String(result.gerbers.length) + " 个文件 → " + result.gerberDir,
                    "钻孔：" + String(result.drillFiles.length) + " 个文件",
                    result.stepFile === "" ? "STEP：未导出" : "STEP：" + result.stepFile + "（" + String(Math.round(result.stepBytes / 1024)) + " KB）",
                    result.posFile === "" ? "贴片坐标：未导出" : "贴片坐标：" + result.posFile,
                    result.cplFile === ""
                        ? "CPL：未生成（原样保留 pos.csv）"
                        : "CPL：" + result.cplFile + "（" + String(result.cplCount) + " 个元件，原点在板左下角、Y 向上）",
                ];
                if (result.bundleFile !== "") {
                    lines.push("整包：" + result.bundleFile + "（" + String(Math.round(result.bundleBytes / 1024)) + " KB，" + String(result.bundleFiles) + " 个文件）");
                }
                for (const note of result.notes)
                    lines.push("- " + note);
                return [{ type: "text", text: lines.join("\n") }];
            },
        },
        timeoutMs: 330_000,
        isConcurrencySafe: () => false,
        execute: async (args, exec) => {
            const blank = {
                ok: false,
                error: "",
                outDir: "",
                gerberDir: "",
                gerbers: [],
                stepFile: "",
                stepBytes: 0,
                posFile: "",
                cplFile: "",
                cplCount: 0,
                drillFiles: [],
                bundleFile: "",
                bundleBytes: 0,
                bundleFiles: 0,
                notes: [],
            };
            const project = await projectDirOf(ctx, args.projectDir, exec);
            if (!project.ok)
                return { ...blank, error: project.error };
            const located = locateEcadToolchain();
            if (located.toolchain === null)
                return { ...blank, error: located.error };
            const workspace = workspaceOf(project.dir);
            const latest = findLatestKicadBuild(workspace);
            if (!latest.ok)
                return { ...blank, error: latest.error };
            const exported = await exportFabrication(ctx.subprocess, located.toolchain, latest.pcbFile, workspace.outDir, exec.signal, {
                bundle: args.bundle === true,
            });
            return {
                ok: exported.ok,
                error: exported.error,
                outDir: exported.outDir,
                gerberDir: exported.gerberDir,
                gerbers: exported.gerbers.map((item) => ({ name: item.name, bytes: item.bytes })),
                stepFile: exported.stepFile,
                stepBytes: exported.stepBytes,
                posFile: exported.posFile,
                cplFile: exported.cplFile,
                cplCount: exported.cplCount,
                drillFiles: exported.drillFiles.map((item) => ({ name: item.name, bytes: item.bytes })),
                bundleFile: exported.bundleFile,
                bundleBytes: exported.bundleBytes,
                bundleFiles: exported.bundleFiles,
                notes: [...exported.notes],
            };
        },
    });
    ctx.tools.register({
        name: ECAD_VERIFY_TOOL,
        description: "交付包身份复核：读回 hardware/out 下的整包 zip，逐成员核对路径、重名、CRC、sha256 与清单，判断这个包能不能交给板厂。",
        parameters: {
            type: "object",
            properties: {
                projectDir: {
                    type: "string",
                    description: "工程根目录；缺省取当前调试会话的工程，都拿不到时拒绝执行。",
                },
                zipFile: {
                    type: "string",
                    description: "要复核的 zip；缺省取 <工程>/hardware/out 下最新的 *.zip。",
                },
            },
            required: [],
            additionalProperties: false,
        },
        output: {
            schema: {
                type: "object",
                properties: {
                    ok: { type: "boolean" },
                    error: { type: "string" },
                    file: { type: "string" },
                    bytes: { type: "number" },
                    members: {
                        type: "array",
                        items: {
                            type: "object",
                            properties: {
                                name: { type: "string" },
                                bytes: { type: "number" },
                                crc32: { type: "string" },
                                sha256: { type: "string" },
                            },
                            required: ["name", "bytes", "crc32", "sha256"],
                            additionalProperties: false,
                        },
                    },
                    manifestFirst: { type: "boolean" },
                    manifestLines: { type: "number" },
                    missingMembers: { type: "array", items: { type: "string" } },
                    unlistedMembers: { type: "array", items: { type: "string" } },
                    problems: {
                        type: "array",
                        items: {
                            type: "object",
                            properties: {
                                id: { type: "string" },
                                severity: { type: "string" },
                                message: { type: "string" },
                            },
                            required: ["id", "severity", "message"],
                            additionalProperties: false,
                        },
                    },
                    notes: { type: "array", items: { type: "string" } },
                },
                required: [
                    "ok",
                    "error",
                    "file",
                    "bytes",
                    "members",
                    "manifestFirst",
                    "manifestLines",
                    "missingMembers",
                    "unlistedMembers",
                    "problems",
                    "notes",
                ],
                additionalProperties: false,
            },
            render: (_args, value) => {
                const rawArgs = value;
                const args = rawArgs;
                const lines = [args.ok ? "交付包复核通过" : "交付包复核未通过"];
                if (args.error !== "")
                    lines.push("- 错误：" + args.error);
                if (args.file !== "")
                    lines.push("- 文件：" + args.file + "（" + String(args.bytes) + " 字节，" + String(args.members.length) + " 个成员）");
                lines.push("- 清单：" + (args.manifestFirst ? "第一项是 manifest.txt" : "manifest.txt 不在第一项") + "（" + String(args.manifestLines) + " 行）");
                if (args.missingMembers.length > 0)
                    lines.push("- 清单列了但包里没有：" + args.missingMembers.slice(0, 4).join("、"));
                if (args.unlistedMembers.length > 0)
                    lines.push("- 包里有但清单没列：" + args.unlistedMembers.slice(0, 4).join("、"));
                for (const problem of args.problems.slice(0, 8))
                    lines.push("- [" + problem.severity + "] " + problem.message);
                if (args.problems.length > 8)
                    lines.push("- …还有 " + String(args.problems.length - 8) + " 条");
                for (const note of args.notes)
                    lines.push("- " + note);
                return [{ type: "text", text: lines.join("\n") }];
            },
        },
        timeoutMs: 60_000,
        isConcurrencySafe: () => true,
        execute: async (args, exec) => {
            const { verifyBundle, EMPTY_BUNDLE } = await import("../engine/ecad/deliver.js");
            let file = args.zipFile ?? "";
            if (file === "") {
                const project = await projectDirOf(ctx, args.projectDir, exec);
                if (!project.ok)
                    return { ...EMPTY_BUNDLE, error: project.error };
                const workspace = workspaceOf(project.dir);
                file = newestBundle(workspace.outDir);
                if (file === "") {
                    return { ...EMPTY_BUNDLE, error: "out 目录里还没有整包 zip：先跑 ecad_export 并给 bundle: true" };
                }
            }
            const report = await verifyBundle(file);
            return {
                ok: report.ok,
                error: report.error,
                file: report.file,
                bytes: report.bytes,
                members: report.members.map((item) => ({ name: item.name, bytes: item.bytes, crc32: item.crc32, sha256: item.sha256 })),
                manifestFirst: report.manifestFirst,
                manifestLines: report.manifestLines,
                missingMembers: [...report.missingMembers],
                unlistedMembers: [...report.unlistedMembers],
                problems: report.problems.map((item) => ({ id: item.id, severity: item.severity, message: item.message })),
                notes: [...report.notes],
            };
        },
    });
    ctx.tools.register({
        name: ECAD_PACKAGE_TOOL,
        description: "打包硬件交付物：把 hardware/ 下的电路源码、生成的 KiCad 工程、抽出的库与 out/ 制造文件打成一个 zip 写到 hardware/out，跳过 node_modules 与 dist，写完读回自检。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                projectDir: { type: "string", description: "工程根目录；缺省为会话工作目录。" },
            },
            required: [],
        },
        output: {
            schema: {
                type: "object",
                additionalProperties: false,
                properties: {
                    ok: { type: "boolean" },
                    error: { type: "string" },
                    file: { type: "string" },
                    bytes: { type: "number" },
                    files: { type: "number" },
                    skipped: { type: "array", items: { type: "string" } },
                    notes: { type: "array", items: { type: "string" } },
                },
                required: ["ok", "error", "file", "bytes", "files", "skipped", "notes"],
            },
            render: (_args, value) => {
                const result = value;
                if (!result.ok)
                    return [{ type: "text", text: "打包失败：" + result.error }];
                const lines = [
                    "交付包：" + result.file,
                    "大小：" + String(Math.round(result.bytes / 1024)) + " KB，文件 " + String(result.files) + " 个",
                ];
                for (const note of result.notes)
                    lines.push("- " + note);
                return [{ type: "text", text: lines.join("\n") }];
            },
        },
        timeoutMs: 120_000,
        isConcurrencySafe: () => false,
        execute: async (args, exec) => {
            void exec;
            const project = await projectDirOf(ctx, args.projectDir, exec);
            if (!project.ok)
                return { ok: false, error: project.error, file: "", bytes: 0, files: 0, skipped: [], notes: [] };
            const workspace = workspaceOf(project.dir);
            const { packageHardware, verifyPackage } = await import("../engine/ecad/package.js");
            const projectName = basename(dirname(workspace.root));
            const packed = packageHardware(workspace.root, projectName);
            if (!packed.ok) {
                return { ok: false, error: packed.error, file: "", bytes: 0, files: 0, skipped: packed.skipped, notes: [] };
            }
            const check = verifyPackage(packed.file);
            return {
                ok: check.ok,
                error: check.ok ? "" : check.error,
                file: packed.file,
                bytes: packed.bytes,
                files: packed.files,
                skipped: packed.skipped,
                notes: check.ok ? packed.notes : [...packed.notes, "读回自检失败，交付包可能损坏"],
            };
        },
    });
    ctx.tools.register({
        name: ECAD_CLEAN_TOOL,
        description: "整理 kicad 目录：把候选板（.norm/.auto/.own）、布线中间步（.kicad_pcb.autoroute/）与 .bak 备份归位到 .work/，并在目录里写一份「成品是哪几个文件」的 README；默认只列清单不动文件（apply: true 才搬）。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                projectDir: { type: "string", description: "工程根目录；缺省为会话工作目录。" },
                apply: { type: "boolean", description: "true 才真的搬；默认 false 只回清单。" },
                keepBackups: { type: "number", description: "只保留最新 N 份 .bak；不给就一份都不删（.bak 是唯一不可重现的回滚点）。" },
            },
            required: [],
        },
        output: {
            schema: {
                type: "object",
                additionalProperties: false,
                properties: {
                    ok: { type: "boolean" },
                    error: { type: "string" },
                    applied: { type: "boolean" },
                    workDir: { type: "string" },
                    moved: { type: "array", items: { type: "string" } },
                    kept: { type: "array", items: { type: "string" } },
                    readme: { type: "string" },
                    notes: { type: "array", items: { type: "string" } },
                },
                required: ["ok", "error", "applied", "workDir", "moved", "kept", "readme", "notes"],
            },
            render: (_args, value) => {
                const result = value;
                if (!result.ok)
                    return [{ type: "text", text: "整理失败：" + result.error }];
                const lines = [];
                if (result.moved.length === 0) {
                    lines.push(result.applied ? "目录已经是整理好的状态。" : "没有需要归位的中间产物。");
                }
                else if (result.applied) {
                    lines.push("已归位 " + String(result.moved.length) + " 项到 " + result.workDir + "：");
                    for (const name of result.moved.slice(0, 10))
                        lines.push("- " + name);
                    if (result.moved.length > 10)
                        lines.push("- …还有 " + String(result.moved.length - 10) + " 项");
                }
                else {
                    lines.push("将要归位 " + String(result.moved.length) + " 项到 " + result.workDir + "（还没动，加 apply: true 才真搬）：");
                    for (const name of result.moved.slice(0, 10))
                        lines.push("- " + name);
                    if (result.moved.length > 10)
                        lines.push("- …还有 " + String(result.moved.length - 10) + " 项");
                }
                if (result.kept.length > 0)
                    lines.push("留在原地的成品与用户文件：" + String(result.kept.length) + " 个");
                if (result.readme !== "")
                    lines.push("成品说明：" + result.readme);
                for (const note of result.notes)
                    lines.push("- " + note);
                return [{ type: "text", text: lines.join("\n") }];
            },
        },
        timeoutMs: 60_000,
        isConcurrencySafe: () => false,
        execute: async (args, exec) => {
            const project = await projectDirOf(ctx, args.projectDir, exec);
            const empty = { ok: false, error: "", applied: false, workDir: "", moved: [], kept: [], readme: "", notes: [] };
            if (!project.ok)
                return { ...empty, error: project.error };
            const workspace = workspaceOf(project.dir);
            const { sweepIntermediates } = await import("../engine/ecad/workdir.js");
            const applied = args.apply === true;
            const sweep = sweepIntermediates(workspace.kicadDir, {
                apply: applied,
                ...(typeof args.keepBackups === "number" ? { keepBackups: args.keepBackups } : {}),
            });
            const notes = [];
            if (sweep.readmeSkipped !== "")
                notes.push(sweep.readmeSkipped);
            if (typeof args.keepBackups === "number")
                notes.push("按最新 " + String(args.keepBackups) + " 份保留 .bak，更早的已删");
            return {
                ok: sweep.ok,
                error: sweep.error,
                applied,
                workDir: sweep.workDir,
                moved: [...sweep.moved],
                kept: [...sweep.kept],
                readme: sweep.readme,
                notes,
            };
        },
    });
    ctx.tools.register({
        name: ECAD_STEP_TOOL,
        description: "导出 STEP：对生成的 KiCad 板跑 kicad-cli pcb export step，写到 hardware/out。3D 模型缺失只报告不阻断。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                projectDir: { type: "string", description: "工程根目录；缺省为会话工作目录。" },
                outFile: { type: "string", description: "输出文件名（相对 hardware/out）；默认 board.step。" },
            },
            required: [],
        },
        output: {
            schema: {
                type: "object",
                additionalProperties: false,
                properties: {
                    ok: { type: "boolean" },
                    error: { type: "string" },
                    stepFile: { type: "string" },
                    bytes: { type: "number" },
                    durationMs: { type: "number" },
                    missingModels: { type: "array", items: { type: "string" } },
                },
                required: ["ok", "error", "stepFile", "bytes", "durationMs", "missingModels"],
            },
            render: (_args, value) => {
                const result = value;
                if (!result.ok)
                    return [{ type: "text", text: "STEP 导出失败：" + result.error }];
                const lines = ["STEP：" + result.stepFile + "（" + String(Math.round(result.bytes / 1024)) + " KB）"];
                lines.push(result.missingModels.length > 0
                    ? "缺 3D 模型：" + result.missingModels.join("、")
                    : "3D 模型齐全");
                return [{ type: "text", text: lines.join("\n") }];
            },
        },
        timeoutMs: 330_000,
        isConcurrencySafe: () => false,
        execute: async (args, exec) => {
            const project = await projectDirOf(ctx, args.projectDir, exec);
            if (!project.ok) {
                return { ok: false, error: project.error, stepFile: "", bytes: 0, durationMs: 0, missingModels: [] };
            }
            const located = locateEcadToolchain();
            if (located.toolchain === null) {
                return { ok: false, error: located.error, stepFile: "", bytes: 0, durationMs: 0, missingModels: [] };
            }
            const workspace = workspaceOf(project.dir);
            const latest = findLatestKicadBuild(workspace);
            if (!latest.ok) {
                return { ok: false, error: latest.error, stepFile: "", bytes: 0, durationMs: 0, missingModels: [], models3d: null };
            }
            const name = (args.outFile ?? "board.step").replace(/[\\/:*?"<>|]/gu, "_");
            const exported = await exportStep(ctx.subprocess, located.toolchain, latest.pcbFile, join(workspace.outDir, name), exec.signal, { libsDir: workspace.libsDir });
            return {
                ok: exported.ok,
                error: exported.error,
                stepFile: exported.stepFile,
                bytes: exported.bytes,
                durationMs: exported.durationMs,
                missingModels: [...exported.missingModels],
            };
        },
    });
    ctx.tools.register({
        name: ECAD_DESIGN_TOOL,
        description: "一键设计：构建 → 合并焊盘（可选）→ 导库 → ERC/DRC → 可制造性与成本 → STEP 与制造文件，一次跑完整条流水线并逐步报告。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                projectDir: { type: "string", description: "工程根目录；缺省为会话工作目录。" },
                entry: { type: "string", description: "入口文件（相对 hardware/circuit）；缺省取第一个 *.circuit.tsx。" },
                mergePads: { type: "boolean", description: "把同一封装内同坐标、同网络的焊盘合并成一个多编号焊盘；一键设计默认合并，传 false 可关。" },
                pcb: { type: "boolean", description: "构建后自动布线（需要预装 KiCadRoutingTools）；默认 false，缺引擎时该步跳过而不是失败。" },
                artifacts: { type: "boolean", description: "是否顺带导出 STEP 与 Gerber/钻孔/坐标；默认导出。" },
            },
            required: [],
        },
        output: {
            schema: {
                type: "object",
                additionalProperties: false,
                properties: {
                    ok: { type: "boolean" },
                    error: { type: "string" },
                    kicadDir: { type: "string" },
                    pcbFile: { type: "string" },
                    schematicFile: { type: "string" },
                    steps: {
                        type: "array",
                        items: {
                            type: "object",
                            additionalProperties: false,
                            properties: {
                                step: { type: "string" },
                                ok: { type: "boolean" },
                                detail: { type: "string" },
                                ms: { type: "number" },
                            },
                            required: ["step", "ok", "detail", "ms"],
                        },
                    },
                    notes: { type: "array", items: { type: "string" } },
                },
                required: ["ok", "error", "kicadDir", "pcbFile", "schematicFile", "steps", "notes"],
            },
            render: (_args, value) => {
                const result = value;
                const lines = ["一键设计：" + (result.ok ? "全部通过" : "有步骤失败")];
                for (const step of result.steps) {
                    lines.push((step.ok ? "OK  " : "FAIL ") + step.step + " · " + step.detail + "（" + String(step.ms) + " ms）");
                }
                if (result.notes.length > 0) {
                    lines.push("");
                    for (const note of result.notes)
                        lines.push("- " + note);
                }
                return [{ type: "text", text: lines.join("\n") }];
            },
        },
        timeoutMs: 600_000,
        isConcurrencySafe: () => false,
        execute: async (args, exec) => {
            const empty = { ok: false, error: "", kicadDir: "", pcbFile: "", schematicFile: "", steps: [], notes: [] };
            const project = await projectDirOf(ctx, args.projectDir, exec);
            if (!project.ok)
                return { ...empty, error: project.error };
            const located = locateEcadToolchain();
            if (located.toolchain === null)
                return { ...empty, error: located.error };
            const workspace = workspaceOf(project.dir);
            const result = await runEcadDesign({
                subprocess: ctx.subprocess,
                toolchain: located.toolchain,
                workspace,
                ...(args.entry === undefined ? {} : { entry: args.entry }),
                mergePads: args.mergePads !== false,
                pcb: args.pcb === true,
                ...(args.artifacts === undefined ? {} : { artifacts: args.artifacts }),
                signal: exec.signal,
            });
            return {
                ok: result.ok,
                error: result.error,
                kicadDir: result.kicadDir,
                pcbFile: result.pcbFile,
                schematicFile: result.schematicFile,
                steps: [...result.steps],
                notes: [...result.notes],
            };
        },
    });
}
/** 取目录里最新的整包 zip；没有就回空串。 */
function newestBundle(dir) {
    try {
        const names = readdirSync(dir).filter((name) => name.toLowerCase().endsWith(".zip"));
        if (names.length === 0)
            return "";
        let best = "";
        let bestAt = 0;
        for (const name of names) {
            const full = join(dir, name);
            const info = statSync(full);
            const at = info.mtimeMs;
            if (at > bestAt) {
                bestAt = at;
                best = full;
            }
        }
        return best;
    }
    catch {
        return "";
    }
}
