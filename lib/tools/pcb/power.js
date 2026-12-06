import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { findLatestKicadBuild, planEcadWorkspace } from "../../engine/ecad/workspace.js";
import { readCircuitNetlist } from "../../engine/ecad/pcb/netlist.js";
import { resolveProjectDir } from "../project-dir.js";
import { resolveProjectLayout } from "../../engine/project-layout.js";
import { readMech, writeMechDxf } from "../../engine/ecad/pcb/mech.js";
import { analyzeStackup, DEFAULT_TARGETS } from "../../engine/ecad/pcb/stackup.js";
import { readImpedancePlan } from "../../engine/ecad/pcb/impedance.js";
import { analyzeEmc } from "../../engine/ecad/pcb/emc.js";
import { readEmcDeep } from "../../engine/ecad/pcb/emc-deep.js";
import { compareCandidates } from "../../engine/ecad/pcb/candidates.js";
import { analyzePowerBudget } from "../../engine/ecad/pcb/power.js";
import { PCB_STACKUP_TOOL, PCB_IMPEDANCE_TOOL, PCB_POWER_TOOL, PCB_EMC_TOOL, PCB_MECH_TOOL, PCB_CANDIDATES_TOOL } from "./names.js";
export function registerPcbStackup(ctx) {
    const stackupOutput = {
        type: "object",
        additionalProperties: false,
        properties: {
            ok: { type: "boolean" },
            error: { type: "string" },
            boardFile: { type: "string" },
            copperLayers: { type: "number" },
            preset: { type: "string" },
            traceWidths: { type: "array", items: { type: "number" } },
            suggestions: {
                type: "array",
                items: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                        kind: { type: "string" },
                        targetOhm: { type: "number" },
                        widthMm: { type: "number" },
                        spacingMm: { type: "number" },
                        achievedOhm: { type: "number" },
                    },
                    required: ["kind", "targetOhm", "widthMm", "spacingMm", "achievedOhm"],
                },
            },
            notes: { type: "array", items: { type: "string" } },
        },
        required: ["ok", "error", "boardFile", "copperLayers", "preset", "traceWidths", "suggestions", "notes"],
    };
    const stackupTool = {
        name: PCB_STACKUP_TOOL,
        description: "算叠层与阻抗：板子没有叠层定义时按层数取嘉立创常规叠层（2 层 1.6 mm / 4 层 1.6 mm），给 50 Ω 单端、90/100 Ω 差分的线宽，并列出板上实际用到的线宽。工程估算（±10%），要卡准阻抗得让板厂做阻抗报告。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                projectDir: { type: "string", description: "工程根目录；缺省为当前调试会话的工程。" },
                boardFile: { type: "string", description: "指定 .kicad_pcb；缺省取最近一次构建的板子。" },
                spacingMm: { type: "number", description: "差分对的间距（mm），默认 0.2。" },
            },
            required: [],
        },
        output: {
            schema: stackupOutput,
            render: (_args, value) => {
                const result = value;
                if (!result.ok)
                    return [{ type: "text", text: "叠层分析失败：" + result.error }];
                const lines = [];
                lines.push("叠层：" + result.preset + " · " + String(result.copperLayers) + " 层铜");
                const names = { microstrip: "微带线", stripline: "带状线", "differential-microstrip": "差分微带", "differential-stripline": "差分带状线" };
                for (const item of result.suggestions) {
                    lines.push((names[item.kind] ?? item.kind) + " " + String(item.targetOhm) + " Ω → 线宽 " + String(item.widthMm) + " mm" + (item.kind.startsWith("differential") ? "（间距 " + String(item.spacingMm) + " mm）" : "") + "，实际 " + String(item.achievedOhm) + " Ω");
                }
                if (result.traceWidths.length > 0)
                    lines.push("板上现有线宽：" + result.traceWidths.map((w) => String(w) + " mm").join("、"));
                for (const note of result.notes)
                    lines.push("说明：" + note);
                return [{ type: "text", text: lines.join("\n") }];
            },
        },
        timeoutMs: 30_000,
        isConcurrencySafe: () => true,
        execute: async (args, exec) => {
            const empty = { ok: false, error: "", boardFile: "", copperLayers: 0, preset: "", traceWidths: [], suggestions: [], notes: [] };
            const resolved = await resolveProjectDir(ctx, args.projectDir, exec);
            if (resolved.projectDir === "")
                return { ...empty, error: "projectDir 不能为空：从工具栏「工程」下拉里选一个，或先打开调试会话" };
            let boardFile = "";
            if (typeof args.boardFile === "string" && args.boardFile !== "") {
                boardFile = resolve(resolved.projectDir, args.boardFile);
            }
            else {
                const workspace = planEcadWorkspace(resolved.projectDir, join(resolved.projectDir, "hardware"));
                const latest = findLatestKicadBuild(workspace);
                if (!latest.ok || latest.pcbFile === "")
                    return { ...empty, error: latest.ok ? "还没有构建产物：先跑一次 ecad_build" : latest.error };
                boardFile = latest.pcbFile;
            }
            if (!existsSync(boardFile))
                return { ...empty, boardFile, error: "找不到板子文件：" + boardFile };
            const spacingMm = typeof args.spacingMm === "number" && args.spacingMm > 0 ? args.spacingMm : 0.2;
            const analysis = analyzeStackup(readFileSync(boardFile, "utf8"), boardFile, spacingMm, DEFAULT_TARGETS);
            if (!analysis.ok)
                return { ...empty, boardFile, error: analysis.error };
            return {
                ok: true,
                error: "",
                boardFile: analysis.boardFile,
                copperLayers: analysis.copperLayers,
                preset: analysis.preset.label,
                traceWidths: [...analysis.traceWidths],
                suggestions: analysis.suggestions.map((item) => ({ ...item })),
                notes: [...analysis.notes],
            };
        },
    };
    ctx.tools.register(stackupTool);
}
export function registerPcbImpedance(ctx) {
    const impedanceOutput = {
        type: "object",
        additionalProperties: false,
        properties: {
            ok: { type: "boolean" },
            error: { type: "string" },
            boardFile: { type: "string" },
            rulesFile: { type: "string" },
            copperLayers: { type: "number" },
            preset: { type: "string" },
            written: { type: "boolean" },
            rules: { type: "array", items: { type: "string" } },
            suggestions: {
                type: "array",
                items: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                        kind: { type: "string" },
                        targetOhm: { type: "number" },
                        widthMm: { type: "number" },
                        spacingMm: { type: "number" },
                        achievedOhm: { type: "number" },
                        nets: { type: "array", items: { type: "string" } },
                    },
                    required: ["kind", "targetOhm", "widthMm", "spacingMm", "achievedOhm", "nets"],
                },
            },
            notes: { type: "array", items: { type: "string" } },
        },
        required: ["ok", "error", "boardFile", "rulesFile", "copperLayers", "preset", "written", "rules", "suggestions", "notes"],
    };
    const impedanceTool = {
        name: PCB_IMPEDANCE_TOOL,
        description: "把阻抗目标写回 KiCad 的设计规则：按叠层算出 50 Ω 单端与 90 Ω 差分该用的线宽与间距，写成 .kicad_dru 里的自定义规则（只作用于点名的网络）。KiCad 的 DRC 没有阻抗约束，写入的是可执行的线宽与间距，阻抗本身要板厂打样验证。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                projectDir: { type: "string", description: "工程根目录；缺省为当前调试会话的工程。" },
                boardFile: { type: "string", description: "指定 .kicad_pcb；缺省取最近一次构建的板子。" },
                nets: { type: "array", items: { type: "string" }, description: "单端 50 Ω 的目标网络名；不给就不写单端规则。" },
                spacingMm: { type: "number", description: "差分对的间距（mm），默认 0.2。" },
                write: { type: "boolean", description: "true 才写进 <工程>.kicad_dru；默认只回规则文本。" },
            },
            required: [],
        },
        output: {
            schema: impedanceOutput,
            render: (_args, value) => {
                const result = value;
                if (!result.ok)
                    return [{ type: "text", text: "阻抗规则失败：" + result.error }];
                const lines = [];
                lines.push("阻抗规则：" + String(result.copperLayers) + " 层 · " + result.preset);
                for (const item of result.suggestions) {
                    const nets = item.nets.join("、");
                    lines.push((item.kind.indexOf("differential") === 0 ? "差分 " : "单端 ") + String(item.targetOhm) + " Ω → 线宽 " + String(item.widthMm) + " mm" + (item.kind.indexOf("differential") === 0 ? "、间距 " + String(item.spacingMm) + " mm" : "") + "（" + nets + "）");
                }
                if (result.rules.length === 0)
                    lines.push("没有可写的规则：单端网络要点名，差分对要从板子里认出来。");
                lines.push(result.written ? "已写入：" + result.rulesFile : "只生成文本（write:false）：写盘请在参数里给 write:true。");
                for (const note of result.notes)
                    lines.push("说明：" + note);
                return [{ type: "text", text: lines.join("\n") }];
            },
        },
        timeoutMs: 30_000,
        isConcurrencySafe: () => true,
        execute: async (args, exec) => {
            const empty = { ok: false, error: "", boardFile: "", rulesFile: "", copperLayers: 0, preset: "", written: false, rules: [], suggestions: [], notes: [] };
            const resolved = await resolveProjectDir(ctx, args.projectDir, exec);
            if (resolved.projectDir === "")
                return { ...empty, error: "projectDir 不能为空：从工具栏「工程」下拉里选一个，或先打开调试会话" };
            let boardFile = "";
            if (typeof args.boardFile === "string" && args.boardFile !== "") {
                boardFile = resolve(resolved.projectDir, args.boardFile);
            }
            else {
                const workspace = planEcadWorkspace(resolved.projectDir, join(resolved.projectDir, "hardware"));
                const latest = findLatestKicadBuild(workspace);
                if (!latest.ok || latest.pcbFile === "")
                    return { ...empty, error: latest.ok ? "还没有构建产物：先跑一次 ecad_build" : latest.error };
                boardFile = latest.pcbFile;
            }
            if (!existsSync(boardFile))
                return { ...empty, boardFile, error: "找不到板子文件：" + boardFile };
            const singles = Array.isArray(args.nets) ? args.nets.filter((name) => typeof name === "string" && name.trim() !== "") : [];
            const plan = readImpedancePlan(dirname(boardFile), boardFile, {
                singles,
                spacingMm: typeof args.spacingMm === "number" ? args.spacingMm : undefined,
                write: args.write === true,
            });
            if (!plan.ok)
                return { ...empty, boardFile, rulesFile: plan.rulesFile, error: plan.error };
            return {
                ok: true,
                error: "",
                boardFile: plan.boardFile,
                rulesFile: plan.rulesFile,
                copperLayers: plan.copperLayers,
                preset: plan.presetLabel,
                written: plan.written,
                rules: [...plan.rules],
                suggestions: plan.suggestions.map((item) => ({ ...item, nets: [...item.nets] })),
                notes: [...plan.notes],
            };
        },
    };
    ctx.tools.register(impedanceTool);
}
export function registerPcbPower(ctx) {
    const powerOutput = {
        type: "object",
        additionalProperties: false,
        properties: {
            ok: { type: "boolean" },
            error: { type: "string" },
            boardFile: { type: "string" },
            rails: {
                type: "array",
                items: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                        net: { type: "string" },
                        voltageV: { type: "number" },
                        currentA: { type: "number" },
                        assumed: { type: "boolean" },
                        known: { type: "boolean" },
                        refs: { type: "array", items: { type: "string" } },
                        minTrackMm: { type: "number" },
                        requiredMm: { type: "number" },
                        ok: { type: "boolean" },
                    },
                    required: ["net", "voltageV", "currentA", "assumed", "known", "refs", "minTrackMm", "requiredMm", "ok"],
                },
            },
            totalA: { type: "number" },
            totalW: { type: "number" },
            estimatedA: { type: "number" },
            estimatedW: { type: "number" },
            inputA: { type: "number" },
            inputV: { type: "number" },
            efficiency: { type: "number" },
            unfilled: { type: "number" },
            notes: { type: "array", items: { type: "string" } },
        },
        required: ["ok", "error", "boardFile", "rails", "totalA", "totalW", "estimatedA", "estimatedW", "inputA", "inputV", "efficiency", "unfilled", "notes"],
    };
    const powerTool = {
        name: PCB_POWER_TOOL,
        description: "算电源树电流预算：列出板上每个电源网络（电压从名字认、电流按你填的算）、挂着的元件、最窄走线与按 IPC-2221 需要的宽度，合计功率与输入电流。只合计你填的电流；按名字估的另计，不当需求。器件 IDD 请用 ecad_pdf_read 的 table 模式从手册抽出来再填 currents。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                projectDir: { type: "string", description: "工程根目录；缺省为当前调试会话的工程。" },
                boardFile: { type: "string", description: "指定 .kicad_pcb；缺省取最近一次构建的板子。" },
                currents: {
                    type: "array",
                    description: "每个网络填电流（A），例如 [{ net: \"V3V3\", currentA: 0.25 }]。",
                    items: {
                        type: "object",
                        additionalProperties: false,
                        properties: { net: { type: "string" }, currentA: { type: "number" } },
                        required: ["net", "currentA"],
                    },
                },
                voltages: {
                    type: "array",
                    description: "覆盖从网络名认出的电压（V），例如 [{ net: \"VBAT_SW\", voltageV: 3.7 }]。",
                    items: {
                        type: "object",
                        additionalProperties: false,
                        properties: { net: { type: "string" }, voltageV: { type: "number" } },
                        required: ["net", "voltageV"],
                    },
                },
                inputV: { type: "number", description: "输入电压（折算输入电流用）；不给取最高电源轨。" },
                efficiency: { type: "number", description: "电源效率，DC-DC 约 0.85；LDO 传 1。" },
            },
            required: [],
        },
        output: {
            schema: powerOutput,
            render: (_args, value) => {
                const result = value;
                if (!result.ok)
                    return [{ type: "text", text: "电源预算失败：" + result.error }];
                const lines = [];
                for (const rail of result.rails) {
                    const current = !rail.known ? "电流未填" : rail.assumed ? "≈" + String(rail.currentA) + " A（估算）" : String(rail.currentA) + " A";
                    const verdict = !rail.known ? "待定" : rail.ok ? "够" : "偏窄";
                    const voltage = rail.voltageV > 0 ? String(rail.voltageV) + " V" : "电压未知";
                    lines.push(rail.net + " · " + voltage + " · " + current + " · 最窄 " + String(rail.minTrackMm) + " mm / 需 " + String(rail.requiredMm) + " mm（" + verdict + "）" + (rail.refs.length > 0 ? " · " + String(rail.refs.length) + " 个元件" : ""));
                }
                lines.push("预算合计：" + String(result.totalA) + " A / " + String(result.totalW) + " W" + (result.estimatedA > 0 ? "；另有估算 " + String(result.estimatedA) + " A / " + String(result.estimatedW) + " W 不计入" : ""));
                if (result.inputA > 0)
                    lines.push("输入：" + String(result.inputV) + " V 下约 " + String(result.inputA) + " A");
                for (const note of result.notes)
                    lines.push("说明：" + note);
                return [{ type: "text", text: lines.join("\n") }];
            },
        },
        timeoutMs: 30_000,
        isConcurrencySafe: () => true,
        execute: async (args, exec) => {
            const empty = { ok: false, error: "", boardFile: "", rails: [], totalA: 0, totalW: 0, estimatedA: 0, estimatedW: 0, inputA: 0, inputV: 0, efficiency: 0, unfilled: 0, notes: [] };
            const resolved = await resolveProjectDir(ctx, args.projectDir, exec);
            if (resolved.projectDir === "")
                return { ...empty, error: "projectDir 不能为空：从工具栏「工程」下拉里选一个，或先打开调试会话" };
            let boardFile = "";
            let kicadDir = "";
            if (typeof args.boardFile === "string" && args.boardFile !== "") {
                boardFile = resolve(resolved.projectDir, args.boardFile);
            }
            else {
                const workspace = planEcadWorkspace(resolved.projectDir, join(resolved.projectDir, "hardware"));
                const latest = findLatestKicadBuild(workspace);
                if (!latest.ok || latest.pcbFile === "")
                    return { ...empty, error: latest.ok ? "还没有构建产物：先跑一次 ecad_build" : latest.error };
                boardFile = latest.pcbFile;
                kicadDir = latest.kicadDir;
            }
            if (!existsSync(boardFile))
                return { ...empty, boardFile, error: "找不到板子文件：" + boardFile };
            let netlist = null;
            if (kicadDir !== "") {
                const circuitFile = join(dirname(kicadDir), "circuit.json");
                if (existsSync(circuitFile)) {
                    try {
                        netlist = readCircuitNetlist(readFileSync(circuitFile, "utf8"));
                    }
                    catch {
                        netlist = null;
                    }
                }
            }
            const currents = {};
            for (const item of args.currents ?? [])
                if (item.net !== "" && Number.isFinite(item.currentA))
                    currents[item.net] = item.currentA;
            const voltages = {};
            for (const item of args.voltages ?? [])
                if (item.net !== "" && Number.isFinite(item.voltageV))
                    voltages[item.net] = item.voltageV;
            const budget = analyzePowerBudget(readFileSync(boardFile, "utf8"), boardFile, netlist, {
                currents,
                voltages,
                inputV: args.inputV,
                efficiency: args.efficiency,
            });
            if (!budget.ok)
                return { ...empty, boardFile, error: budget.error };
            // 预算口径只有 power.ts 一份；原先这里再跑一遍粗算属重复实现，已删除。
            return {
                ok: true,
                error: "",
                boardFile: budget.boardFile,
                rails: budget.rails.map((rail) => ({ ...rail, voltageV: rail.voltageV ?? 0, currentA: rail.currentA ?? 0, known: rail.currentA !== null, ok: rail.ok === true })),
                totalA: budget.totalA,
                totalW: budget.totalW,
                estimatedA: budget.estimatedA,
                estimatedW: budget.estimatedW,
                inputA: budget.inputA,
                inputV: budget.inputV,
                efficiency: budget.efficiency,
                unfilled: budget.unfilled,
                notes: budget.notes,
            };
        },
    };
    ctx.tools.register(powerTool);
}
export function registerPcbEmc(ctx) {
    const emcOutput = {
        type: "object",
        additionalProperties: false,
        properties: {
            ok: { type: "boolean" },
            error: { type: "string" },
            boardFile: { type: "string" },
            copperLayers: { type: "number" },
            nets: { type: "number" },
            zonesByLayer: { type: "object", additionalProperties: true, description: "每层各几块铺铜；键是层名。" },
            powerTraces: {
                type: "array",
                items: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                        net: { type: "string" },
                        widthMm: { type: "number" },
                        requiredMm: { type: "number" },
                        currentA: { type: "number" },
                        ok: { type: "boolean" },
                    },
                    required: ["net", "widthMm", "requiredMm", "currentA", "ok"],
                },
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
            deep: {
                type: "object",
                additionalProperties: false,
                description: "深度体检：差分对间距、回流路径覆盖、并行串扰。",
                properties: {
                    pairs: {
                        type: "array",
                        items: {
                            type: "object",
                            additionalProperties: false,
                            properties: {
                                id: { type: "string" },
                                positive: { type: "string" },
                                negative: { type: "string" },
                                minMm: { type: "number" },
                                ok: { type: "boolean" },
                                note: { type: "string" },
                            },
                            required: ["id", "positive", "negative", "minMm", "ok", "note"],
                        },
                    },
                    returnPaths: {
                        type: "array",
                        items: {
                            type: "object",
                            additionalProperties: false,
                            properties: {
                                referenceLayer: { type: "string" },
                                signalLayer: { type: "string" },
                                onPlane: { type: "number" },
                                offPlane: { type: "number" },
                                ratio: { type: "number" },
                                ok: { type: "boolean" },
                            },
                            required: ["referenceLayer", "signalLayer", "onPlane", "offPlane", "ratio", "ok"],
                        },
                    },
                    crosstalk: {
                        type: "array",
                        items: {
                            type: "object",
                            additionalProperties: false,
                            properties: {
                                aggressor: { type: "string" },
                                victim: { type: "string" },
                                parallelMm: { type: "number" },
                                gapMm: { type: "number" },
                                ok: { type: "boolean" },
                            },
                            required: ["aggressor", "victim", "parallelMm", "gapMm", "ok"],
                        },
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
                required: ["pairs", "returnPaths", "crosstalk", "findings", "notes"],
            },
        },
        required: ["ok", "error", "boardFile", "copperLayers", "nets", "zonesByLayer", "powerTraces", "findings", "notes", "deep"],
    };
    const emcTool = {
        name: PCB_EMC_TOOL,
        description: "EMC 与热的基础体检：按网络名认电源线并用 IPC-2221 算需要的线宽（外层 1 oz、温升 10 ℃），查铺铜与参考平面、换层过孔旁的地过孔。只看板子上能证实的东西，不做磁场仿真、不估结温。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                projectDir: { type: "string", description: "工程根目录；缺省为当前调试会话的工程。" },
                boardFile: { type: "string", description: "指定 .kicad_pcb；缺省取最近一次构建的板子。" },
                currentA: { type: "number", description: "电源网络按多少安培算；不给就按网络名猜（VBUS 1 A、3V3 0.5 A）。" },
                deep: { type: "boolean", description: "true 才跑差分对间距、回流路径覆盖、并行串扰的深度体检（默认 true）。" },
            },
            required: [],
        },
        output: {
            schema: emcOutput,
            render: (_args, value) => {
                const result = value;
                if (!result.ok)
                    return [{ type: "text", text: "EMC 体检失败：" + result.error }];
                const lines = [];
                const zones = Object.keys(result.zonesByLayer);
                lines.push("EMC / 热：" + String(result.copperLayers) + " 层铜 · " + String(result.nets) + " 个网络 · 铺铜 " + (zones.length === 0 ? "无" : zones.join("、")));
                for (const trace of result.powerTraces) {
                    lines.push("电源 " + trace.net + "：" + String(trace.currentA) + " A → 需要 " + String(trace.requiredMm) + " mm，实际 " + String(trace.widthMm) + " mm" + (trace.ok ? "" : "（偏窄）"));
                }
                for (const finding of result.findings)
                    lines.push((finding.severity === "warning" ? "注意：" : "提示：") + finding.message + " → " + finding.fix);
                const deep = value.deep;
                if (deep !== undefined) {
                    const pairs = deep.pairs.length === 0 ? "无" : String(deep.pairs.length) + " 对（最窄 " + String(Math.min(...deep.pairs.map((item) => item.minMm))).slice(0, 5) + " mm）";
                    const paths = deep.returnPaths.length === 0 ? "无" : deep.returnPaths.map((item) => item.signalLayer + "→" + item.referenceLayer + " 覆盖 " + String(Math.round((1 - item.ratio) * 100)) + "%").join("、");
                    lines.push("深度体检：差分对 " + pairs + " · 回流 " + paths + " · 串扰 " + (deep.crosstalk.length === 0 ? "无" : String(deep.crosstalk.length) + " 处"));
                }
                if (result.findings.length === 0)
                    lines.push("没有发现需要处理的问题。");
                for (const note of result.notes)
                    lines.push("说明：" + note);
                return [{ type: "text", text: lines.join("\n") }];
            },
        },
        timeoutMs: 30_000,
        isConcurrencySafe: () => true,
        execute: async (args, exec) => {
            const emptyDeep = { pairs: [], returnPaths: [], crosstalk: [], findings: [], notes: [] };
            const empty = { ok: false, error: "", boardFile: "", copperLayers: 0, nets: 0, zonesByLayer: {}, powerTraces: [], findings: [], notes: [], deep: emptyDeep };
            const resolved = await resolveProjectDir(ctx, args.projectDir, exec);
            if (resolved.projectDir === "")
                return { ...empty, error: "projectDir 不能为空：从工具栏「工程」下拉里选一个，或先打开调试会话" };
            let boardFile = "";
            if (typeof args.boardFile === "string" && args.boardFile !== "") {
                boardFile = resolve(resolved.projectDir, args.boardFile);
            }
            else {
                const workspace = planEcadWorkspace(resolved.projectDir, join(resolved.projectDir, "hardware"));
                const latest = findLatestKicadBuild(workspace);
                if (!latest.ok || latest.pcbFile === "")
                    return { ...empty, error: latest.ok ? "还没有构建产物：先跑一次 ecad_build" : latest.error };
                boardFile = latest.pcbFile;
            }
            if (!existsSync(boardFile))
                return { ...empty, boardFile, error: "找不到板子文件：" + boardFile };
            const override = {};
            if (typeof args.currentA === "number" && args.currentA > 0) {
                // 只覆盖「按名字能认出的电源网」，其余仍按默认值。
                for (const name of ["VBUS", "VIN", "VBAT", "VCC", "VDD", "V3V3", "3V3", "5V", "GND", "VSS"])
                    override[name] = args.currentA;
            }
            const report = analyzeEmc(readFileSync(boardFile, "utf8"), boardFile, override);
            if (!report.ok)
                return { ...empty, boardFile, error: report.error };
            const deepReport = args.deep === false ? null : readEmcDeep(boardFile, (file) => readFileSync(file, "utf8"));
            const deep = deepReport === null
                ? emptyDeep
                : {
                    pairs: deepReport.pairs.map((item) => ({ ...item })),
                    returnPaths: deepReport.returnPaths.map((item) => ({ ...item })),
                    crosstalk: deepReport.crosstalk.map((item) => ({ ...item })),
                    findings: deepReport.findings.map((item) => ({ ...item })),
                    notes: [...deepReport.notes],
                };
            return {
                ok: true,
                error: "",
                boardFile: report.boardFile,
                copperLayers: report.copperLayers,
                nets: report.nets,
                zonesByLayer: { ...report.zonesByLayer },
                powerTraces: report.powerTraces.map((item) => ({ ...item })),
                findings: [...report.findings.map((item) => ({ ...item })), ...deep.findings],
                notes: [...report.notes, ...deep.notes],
                deep,
            };
        },
    };
    ctx.tools.register(emcTool);
}
export function registerPcbMech(ctx) {
    const mechOutput = {
        type: "object",
        additionalProperties: false,
        properties: {
            ok: { type: "boolean" },
            error: { type: "string" },
            boardFile: { type: "string" },
            savedTo: { type: "string" },
            bytes: { type: "number" },
            widthMm: { type: "number" },
            heightMm: { type: "number" },
            thicknessMm: { type: "number" },
            areaCm2: { type: "number" },
            outlinePoints: { type: "number" },
            holes: { type: "number" },
            mountingHoles: { type: "number" },
            minHoleEdgeMm: { type: "number" },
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
        required: ["ok", "error", "boardFile", "savedTo", "bytes", "widthMm", "heightMm", "thicknessMm", "areaCm2", "outlinePoints", "holes", "mountingHoles", "minHoleEdgeMm", "findings", "notes"],
    };
    const mechTool = {
        name: PCB_MECH_TOOL,
        description: "出外壳与机械约束：板框尺寸、定位孔（非金属化孔）坐标与孔径、孔到板边的最小距离、面积，可选导出 DXF（R12，外形 + 定位孔）给机械软件做外壳。元件高度板子里没有，不给。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                projectDir: { type: "string", description: "工程根目录；缺省为当前调试会话的工程。" },
                boardFile: { type: "string", description: "指定 .kicad_pcb；缺省取最近一次构建的板子。" },
                export: { type: "boolean", description: "是否写出 DXF；默认 false 只出报告。" },
                saveAs: { type: "string", description: "DXF 落盘路径（相对工程根），默认 mech/board.dxf。" },
            },
            required: [],
        },
        output: {
            schema: mechOutput,
            render: (args, value) => {
                const result = value;
                if (!result.ok)
                    return [{ type: "text", text: "机械报告失败：" + result.error }];
                const lines = [
                    "板框 " + String(result.widthMm) + " × " + String(result.heightMm) + " mm · 厚 " + String(result.thicknessMm) + " mm · 面积 " + String(result.areaCm2) + " cm²",
                    "孔 " + String(result.holes) + " 个，其中定位孔 " + String(result.mountingHoles) + " 个；孔到边最小 " + String(result.minHoleEdgeMm) + " mm",
                ];
                for (const finding of result.findings)
                    lines.push((finding.severity === "warning" ? "注意：" : "提示：") + finding.message + "；" + finding.fix);
                if (result.savedTo !== "")
                    lines.push("DXF 已写到 " + result.savedTo);
                for (const note of result.notes)
                    lines.push("说明：" + note);
                return [{ type: "text", text: lines.join("\n") }];
            },
        },
        timeoutMs: 30_000,
        isConcurrencySafe: () => true,
        execute: async (args, exec) => {
            const empty = {
                ok: false,
                error: "",
                boardFile: "",
                savedTo: "",
                bytes: 0,
                widthMm: 0,
                heightMm: 0,
                thicknessMm: 0,
                areaCm2: 0,
                outlinePoints: 0,
                holes: 0,
                mountingHoles: 0,
                minHoleEdgeMm: 0,
                findings: [],
                notes: [],
            };
            const resolved = await resolveProjectDir(ctx, args.projectDir, exec);
            if (resolved.projectDir === "")
                return { ...empty, error: "projectDir 不能为空：从工具栏「工程」下拉里选一个，或先打开调试会话" };
            let boardFile = "";
            if (typeof args.boardFile === "string" && args.boardFile !== "") {
                boardFile = resolve(resolved.projectDir, args.boardFile);
            }
            else {
                const workspace = planEcadWorkspace(resolved.projectDir, join(resolved.projectDir, "hardware"));
                const latest = findLatestKicadBuild(workspace);
                if (!latest.ok || latest.pcbFile === "")
                    return { ...empty, error: latest.ok ? "还没有构建产物：先跑一次 ecad_build" : latest.error };
                boardFile = latest.pcbFile;
            }
            if (!existsSync(boardFile))
                return { ...empty, boardFile, error: "找不到板子文件：" + boardFile };
            const report = readMech(boardFile, (file) => readFileSync(file, "utf8"));
            if (!report.ok)
                return { ...empty, boardFile, error: report.error };
            let savedTo = "";
            let bytes = 0;
            if (args.export === true) {
                const target = args.saveAs !== undefined && args.saveAs !== "" ? resolve(resolved.projectDir, args.saveAs) : join(resolved.projectDir, "mech", "board.dxf");
                bytes = writeMechDxf(target, report);
                savedTo = target;
            }
            return {
                ok: true,
                error: "",
                boardFile: report.boardFile,
                savedTo,
                bytes,
                widthMm: report.widthMm,
                heightMm: report.heightMm,
                thicknessMm: report.thicknessMm,
                areaCm2: report.areaCm2,
                outlinePoints: report.outlinePoints,
                holes: report.holes.length,
                mountingHoles: report.mountingHoles,
                minHoleEdgeMm: report.minHoleEdgeMm,
                findings: report.findings.map((finding) => ({ ...finding })),
                notes: [...report.notes],
            };
        },
    };
    ctx.tools.register(mechTool);
}
export function registerPcbCandidates(ctx) {
    const candidatesOutput = {
        type: "object",
        additionalProperties: false,
        properties: {
            ok: { type: "boolean" },
            error: { type: "string" },
            baselineFile: { type: "string" },
            reportFile: { type: "string" },
            rows: {
                type: "array",
                items: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                        label: { type: "string" },
                        file: { type: "string" },
                        verdict: { type: "string" },
                        score: { type: "number" },
                        addedSegments: { type: "number" },
                        removedSegments: { type: "number" },
                        addedMm: { type: "number" },
                        removedMm: { type: "number" },
                        gaps: { type: "number" },
                        acuteAngles: { type: "number" },
                        busUneven: { type: "number" },
                    },
                    required: [
                        "label",
                        "file",
                        "verdict",
                        "score",
                        "addedSegments",
                        "removedSegments",
                        "addedMm",
                        "removedMm",
                        "gaps",
                        "acuteAngles",
                        "busUneven",
                    ],
                },
            },
            notes: { type: "array", items: { type: "string" } },
        },
        required: ["ok", "error", "baselineFile", "reportFile", "rows", "notes"],
    };
    const candidatesTool = {
        name: PCB_CANDIDATES_TOOL,
        description: "候选比较：给一个基线与若干候选板，列出真实几何改变与判据增减（缺口/锐角/阶梯/斜拉/总线不等距），写一份可粘进记录的 Markdown。只读，不改板子。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                projectDir: { type: "string", description: "工程根目录；缺省为当前调试会话的工程。" },
                baselineFile: { type: "string", description: "基线板子（相对工程目录或绝对路径）。" },
                candidates: {
                    type: "array",
                    items: { type: "string" },
                    description: "候选板子，按顺序比较；至少一个。",
                },
            },
            required: ["baselineFile", "candidates"],
        },
        output: {
            schema: candidatesOutput,
            render: (_args, value) => {
                const result = value;
                const rows = result.rows;
                const lines = [];
                lines.push("候选比较（基线 " + String(result.baselineFile) + "）");
                for (const row of rows) {
                    lines.push("- " + row.label + "：" + row.verdict + "（加权 " + (row.score > 0 ? "+" : "") + String(row.score) +
                        "），+" + String(row.addedSegments) + " / -" + String(row.removedSegments) +
                        " 段，缺口 " + String(row.gaps) + "、锐角 " + String(row.acuteAngles));
                }
                lines.push("记录文件：" + String(result.reportFile));
                return [{ type: "text", text: lines.join("\n") }];
            },
        },
        timeoutMs: 120_000,
        isConcurrencySafe: () => true,
        execute: async (args, exec) => {
            const empty = { ok: false, error: "", baselineFile: "", reportFile: "", rows: [], notes: [] };
            const resolved = await resolveProjectDir(ctx, args.projectDir, exec);
            if (resolved.projectDir === "")
                return { ...empty, error: "projectDir 不能为空：从工具栏「工程」下拉里选一个，或先打开调试会话" };
            const baselineFile = resolve(resolved.projectDir, args.baselineFile);
            if (!existsSync(baselineFile))
                return { ...empty, error: "找不到基线板子：" + baselineFile };
            if (args.candidates.length === 0)
                return { ...empty, error: "candidates 至少要一个板子" };
            const layout = resolveProjectLayout(resolved.projectDir);
            const workspace = planEcadWorkspace(resolved.projectDir, layout.hardwareDir);
            const missing = args.candidates.map((item) => resolve(resolved.projectDir, item)).find((item) => !existsSync(item));
            if (missing !== undefined)
                return { ...empty, error: "找不到候选板子：" + missing };
            const report = compareCandidates(baselineFile, readFileSync(baselineFile, "utf8"), args.candidates.map((item) => ({ file: resolve(resolved.projectDir, item) })));
            if (!report.ok)
                return { ...empty, baselineFile, error: report.error };
            const dir = join(workspace.outDir, "candidates");
            mkdirSync(dir, { recursive: true });
            const reportFile = join(dir, "report.md");
            writeFileSync(reportFile, report.markdown, "utf8");
            return {
                ok: true,
                error: "",
                baselineFile: report.baselineFile,
                reportFile,
                rows: report.rows.map((row) => ({
                    label: row.label,
                    file: row.file,
                    verdict: row.verdict,
                    score: row.score,
                    addedSegments: row.addedSegments,
                    removedSegments: row.removedSegments,
                    addedMm: row.addedMm,
                    removedMm: row.removedMm,
                    gaps: row.gaps,
                    acuteAngles: row.acuteAngles,
                    busUneven: row.busUneven,
                })),
                notes: [...report.notes],
            };
        },
    };
    ctx.tools.register(candidatesTool);
}
