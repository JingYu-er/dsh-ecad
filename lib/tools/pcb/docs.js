import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join, dirname, resolve } from "node:path";
import { findLatestKicadBuild, planEcadWorkspace } from "../../engine/ecad/workspace.js";
import { resolveProjectDir } from "../project-dir.js";
import { applyQuotes, buildBomFromParts, readBom, renderBomCsv, renderBomMarkdown } from "../../engine/ecad/bom.js";
import { findRootSchematic, readSchematic } from "../../engine/schematic/model.js";
import { ensurePrices, priceCachePath, readPriceCache } from "../../engine/datasheet/price.js";
import { checkNetGate } from "../../engine/ecad/netgate.js";
import { collectBriefFacts, renderBrief, renderMrd, renderPrd, writeBriefs } from "../../engine/ecad/brief.js";
import { PCB_BOM_TOOL, PCB_BRIEF_TOOL, PCB_NETGATE_TOOL } from "./names.js";
export function registerPcbBom(ctx) {
    const bomOutput = {
        type: "object",
        additionalProperties: false,
        properties: {
            ok: { type: "boolean" },
            error: { type: "string" },
            circuitFile: { type: "string" },
            savedTo: { type: "string" },
            lines: { type: "number" },
            componentCount: { type: "number" },
            priced: { type: "number" },
            pricedComponents: { type: "number" },
            partsUsd: { type: "number" },
            missingLcsc: { type: "number" },
            notes: { type: "array", items: { type: "string" } },
        },
        required: ["ok", "error", "circuitFile", "savedTo", "lines", "componentCount", "priced", "pricedComponents", "partsUsd", "missingLcsc", "notes"],
    };
    const bomTool = {
        name: PCB_BOM_TOOL,
        description: "出 BOM 与元件成本：优先读 circuit.json（按「主选编号 + 值 + 封装」分组），没有它时改读原理图（位号/值/封装照列，立创编号没有、价格留空，备注里写明来源）。列位号、数量、立创编号、替代料、单价与小计。价格默认只读本地缓存；prices=true 才联网去立创取（每个编号约 0.8 s，会限流）。format=csv 出嘉立创贴片 BOM 列，给 saveAs 落盘。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                projectDir: { type: "string", description: "工程根目录；缺省为当前调试会话的工程。" },
                format: { type: "string", enum: ["markdown", "csv"], description: "输出格式：markdown（默认，带表格）或 csv（嘉立创贴片 BOM 列）。" },
                prices: { type: "boolean", description: "是否联网补价格；默认 false，只用本地缓存。" },
                saveAs: { type: "string", description: "把表格写到这个路径（相对工程根）；不传只回摘要。" },
            },
            required: [],
        },
        output: {
            schema: bomOutput,
            render: (_args, value) => {
                const result = value;
                if (!result.ok)
                    return [{ type: "text", text: "BOM 生成失败：" + result.error }];
                const lines = [];
                lines.push("BOM：" + String(result.lines) + " 行 / " + String(result.componentCount) + " 个元件 · 元件成本 $" + result.partsUsd.toFixed(4));
                lines.push("有价 " + String(result.priced) + "/" + String(result.lines) + " 行（覆盖 " + String(result.pricedComponents) + " 个元件）" + (result.missingLcsc > 0 ? " · " + String(result.missingLcsc) + " 行没有立创编号" : ""));
                if (result.savedTo !== "")
                    lines.push("已保存：" + result.savedTo);
                for (const note of result.notes)
                    lines.push("说明：" + note);
                return [{ type: "text", text: lines.join("\n") }];
            },
        },
        timeoutMs: 120_000,
        isConcurrencySafe: () => true,
        execute: async (args, exec) => {
            const empty = { ok: false, error: "", circuitFile: "", savedTo: "", lines: 0, componentCount: 0, priced: 0, pricedComponents: 0, partsUsd: 0, missingLcsc: 0, notes: [] };
            const resolved = await resolveProjectDir(ctx, args.projectDir, exec);
            if (resolved.projectDir === "")
                return { ...empty, error: "projectDir 不能为空：从工具栏「工程」下拉里选一个，或先打开调试会话" };
            const workspace = planEcadWorkspace(resolved.projectDir, join(resolved.projectDir, "hardware"));
            const latest = findLatestKicadBuild(workspace);
            if (!latest.ok || latest.kicadDir === "")
                return { ...empty, error: latest.ok ? "还没有构建产物：先跑一次 ecad_build" : latest.error };
            let circuitFile = join(dirname(latest.kicadDir), "circuit.json");
            let base = readBom(circuitFile);
            if (!base.ok) {
                // 没有 circuit.json（没跑 tscircuit）：改读原理图。位号/值/封装图纸里有，立创编号没有，价格列留空。
                const schematicFile = findRootSchematic(latest.kicadDir) ?? findRootSchematic(dirname(latest.kicadDir)) ?? "";
                if (schematicFile === "")
                    return { ...empty, circuitFile, error: base.error + "；也没找到可读的原理图" };
                try {
                    const read = readSchematic(schematicFile);
                    const parts = read.report.components
                        .filter((component) => !component.dnp)
                        .map((component) => ({ ref: component.ref, value: component.value, footprint: component.footprint }));
                    if (parts.length === 0)
                        return { ...empty, circuitFile, error: base.error + "；原理图里也没读到元件（" + schematicFile + "）" };
                    base = buildBomFromParts(parts, schematicFile, "BOM 来自原理图 " + basename(schematicFile) + "：立创编号不在图纸里，价格列留空（可按位号补编号后查价）");
                    circuitFile = schematicFile;
                }
                catch (error) {
                    const reason = error instanceof Error ? error.message : String(error);
                    return { ...empty, circuitFile, error: base.error + "；读原理图也失败：" + reason };
                }
            }
            let quotes = readPriceCache(priceCachePath()).quotes;
            const notes = [];
            if (args.prices === true) {
                const lookup = await ensurePrices(base.lines.map((line) => line.lcsc).filter((code) => code !== ""));
                quotes = lookup.quotes;
                if (lookup.fetched.length > 0)
                    notes.push("这次联网取到 " + String(lookup.fetched.length) + " 个编号的报价");
                if (lookup.failed.length > 0)
                    notes.push("没取到报价：" + lookup.failed.slice(0, 6).join("、"));
            }
            const report = applyQuotes(base, quotes);
            let savedTo = "";
            if (typeof args.saveAs === "string" && args.saveAs !== "") {
                savedTo = resolve(resolved.projectDir, args.saveAs);
                mkdirSync(dirname(savedTo), { recursive: true });
                const text = (args.format === "csv" ? renderBomCsv(report) : renderBomMarkdown(report));
                writeFileSync(savedTo, text, "utf8");
            }
            return {
                ok: true,
                error: "",
                circuitFile,
                savedTo,
                lines: report.lines.length,
                componentCount: report.componentCount,
                priced: report.priced,
                pricedComponents: report.pricedComponents,
                partsUsd: report.partsUsd,
                missingLcsc: report.missingLcsc,
                notes: report.notes.concat(notes),
            };
        },
    };
    ctx.tools.register(bomTool);
}
export function registerPcbBrief(ctx) {
    const briefOutput = {
        type: "object",
        additionalProperties: false,
        properties: {
            ok: { type: "boolean" },
            error: { type: "string" },
            projectDir: { type: "string" },
            written: { type: "array", items: { type: "string" } },
            skipped: { type: "array", items: { type: "string" } },
            mcu: { type: "string" },
            clocks: { type: "string" },
            peripherals: { type: "array", items: { type: "string" } },
            board: { type: "string" },
            bom: { type: "string" },
            markdown: { type: "string" },
            notes: { type: "array", items: { type: "string" } },
        },
        required: ["ok", "error", "projectDir", "written", "skipped", "mcu", "clocks", "peripherals", "board", "bom", "markdown", "notes"],
    };
    const briefTool = {
        name: PCB_BRIEF_TOOL,
        description: "生成需求与设计说明的三段式骨架：docs/01-MRD.md（为什么做）、02-hardware-PRD.md（电气指标）、03-design-brief.md（按什么做）。主控、时钟、外设、引脚、板尺寸、元件成本从工程里自动填，需求与验收标准留「待定」不替人编。已有文件默认不覆盖，force 才重写。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                projectDir: { type: "string", description: "工程根目录；缺省为当前调试会话的工程。" },
                write: { type: "boolean", description: "true 才把三份文件写进 <工程>/docs；默认只回内容摘要与 Markdown 预览。" },
                force: { type: "boolean", description: "已有文档也重写；默认 false，保留人的修改。" },
                format: { type: "string", enum: ["mrd", "prd", "brief"], description: "只预览其中一份；默认三份摘要。" },
            },
            required: [],
        },
        output: {
            schema: briefOutput,
            render: (_args, value) => {
                const result = value;
                if (!result.ok)
                    return [{ type: "text", text: "生成文档失败：" + result.error }];
                const lines = [];
                lines.push("需求文档骨架：主控 " + result.mcu + " · 时钟 " + result.clocks);
                lines.push("板子：" + result.board + " · 元件：" + result.bom);
                for (const file of result.written)
                    lines.push("已写：" + file);
                for (const file of result.skipped)
                    lines.push("保留原文件：" + file);
                for (const note of result.notes)
                    lines.push("说明：" + note);
                if (result.markdown !== "")
                    lines.push("", result.markdown);
                return [{ type: "text", text: lines.join("\n") }];
            },
        },
        timeoutMs: 30_000,
        isConcurrencySafe: () => true,
        execute: async (args, exec) => {
            const empty = { ok: false, error: "", projectDir: "", written: [], skipped: [], mcu: "", clocks: "", peripherals: [], board: "", bom: "", markdown: "", notes: [] };
            const resolved = await resolveProjectDir(ctx, args.projectDir, exec);
            if (resolved.projectDir === "")
                return { ...empty, error: "projectDir 不能为空：从工具栏「工程」下拉里选一个，或先打开调试会话" };
            const facts = collectBriefFacts(resolved.projectDir);
            if (!facts.ok)
                return { ...empty, projectDir: resolved.projectDir, error: facts.error };
            let written = [];
            let skipped = [];
            if (args.write === true) {
                const result = writeBriefs(resolved.projectDir, facts, args.force === true);
                if (!result.ok)
                    return { ...empty, projectDir: resolved.projectDir, error: result.error };
                written = [...result.written];
                skipped = [...result.skipped];
            }
            let markdown = "";
            if (args.format === "mrd")
                markdown = renderMrd(facts);
            else if (args.format === "prd")
                markdown = renderPrd(facts);
            else if (args.format === "brief")
                markdown = renderBrief(facts);
            const board = facts.board === null ? "还没有构建产物" : String(facts.board.widthMm) + " × " + String(facts.board.heightMm) + " mm，" + String(facts.board.layers) + " 层";
            const bom = facts.bom === null ? "还没有 BOM" : String(facts.bom.componentCount) + " 元件 / " + String(facts.bom.lines) + " 行，$" + facts.bom.partsUsd.toFixed(4);
            return {
                ok: true,
                error: "",
                projectDir: facts.projectDir,
                written,
                skipped,
                mcu: facts.mcu.cpn === "" ? "未读到" : facts.mcu.cpn + "（" + facts.mcu.packageName + "）",
                clocks: facts.clocks.sysclkHz === null ? "未知" : String(Math.round((facts.clocks.sysclkHz / 1_000_000) * 10) / 10) + " MHz（APB1 " + (facts.clocks.apb1Hz === null ? "?" : String(Math.round((facts.clocks.apb1Hz / 1_000_000) * 10) / 10)) + " / APB2 " + (facts.clocks.apb2Hz === null ? "?" : String(Math.round((facts.clocks.apb2Hz / 1_000_000) * 10) / 10)) + "）",
                peripherals: [...facts.peripherals],
                board,
                bom,
                markdown,
                notes: [...facts.notes],
            };
        },
    };
    ctx.tools.register(briefTool);
}
export function registerPcbNetgate(ctx) {
    const netgateOutput = {
        type: "object",
        additionalProperties: false,
        properties: {
            ok: { type: "boolean" },
            error: { type: "string" },
            state: { type: "string" },
            staleSeconds: { type: "number" },
            schematicFile: { type: "string" },
            pcbFile: { type: "string" },
            schematicComponents: { type: "number" },
            pcbFootprints: { type: "number" },
            compared: { type: "number" },
            matched: { type: "number" },
            split: { type: "number" },
            nameMismatches: { type: "number" },
            missingPads: { type: "number" },
            hand: {
                type: "object",
                additionalProperties: false,
                properties: {
                    file: { type: "string" },
                    exists: { type: "boolean" },
                    partsOnlyInHand: { type: "array", items: { type: "string" } },
                    partsOnlyInBuild: { type: "array", items: { type: "string" } },
                    pinsChanged: { type: "array", items: { type: "string" } },
                },
                required: ["file", "exists", "partsOnlyInHand", "partsOnlyInBuild", "pinsChanged"],
            },
            findings: {
                type: "array",
                items: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                        id: { type: "string" },
                        severity: { type: "string" },
                        message: { type: "string" },
                        fix: { type: "string" },
                    },
                    required: ["id", "severity", "message", "fix"],
                },
            },
            notes: { type: "array", items: { type: "string" } },
        },
        required: ["ok", "error", "state", "staleSeconds", "schematicFile", "pcbFile", "schematicComponents", "pcbFootprints", "compared", "matched", "split", "nameMismatches", "missingPads", "hand", "findings", "notes"],
    };
    const netgateTool = {
        name: PCB_NETGATE_TOOL,
        description: "网表与板子的一致性门禁：对账原理图与 PCB 的网络连通性，并判断板子是不是比图纸旧（改完原理图没更新 PCB 最常见）。一次性对账用 ecad_sch_check；这里是「当前是否同步」的结论与修法。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                projectDir: { type: "string", description: "工程根目录；缺省为当前调试会话的工程。" },
                boardFile: { type: "string", description: "直接指定 .kicad_pcb（需与 schematicFile 同时给）。" },
                schematicFile: { type: "string", description: "直接指定 .kicad_sch（需与 boardFile 同时给）。" },
            },
            required: [],
        },
        output: {
            schema: netgateOutput,
            render: (_args, value) => {
                const report = value;
                if (!report.ok)
                    return [{ type: "text", text: "一致性门禁没跑起来：" + report.error }];
                const lines = [];
                lines.push("一致性：" + String(report.state) + " · " + String(report.compared) + " 条网络对上 " + String(report.matched) + " 条 · 元件 " + String(report.schematicComponents) + "/" + String(report.pcbFootprints));
                if (report.hand.exists) {
                    const handParts = report.hand.partsOnlyInHand.length;
                    lines.push("手绘层：多 " + String(handParts) + " 个元件 · " + String(report.hand.pinsChanged.length) + " 个引脚网络不同");
                }
                else {
                    lines.push("手绘层：没有");
                }
                for (const finding of report.findings) {
                    lines.push("[" + finding.severity + "] " + finding.message + " → " + finding.fix);
                }
                if (report.findings.length === 0)
                    lines.push("图纸与板子一致，没有需要处理的。");
                for (const note of report.notes)
                    lines.push("说明：" + note);
                return [{ type: "text", text: lines.join("\n") }];
            },
        },
        timeoutMs: 60_000,
        isConcurrencySafe: () => true,
        execute: async (args, exec) => {
            const empty = { ok: false, error: "", state: "unknown", staleSeconds: 0, schematicFile: "", pcbFile: "", schematicComponents: 0, pcbFootprints: 0, compared: 0, matched: 0, split: 0, nameMismatches: 0, missingPads: 0, findings: [], notes: [] };
            const resolved = await resolveProjectDir(ctx, args.projectDir, exec);
            if (resolved.projectDir === "")
                return { ...empty, error: "projectDir 不能为空：从工具栏「工程」下拉里选一个，或先打开调试会话" };
            const explicit = typeof args.boardFile === "string" && args.boardFile !== "" && typeof args.schematicFile === "string" && args.schematicFile !== ""
                ? { pcbFile: resolve(resolved.projectDir, args.boardFile), schematicFile: resolve(resolved.projectDir, args.schematicFile) }
                : {};
            const report = checkNetGate(resolved.projectDir, explicit);
            return {
                ok: report.ok,
                error: report.error,
                state: report.state,
                staleSeconds: report.staleSeconds,
                schematicFile: report.schematicFile,
                pcbFile: report.pcbFile,
                schematicComponents: report.schematicComponents,
                pcbFootprints: report.pcbFootprints,
                compared: report.compared,
                matched: report.matched,
                split: report.split,
                nameMismatches: report.nameMismatches,
                missingPads: report.missingPads,
                hand: {
                    file: report.hand.file,
                    exists: report.hand.exists,
                    partsOnlyInHand: [...report.hand.partsOnlyInHand],
                    partsOnlyInBuild: [...report.hand.partsOnlyInBuild],
                    pinsChanged: [...report.hand.pinsChanged],
                },
                findings: report.findings.map((finding) => ({ id: finding.id, severity: finding.severity, message: finding.message, fix: finding.fix })),
                notes: [...report.notes],
            };
        },
    };
    ctx.tools.register(netgateTool);
}
