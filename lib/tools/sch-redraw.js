/**
 * L3：把读出来的原理图重画一遍 —— 图由我们排，不再依赖 tscircuit 的导出产物。
 *
 * 为什么单独一个工具而不是塞进 ecad_sch_read：读是只读事实，重画会写文件、会调
 * vendored builder、会跑验收判据，副作用等级完全不同，混在一起用户点一次「读」就
 * 可能覆盖目录。这里把写操作放在一个显式工具里，参数名也按写操作命名（outDir/overwrite）。
 *
 * 产物三件套：<outDir>/<工程>.kicad_sch、同名 .kicad_pro、design-plan.md；
 * 返回里同时给出 03-验收检查的 8 条判据与「引脚分区」对账，避免只看图不看电。
 */
import { existsSync, rmSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { emitSchematic } from "../engine/schematic/emit.js";
import { checkSchematicFile } from "../engine/schematic/gate.js";
import { findRootSchematic, readSchematic } from "../engine/schematic/model.js";
import { diffSnapshots, snapshotOf } from "../engine/schematic/netlist.js";
import { buildEmitModel } from "../engine/schematic/redraw.js";
import { resolveProjectDir } from "./project-dir.js";
export const SCH_REDRAW_TOOL = "ecad_sch_redraw";
const redrawOutputSchema = {
    type: "object",
    additionalProperties: false,
    properties: {
        ok: { type: "boolean" },
        message: { type: "string" },
        source: { type: "string" },
        outDir: { type: "string" },
        schematicPath: { type: "string" },
        projectPath: { type: "string" },
        designPlanPath: { type: "string" },
        stats: {
            type: "object",
            additionalProperties: false,
            properties: {
                parts: { type: "number" },
                placed: { type: "number" },
                skipped: { type: "number" },
                blocks: { type: "number" },
                nets: { type: "number" },
                labels: { type: "number" },
                powerSymbols: { type: "number" },
            },
            required: ["parts", "placed", "skipped", "blocks", "nets", "labels", "powerSymbols"],
        },
        skips: {
            type: "array",
            items: {
                type: "object",
                additionalProperties: false,
                properties: { ref: { type: "string" }, libId: { type: "string" }, reason: { type: "string" } },
                required: ["ref", "libId", "reason"],
            },
        },
        warnings: { type: "array", items: { type: "string" } },
        gate: {
            type: "object",
            additionalProperties: false,
            properties: { ok: { type: "boolean" }, failed: { type: "array", items: { type: "string" } } },
            required: ["ok", "failed"],
        },
        parity: {
            type: "object",
            additionalProperties: false,
            properties: { ok: { type: "boolean" }, summary: { type: "string" } },
            required: ["ok", "summary"],
        },
        notes: { type: "array", items: { type: "string" } },
    },
    required: ["ok", "message", "source", "outDir", "schematicPath", "projectPath", "designPlanPath", "stats", "skips", "warnings", "gate", "parity", "notes"],
};
function format(value) {
    if (!value.ok)
        return value.message;
    const lines = [
        "源图 " + value.source,
        "输出 " + value.schematicPath,
        "器件 " + String(value.stats.parts) + " / 摆放 " + String(value.stats.placed) + " / 跳过 " + String(value.stats.skipped) +
            "；块 " + String(value.stats.blocks) + " / 网 " + String(value.stats.nets) + " / 标签 " + String(value.stats.labels),
        "验收 " + (value.gate.ok ? "8/8 通过" : "未过：" + value.gate.failed.join(", ")),
        "电等价 " + (value.parity.ok ? "引脚分区等价" : "引脚分区不等价：" + value.parity.summary),
    ];
    for (const skip of value.skips.slice(0, 8))
        lines.push("跳过 " + skip.ref + "（" + skip.libId + "）：" + skip.reason);
    for (const warning of value.warnings.slice(0, 6))
        lines.push("提示 " + warning);
    for (const note of value.notes)
        lines.push(note);
    return lines.join("\n");
}
export function registerSchRedrawTool(ctx) {
    ctx.tools.register({
        name: SCH_REDRAW_TOOL,
        description: "把工程里读到的 KiCad 原理图重新绘制一遍（读图→网表→用华秋 builder 写新图），产物是新的 .kicad_sch/.kicad_pro/design-plan.md；同时跑 03-验收检查 8 条判据与引脚分区对账，证明电上没变。写盘，默认拒绝覆盖已存在的输出目录。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                projectDir: { type: "string", description: "工程根目录；缺省为会话工作目录。" },
                rootFile: { type: "string", description: "入口 .kicad_sch；缺省按 .kicad_pro 同名文件推断。" },
                outDir: { type: "string", description: "输出目录；缺省 <工程>/schematic-redraw。相对路径按工程目录解析。" },
                paper: { type: "string", enum: ["A4", "A3", "A2", "A1", "A0"], description: "图框；缺省按器件数分档（<=12 A4、<=40 A3，其余 A2）。" },
                preferSubset: { type: "boolean", description: "优先用参考符号子集里的符号；默认 true。" },
                overwrite: { type: "boolean", description: "输出目录已存在时是否清空重写；默认 false（拒绝，避免误删）。" },
            },
        },
        output: { schema: redrawOutputSchema, render: (_args, value) => [{ type: "text", text: format(value) }] },
        timeoutMs: 300_000,
        // 写盘：同一目录两次重画并发会互相踩文件，明确标成不可并发。
        isConcurrencySafe: () => false,
        async execute(rawArgs, exec) {
            const args = rawArgs ?? {};
            const resolution = await resolveProjectDir(ctx, args.projectDir, exec);
            const empty = (message, source = "") => ({
                ok: false,
                message,
                source,
                outDir: "",
                schematicPath: "",
                projectPath: "",
                designPlanPath: "",
                stats: { parts: 0, placed: 0, skipped: 0, blocks: 0, nets: 0, labels: 0, powerSymbols: 0 },
                skips: [],
                warnings: [],
                gate: { ok: false, failed: [] },
                parity: { ok: false, summary: "" },
                notes: [],
            });
            const found = typeof args.rootFile === "string" && args.rootFile !== ""
                ? resolve(resolution.projectDir, args.rootFile)
                : findRootSchematic(resolution.projectDir);
            const source = found ?? "";
            if (source === "" || !existsSync(source))
                return empty("没有 KiCad 原理图：" + resolution.projectDir + " 里没找到 .kicad_sch");
            const notes = [];
            if (resolution.note !== null)
                notes.push(resolution.note);
            const before = snapshotOf(readSchematic(source).report);
            const outDir = typeof args.outDir === "string" && args.outDir !== ""
                ? resolve(resolution.projectDir, args.outDir)
                : join(resolution.projectDir, "schematic-redraw");
            if (existsSync(outDir)) {
                if (args.overwrite !== true)
                    return empty("输出目录已存在：" + outDir + "；确认要覆盖请传 overwrite=true", source);
                // 只删自己生成的目录：覆盖前要求调用方显式点名，避免把用户手改的图一起删掉。
                rmSync(outDir, { recursive: true, force: true });
            }
            const model = buildEmitModel(before, {
                projectName: before.rootFile.replace(/^.*[\\/]/u, "").replace(/\.kicad_sch$/u, ""),
                ...(args.paper === undefined ? {} : { paper: args.paper }),
            });
            // 层次图的自定义符号散落在各子页里，按 sheets 顺序都交给写出器当候选源图。
            const sheets = before.sheets
                .map((sheet) => (isAbsolute(sheet.file) ? sheet.file : join(source, "..", sheet.file)))
                .filter((file) => existsSync(file));
            const result = await emitSchematic(model, {
                outDir,
                symbolCacheDir: join(outDir, "symbols"),
                sourceSchematic: source,
                sourceSchematics: sheets,
                preferSubset: args.preferSubset !== false,
            });
            const after = snapshotOf(readSchematic(result.schematicPath).report);
            const diff = diffSnapshots(before, after);
            const gate = checkSchematicFile(result.schematicPath, { blockCount: result.stats.blocks });
            return {
                ok: true,
                message: "",
                source,
                outDir,
                schematicPath: result.schematicPath,
                projectPath: result.projectPath,
                designPlanPath: result.designPlanPath,
                stats: result.stats,
                skips: [...result.skips],
                warnings: [...result.warnings],
                gate: { ok: gate.ok, failed: gate.checks.filter((check) => !check.passed).map((check) => check.id) },
                parity: { ok: diff.partitions.ok, summary: diff.partitions.summary },
                notes,
            };
        },
    });
}
