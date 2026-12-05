/**
 * 手写模型（source.project.json）直出手写原理图。
 *
 * 为什么单独一个工具：读模型是纯计算，写图会落盘、会调 vendored builder、会跑
 * 8 条验收与端点对账，副作用等级不同；混进 ecad_sch_read 会让「看一眼」变成「写文件」。
 * 与 ecad_sch_redraw 的区别也在于输入：那个从已有 .kicad_sch 读，这个从 source 造。
 */
import { join, resolve } from "node:path";
import { runSourcePipeline } from "../engine/schematic/source-pipeline.js";
import { readSourceProject } from "../engine/schematic/source.js";
import { resolveProjectDir } from "./project-dir.js";
export const SCH_EMIT_TOOL = "ecad_sch_emit";
const emitOutputSchema = {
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
                properties: {
                    ref: { type: "string" },
                    libId: { type: "string" },
                    reason: { type: "string" },
                },
                required: ["ref", "libId", "reason"],
            },
        },
        warnings: { type: "array", items: { type: "string" } },
        gate: {
            type: "object",
            additionalProperties: false,
            properties: {
                ok: { type: "boolean" },
                failed: { type: "array", items: { type: "string" } },
            },
            required: ["ok", "failed"],
        },
        parity: {
            type: "object",
            additionalProperties: false,
            properties: {
                ok: { type: "boolean" },
                summary: { type: "string" },
                missing: { type: "array", items: { type: "string" } },
                extra: { type: "array", items: { type: "string" } },
            },
            required: ["ok", "summary", "missing", "extra"],
        },
        diagnostics: {
            type: "array",
            items: {
                type: "object",
                additionalProperties: false,
                properties: {
                    severity: { type: "string", enum: ["error", "warning"] },
                    code: { type: "string" },
                    message: { type: "string" },
                    where: { type: "string" },
                },
                required: ["severity", "code", "message"],
            },
        },
        notes: { type: "array", items: { type: "string" } },
    },
    required: ["ok", "message", "source", "outDir", "schematicPath", "projectPath", "designPlanPath", "stats", "skips", "warnings", "gate", "parity", "diagnostics", "notes"],
};
function format(value) {
    if (!value.ok) {
        const lines = ["手写模型出图失败：" + value.message];
        for (const item of value.diagnostics.slice(0, 10))
            lines.push("  " + item.severity + " [" + item.code + "] " + item.message);
        for (const note of value.notes)
            lines.push("- " + note);
        return lines.join("\n");
    }
    const lines = [
        "原理图：" + value.schematicPath,
        "工程：" + value.projectPath,
        "设计计划：" + value.designPlanPath,
        "规模：" + String(value.stats.parts) + " 件（跳过 " + String(value.stats.skipped) + "）/ "
            + String(value.stats.nets) + " 网 / " + String(value.stats.blocks) + " 块 / " + String(value.stats.labels) + " 标签",
        "验收 " + (value.gate.ok ? "8/8 通过" : "未过：" + value.gate.failed.join(", ")),
        "端点对账 " + (value.parity.ok ? "源与图完全一致" : value.parity.summary),
    ];
    for (const skip of value.skips.slice(0, 8))
        lines.push("跳过 " + skip.ref + "（" + skip.libId + "）：" + skip.reason);
    for (const warning of value.warnings.slice(0, 6))
        lines.push("提示 " + warning);
    for (const note of value.notes)
        lines.push(note);
    return lines.join("\n");
}
export function registerSchEmitTool(ctx) {
    ctx.tools.register({
        name: SCH_EMIT_TOOL,
        description: "把工程里的手写模型（hardware/schematic/source.project.json）直接写成 KiCad 原理图：模型 → 写出器 → 8 条验收判据 → kicad-cli 网表端点对账。不依赖 tscircuit，也不需要先有 .kicad_sch。写盘。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                projectDir: { type: "string", description: "工程根目录；缺省为会话工作目录。" },
                outDir: { type: "string", description: "输出目录；缺省 <工程>/schematic-from-source。相对路径按工程目录解析。" },
                preferSubset: { type: "boolean", description: "优先用参考符号子集里的符号；默认 true。" },
                writeProject: { type: "boolean", description: "是否同时写 .kicad_pro；默认 true。" },
            },
        },
        output: { schema: emitOutputSchema, render: (_args, value) => [{ type: "text", text: format(value) }] },
        timeoutMs: 300_000,
        // 写盘：同目录两次并发会互相踩文件。
        isConcurrencySafe: () => false,
        async execute(rawArgs, exec) {
            const args = rawArgs ?? {};
            const resolution = await resolveProjectDir(ctx, args.projectDir, exec);
            const empty = (message) => ({
                ok: false,
                message,
                source: "",
                outDir: "",
                schematicPath: "",
                projectPath: "",
                designPlanPath: "",
                stats: { parts: 0, placed: 0, skipped: 0, blocks: 0, nets: 0, labels: 0, powerSymbols: 0 },
                skips: [],
                warnings: [],
                gate: { ok: false, failed: [] },
                parity: { ok: false, summary: "", missing: [], extra: [] },
                diagnostics: [],
                notes: [],
            });
            const read = readSourceProject(resolution.projectDir);
            if (read === null)
                return empty("没找到手写模型：在 " + resolution.projectDir + " 或 hardware/schematic/ 下放 source.project.json");
            const notes = [];
            if (resolution.note !== null)
                notes.push(resolution.note);
            const outDir = typeof args.outDir === "string" && args.outDir !== ""
                ? resolve(resolution.projectDir, args.outDir)
                : join(resolution.projectDir, "schematic-from-source");
            const result = await runSourcePipeline({
                projectDir: resolution.projectDir,
                outDir,
                ...(args.preferSubset === undefined ? {} : { preferSubset: args.preferSubset }),
                ...(args.writeProject === undefined ? {} : { writeProject: args.writeProject }),
            });
            notes.push(...result.warnings);
            if (!result.ok) {
                const message = result.diagnostics.filter((item) => item.severity === "error").map((item) => item.message).join("；")
                    || (result.parity === undefined ? "写出未完成" : result.parity.summary);
                return {
                    ...empty(message || "写出未完成"),
                    source: result.file ?? read.file,
                    outDir,
                    diagnostics: [...result.diagnostics],
                    warnings: [...result.warnings],
                    gate: { ok: result.gate?.ok === true, failed: (result.gate?.checks ?? []).filter((check) => !check.passed).map((check) => check.id) },
                    parity: result.parity ?? { ok: false, summary: "", missing: [], extra: [] },
                    notes,
                };
            }
            return {
                ok: true,
                message: "原理图已写出",
                source: result.file ?? read.file,
                outDir,
                schematicPath: result.schematicPath ?? "",
                projectPath: result.projectPath ?? "",
                designPlanPath: result.designPlanPath ?? "",
                stats: result.stats ?? { parts: 0, placed: 0, skipped: 0, blocks: 0, nets: 0, labels: 0, powerSymbols: 0 },
                skips: [...(result.skips ?? [])],
                warnings: [...result.warnings],
                gate: { ok: result.gate?.ok === true, failed: (result.gate?.checks ?? []).filter((check) => !check.passed).map((check) => check.id) },
                parity: result.parity ?? { ok: false, summary: "", missing: [], extra: [] },
                diagnostics: [...result.diagnostics],
                notes,
            };
        },
    });
}
