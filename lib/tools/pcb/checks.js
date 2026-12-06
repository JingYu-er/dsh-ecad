import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { findLatestKicadBuild, planEcadWorkspace } from "../../engine/ecad/workspace.js";
import { resolveProjectDir } from "../project-dir.js";
import { readLayout } from "../../engine/ecad/pcb/layout-check.js";
import { readRouting } from "../../engine/ecad/pcb/routing.js";
import { readReference } from "../../engine/ecad/pcb/reference.js";
import { readBuses } from "../../engine/ecad/pcb/bus.js";
import { readSilk } from "../../engine/ecad/pcb/silk.js";
import { readLinks } from "../../engine/ecad/pcb/links.js";
import { PCB_LINKS_TOOL, PCB_LAYOUT_TOOL, PCB_ROUTING_TOOL, PCB_SILK_TOOL, PCB_BUS_TOOL, PCB_REFERENCE_TOOL } from "./names.js";
export function registerPcbLinks(ctx) {
    const linksOutput = {
        type: "object",
        additionalProperties: false,
        properties: {
            ok: { type: "boolean" },
            error: { type: "string" },
            boardFile: { type: "string" },
            copperLayers: { type: "number" },
            pairs: {
                type: "array",
                items: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                        id: { type: "string" },
                        positive: { type: "string" },
                        negative: { type: "string" },
                        routedP: { type: "boolean" },
                        routedN: { type: "boolean" },
                        lengthPMm: { type: "number" },
                        lengthNMm: { type: "number" },
                        deltaMm: { type: "number" },
                        viasP: { type: "number" },
                        viasN: { type: "number" },
                        ok: { type: "boolean" },
                        notes: { type: "array", items: { type: "string" } },
                    },
                    required: ["id", "positive", "negative", "routedP", "routedN", "lengthPMm", "lengthNMm", "deltaMm", "viasP", "viasN", "ok", "notes"],
                },
            },
            decaps: {
                type: "array",
                items: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                        ref: { type: "string" },
                        value: { type: "string" },
                        powerNet: { type: "string" },
                        groundNet: { type: "string" },
                        distanceMm: { type: "number" },
                        nearestRef: { type: "string" },
                        ok: { type: "boolean" },
                        note: { type: "string" },
                    },
                    required: ["ref", "value", "powerNet", "groundNet", "distanceMm", "nearestRef", "ok", "note"],
                },
            },
            planes: {
                type: "array",
                items: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                        layer: { type: "string" },
                        planeNets: { type: "array", items: { type: "string" } },
                        trackCount: { type: "number" },
                        signalNets: { type: "array", items: { type: "string" } },
                    },
                    required: ["layer", "planeNets", "trackCount", "signalNets"],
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
        required: ["ok", "error", "boardFile", "copperLayers", "pairs", "decaps", "planes", "findings", "notes"],
    };
    const linksTool = {
        name: PCB_LINKS_TOOL,
        description: "布线进阶体检：按网络名认差分对并算长度差与过孔数，逐层报铺铜与层上的信号线数（平面被割裂的证据），算两脚电容的电源脚到最近 IC 引脚的距离。只看几何与网络名，不做仿真。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                projectDir: { type: "string", description: "工程根目录；缺省为当前调试会话的工程。" },
                boardFile: { type: "string", description: "指定 .kicad_pcb；缺省取最近一次构建的板子。" },
                toleranceMm: { type: "number", description: "差分对两条线的长度差上限（mm），默认 0.5。" },
                decapMm: { type: "number", description: "去耦电容到负载引脚的距离上限（mm），默认 5。" },
            },
            required: [],
        },
        output: {
            schema: linksOutput,
            render: (_args, value) => {
                const result = value;
                if (!result.ok)
                    return [{ type: "text", text: "布线体检失败：" + result.error }];
                const lines = ["布线体检：" + String(result.copperLayers) + " 层铜"];
                for (const pair of result.pairs) {
                    lines.push("差分对 " + pair.id + "：" + (pair.routedP && pair.routedN ? pair.lengthPMm + " / " + pair.lengthNMm + " mm，差 " + pair.deltaMm + " mm" : "未布通") +
                        "（过孔 " + String(pair.viasP) + " / " + String(pair.viasN) + "）" + (pair.ok ? "" : "（不达标）"));
                }
                for (const plane of result.planes) {
                    lines.push("层 " + plane.layer + "：铺铜 " + (plane.planeNets.length === 0 ? "无" : plane.planeNets.join("、")) + " · 信号线 " + String(plane.trackCount) + " 段");
                }
                for (const decap of result.decaps.slice(0, 6)) {
                    lines.push("去耦 " + decap.ref + "：" + decap.powerNet + " 到 " + (decap.nearestRef === "" ? "（无其他引脚）" : decap.nearestRef) + " " + String(decap.distanceMm) + " mm" + (decap.ok ? "" : "（偏远）"));
                }
                for (const finding of result.findings)
                    lines.push((finding.severity === "warning" ? "注意：" : "提示：") + finding.message + " → " + finding.fix);
                for (const note of result.notes)
                    lines.push("说明：" + note);
                return [{ type: "text", text: lines.join("\\n") }];
            },
        },
        timeoutMs: 30_000,
        isConcurrencySafe: () => true,
        execute: async (args, exec) => {
            const empty = {
                ok: false,
                error: "",
                boardFile: "",
                copperLayers: 0,
                pairs: [],
                decaps: [],
                planes: [],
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
            const report = readLinks(boardFile, {
                ...(typeof args.toleranceMm === "number" ? { toleranceMm: args.toleranceMm } : {}),
                ...(typeof args.decapMm === "number" ? { decapMm: args.decapMm } : {}),
            });
            if (!report.ok)
                return { ...empty, boardFile, error: report.error };
            return {
                ok: true,
                error: "",
                boardFile: report.boardFile,
                copperLayers: report.copperLayers,
                pairs: report.pairs.map((item) => ({ ...item, notes: [...item.notes] })),
                decaps: report.decaps.map((item) => ({ ...item })),
                planes: report.planes.map((item) => ({ ...item, planeNets: [...item.planeNets], signalNets: [...item.signalNets] })),
                findings: report.findings.map((item) => ({ ...item })),
                notes: [...report.notes],
            };
        },
    };
    ctx.tools.register(linksTool);
}
export function registerPcbLayout(ctx) {
    const layoutOutput = {
        type: "object",
        additionalProperties: false,
        properties: {
            ok: { type: "boolean" },
            error: { type: "string" },
            boardFile: { type: "string" },
            widthMm: { type: "number" },
            heightMm: { type: "number" },
            mcu: { type: "string" },
            decap: {
                type: "object",
                additionalProperties: false,
                properties: {
                    pins: { type: "number" },
                    paired: { type: "number" },
                    uncovered: { type: "number" },
                },
                required: ["pins", "paired", "uncovered"],
            },
            partCount: { type: "number" },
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
                        refs: { type: "array", items: { type: "string" } },
                    },
                    required: ["id", "severity", "message", "fix", "refs"],
                },
            },
            notes: { type: "array", items: { type: "string" } },
        },
        required: ["ok", "error", "boardFile", "widthMm", "heightMm", "mcu", "decap", "partCount", "findings", "notes"],
    };
    const layoutTool = {
        name: PCB_LAYOUT_TOOL,
        description: "布线前的布局体检：去耦电容到 IC 电源脚的距离、晶振到主控的距离、接口是否贴板边、主控到板边的留白、电源入口到载流器件的路径长度。只算位置与距离，不判走线宽度与阻抗。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                projectDir: { type: "string", description: "工程根目录；缺省为当前调试会话的工程。" },
                boardFile: { type: "string", description: "指定 .kicad_pcb；缺省取最近一次构建的板子。" },
                schematicFile: {
                    type: "string",
                    description: "指定 .kicad_sch；给了才能按原理图的电源输入脚配对去耦电容。缺省在板子旁边与 hardware/schematic 里找。",
                },
                decapMm: { type: "number", description: "去耦电容到电源脚的距离上限（mm），默认 5。" },
                crystalMm: { type: "number", description: "晶振到主控中心点的距离上限（mm），默认 12。" },
                connectorEdgeMm: { type: "number", description: "接口中心到板边的距离上限（mm），默认 8。" },
            },
            required: [],
        },
        output: {
            schema: layoutOutput,
            render: (_args, value) => {
                const result = value;
                if (!result.ok)
                    return [{ type: "text", text: "布局体检失败：" + result.error }];
                const label = { error: "错误", warning: "告警", info: "提示" };
                const lines = [
                    "布局体检：" + String(result.widthMm) + " × " + String(result.heightMm) + " mm · " + String(result.partCount)
                        + " 个带网络的封装 · 主控 " + (result.mcu === "" ? "（认不出）" : result.mcu),
                ];
                const decap = value.decap;
                if (decap !== undefined && decap.pins > 0) {
                    lines.push("去耦：" + String(decap.pins) + " 个电源输入脚，其中 " + String(decap.paired)
                        + " 个分到电容，" + String(decap.uncovered) + " 个所在网络没有电容");
                }
                if (result.findings.length === 0)
                    lines.push("没有发现需要挪的器件。");
                for (const finding of result.findings)
                    lines.push((label[finding.severity] ?? finding.severity) + "：" + finding.message + " → " + finding.fix);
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
                widthMm: 0,
                heightMm: 0,
                mcu: "",
                decap: { pins: 0, paired: 0, uncovered: 0 },
                partCount: 0,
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
            const report = readLayout(boardFile, undefined, {
                ...(typeof args.schematicFile === "string" && args.schematicFile !== ""
                    ? { schematicFile: resolve(resolved.projectDir, args.schematicFile) }
                    : {}),
                ...(typeof args.decapMm === "number" ? { decapMm: args.decapMm } : {}),
                ...(typeof args.crystalMm === "number" ? { crystalMm: args.crystalMm } : {}),
                ...(typeof args.connectorEdgeMm === "number" ? { connectorEdgeMm: args.connectorEdgeMm } : {}),
            });
            if (!report.ok)
                return { ...empty, boardFile, error: report.error };
            return {
                ok: true,
                error: "",
                boardFile: report.boardFile,
                widthMm: report.widthMm,
                heightMm: report.heightMm,
                mcu: report.mcu,
                decap: report.decap,
                partCount: report.parts.length,
                findings: report.findings.map((finding) => ({
                    id: finding.id,
                    severity: finding.severity,
                    message: finding.message,
                    fix: finding.fix,
                    refs: [...finding.refs],
                })),
                notes: [...report.notes],
            };
        },
    };
    ctx.tools.register(layoutTool);
}
export function registerPcbRouting(ctx) {
    const routingOutput = {
        type: "object",
        additionalProperties: false,
        properties: {
            ok: { type: "boolean" },
            error: { type: "string" },
            boardFile: { type: "string" },
            stats: {
                type: "object",
                additionalProperties: false,
                properties: {
                    tracks: { type: "number" },
                    nets: { type: "number" },
                    rightAngles: { type: "number" },
                    acuteAngles: { type: "number" },
                    stairRuns: { type: "number" },
                    badExits: { type: "number" },
                    heavyViaNets: { type: "number" },
                    bends: { type: "number" },
                    doglegs: { type: "number" },
                },
                required: [
                    "tracks",
                    "nets",
                    "rightAngles",
                    "acuteAngles",
                    "stairRuns",
                    "badExits",
                    "heavyViaNets",
                    "bends",
                    "doglegs",
                ],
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
                        net: { type: "string" },
                        refs: { type: "array", items: { type: "string" } },
                    },
                    required: ["id", "severity", "message", "fix", "net", "refs"],
                },
            },
            notes: { type: "array", items: { type: "string" } },
        },
        required: ["ok", "error", "boardFile", "stats", "findings", "notes"],
    };
    const routingTool = {
        name: PCB_ROUTING_TOOL,
        description: "布线工整度体检：直角与锐角折返、连续短折（阶梯碎折）、焊盘斜向引出、单网过多换层。只看画得出的铜层，不改板子。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                projectDir: { type: "string", description: "工程根目录；缺省为当前调试会话的工程。" },
                boardFile: { type: "string", description: "指定 .kicad_pcb；缺省取最近一次构建的板子。" },
                maxViasPerNet: { type: "number", description: "单网过孔数上限（只对非电源网络），默认 2。" },
            },
            required: [],
        },
        output: {
            schema: routingOutput,
            render: (_args, value) => {
                const result = value;
                if (!result.ok)
                    return [{ type: "text", text: "布线体检失败：" + result.error }];
                const stats = result.stats;
                const lines = [
                    "布线体检：" + String(stats.tracks) + " 段 · " + String(stats.nets) + " 个网络 · 直角 "
                        + String(stats.rightAngles) + " · 锐角 " + String(stats.acuteAngles) + " · 阶梯碎折 "
                        + String(stats.stairRuns) + " · 焊盘斜拉 " + String(stats.badExits) + " · 多换层网 "
                        + String(stats.heavyViaNets),
                    " · 拐弯 " +
                        String(stats.bends) +
                        "（S 形 " +
                        String(stats.doglegs) +
                        "）",
                ];
                const label = { error: "错误", warning: "告警", info: "提示" };
                const shown = result.findings.slice(0, 8);
                for (const finding of shown)
                    lines.push((label[finding.severity] ?? finding.severity) + "：" + finding.message + " → " + finding.fix);
                if (result.findings.length > shown.length)
                    lines.push("…还有 " + String(result.findings.length - shown.length) + " 条");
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
                stats: {
                    tracks: 0,
                    nets: 0,
                    rightAngles: 0,
                    acuteAngles: 0,
                    stairRuns: 0,
                    badExits: 0,
                    heavyViaNets: 0,
                    bends: 0,
                    doglegs: 0,
                },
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
            const report = readRouting(boardFile, {
                ...(typeof args.maxViasPerNet === "number" ? { maxViasPerNet: args.maxViasPerNet } : {}),
            });
            if (!report.ok)
                return { ...empty, boardFile, error: report.error };
            return {
                ok: true,
                error: "",
                boardFile: report.boardFile,
                stats: report.stats,
                findings: report.findings.map((finding) => ({
                    id: finding.id,
                    severity: finding.severity,
                    message: finding.message,
                    fix: finding.fix,
                    net: finding.net,
                    refs: [...finding.refs],
                })),
                notes: [...report.notes],
            };
        },
    };
    ctx.tools.register(routingTool);
}
export function registerPcbSilk(ctx) {
    const silkOutput = {
        type: "object",
        additionalProperties: false,
        properties: {
            ok: { type: "boolean" },
            error: { type: "string" },
            boardFile: { type: "string" },
            hits: {
                type: "object",
                additionalProperties: false,
                properties: {
                    segments: { type: "number" },
                    texts: { type: "number" },
                    pads: { type: "number" },
                    overPad: { type: "number" },
                    textOnPad: { type: "number" },
                    centered: { type: "number" },
                },
                required: ["segments", "texts", "pads", "overPad", "textOnPad", "centered"],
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
                        ref: { type: "string" },
                        at: {
                            type: "object",
                            additionalProperties: false,
                            properties: { x: { type: "number" }, y: { type: "number" } },
                            required: ["x", "y"],
                        },
                    },
                    required: ["id", "severity", "message", "fix", "ref", "at"],
                },
            },
            notes: { type: "array", items: { type: "string" } },
        },
        required: ["ok", "error", "boardFile", "hits", "findings", "notes"],
    };
    const silkTool = {
        name: PCB_SILK_TOOL,
        description: "丝印体检：丝印线或文字压在焊盘开窗上、位号放在器件本体正中，都要报。只看几何，不改板子。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                projectDir: { type: "string", description: "工程根目录；缺省为当前调试会话的工程。" },
                boardFile: { type: "string", description: "指定 .kicad_pcb；缺省取最近一次构建的板子。" },
            },
            required: [],
        },
        output: {
            schema: silkOutput,
            render: (_args, value) => {
                const result = value;
                const lines = [];
                const hits = result.hits;
                const findings = result.findings;
                const notes = result.notes;
                lines.push("丝印体检：" + String(result.boardFile));
                lines.push("丝印线 " + String(hits.segments) + " 段、文字 " + String(hits.texts) + " 处、焊盘 " + String(hits.pads) + " 个");
                lines.push("压焊盘：" + String(hits.overPad) + " 段，文字压焊盘 " + String(hits.textOnPad) + " 处，居中的位号 " + String(hits.centered) + " 个");
                for (const finding of findings.slice(0, 8)) {
                    lines.push((finding.severity === "warning" ? "告警" : "提示") + "：" + finding.message + (finding.fix === "" ? "" : " → " + finding.fix));
                }
                if (findings.length > 8)
                    lines.push("…还有 " + String(findings.length - 8) + " 条");
                for (const note of notes)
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
                hits: { segments: 0, texts: 0, pads: 0, overPad: 0, textOnPad: 0, centered: 0 },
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
            const report = readSilk(boardFile);
            if (report.error !== "")
                return { ...empty, boardFile, error: report.error };
            return {
                ok: report.ok,
                error: "",
                boardFile: report.boardFile,
                hits: report.hits,
                findings: report.findings.map((finding) => ({ ...finding })),
                notes: [...report.notes],
            };
        },
    };
    ctx.tools.register(silkTool);
}
export function registerPcbBus(ctx) {
    const busOutput = {
        type: "object",
        additionalProperties: false,
        properties: {
            ok: { type: "boolean" },
            error: { type: "string" },
            boardFile: { type: "string" },
            groups: {
                type: "array",
                items: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                        net: { type: "string" },
                        layer: { type: "string" },
                        angleDeg: { type: "number" },
                        lines: { type: "number" },
                        spacingMm: { type: "array", items: { type: "number" } },
                        unevenMm: { type: "number" },
                    },
                    required: ["net", "layer", "angleDeg", "lines", "spacingMm", "unevenMm"],
                },
            },
            trunks: {
                type: "array",
                items: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                        net: { type: "string" },
                        layer: { type: "string" },
                        dominantMm: { type: "number" },
                        narrow: { type: "number" },
                        total: { type: "number" },
                        ok: { type: "boolean" },
                    },
                    required: ["net", "layer", "dominantMm", "narrow", "total", "ok"],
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
        required: ["ok", "error", "boardFile", "groups", "trunks", "findings", "notes"],
    };
    const busTool = {
        name: PCB_BUS_TOOL,
        description: "成组几何体检：同层同角度的平行线束是否等距，电源主干里有没有夹着的细段。只看几何，不改板子。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                projectDir: { type: "string", description: "工程根目录；缺省为当前调试会话的工程。" },
                boardFile: { type: "string", description: "指定 .kicad_pcb；缺省取最近一次构建的板子。" },
                toleranceMm: { type: "number", description: "相邻间距差超过这个值算不等距，默认 0.15 mm。" },
            },
            required: [],
        },
        output: {
            schema: busOutput,
            render: (_args, value) => {
                const result = value;
                const lines = [];
                const groups = result.groups;
                const trunks = result.trunks;
                const findings = result.findings;
                const notes = result.notes;
                lines.push("总线与主干：" + String(result.boardFile));
                lines.push("平行线束 " + String(groups.length) + " 组，电源主干 " + String(trunks.length) + " 条");
                for (const group of groups.slice(0, 8)) {
                    lines.push("· " + group.layer + " " + String(group.angleDeg) + "° ×" + String(group.lines) + "（" + group.net + "）间距 " +
                        group.spacingMm.join(" / ") + " mm，差 " + String(group.unevenMm) + " mm");
                }
                for (const trunk of trunks.slice(0, 6)) {
                    lines.push("· 主干 " + trunk.net + " " + trunk.layer + " " + String(trunk.dominantMm) + " mm（" + String(trunk.total) + " 段，细段 " + String(trunk.narrow) + "）");
                }
                for (const finding of findings)
                    lines.push((finding.severity === "warning" ? "告警" : "提示") + "：" + finding.message + (finding.fix === "" ? "" : " → " + finding.fix));
                for (const note of notes)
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
                groups: [],
                trunks: [],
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
            const report = readBuses(boardFile, {
                ...(typeof args.toleranceMm === "number" ? { toleranceMm: args.toleranceMm } : {}),
            });
            if (!report.ok)
                return { ...empty, boardFile, error: report.error };
            return {
                ok: true,
                error: "",
                boardFile: report.boardFile,
                groups: report.groups.map((group) => ({
                    net: group.net,
                    layer: group.layer,
                    angleDeg: group.angleDeg,
                    lines: group.lines,
                    spacingMm: [...group.spacingMm],
                    unevenMm: group.unevenMm,
                })),
                trunks: report.trunks.map((trunk) => ({
                    net: trunk.net,
                    layer: trunk.layer,
                    dominantMm: trunk.dominantMm,
                    narrow: trunk.narrow,
                    total: trunk.total,
                    ok: trunk.ok,
                })),
                findings: report.findings.map((finding) => ({
                    id: finding.id,
                    severity: finding.severity,
                    message: finding.message,
                    fix: finding.fix,
                })),
                notes: [...report.notes],
            };
        },
    };
    ctx.tools.register(busTool);
}
export function registerPcbReference(ctx) {
    const referenceOutput = {
        type: "object",
        additionalProperties: false,
        properties: {
            ok: { type: "boolean" },
            error: { type: "string" },
            boardFile: { type: "string" },
            stats: {
                type: "object",
                additionalProperties: false,
                properties: {
                    segments: { type: "number" },
                    checked: { type: "number" },
                    gaps: { type: "number" },
                    viaNearEdges: { type: "number" },
                    trackNearEdges: { type: "number" },
                },
                required: ["segments", "checked", "gaps", "viaNearEdges", "trackNearEdges"],
            },
            planes: {
                type: "array",
                items: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                        layer: { type: "string" },
                        net: { type: "string" },
                        polygons: { type: "number" },
                    },
                    required: ["layer", "net", "polygons"],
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
        required: ["ok", "error", "boardFile", "stats", "planes", "findings", "notes"],
    };
    const referenceTool = {
        name: PCB_REFERENCE_TOOL,
        description: "双向参考面复核：非电源网走线沿线取五个点，投影到相邻铜层已填充的平面，跨出参考面记缺口；走线离平面边缘、过孔离平面边缘过近记提示。只看几何，不改板子。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                projectDir: { type: "string", description: "工程根目录；缺省为当前调试会话的工程。" },
                boardFile: { type: "string", description: "指定 .kicad_pcb；缺省取最近一次构建的板子。" },
                trackNearMm: { type: "number", description: "走线中点离平面边界多近算「贴边」，默认 0.3 mm。" },
            },
            required: [],
        },
        output: {
            schema: referenceOutput,
            render: (_args, value) => {
                const result = value;
                if (!result.ok)
                    return [{ type: "text", text: "参考面复核失败：" + result.error }];
                const stats = result.stats;
                const lines = [
                    "参考面复核：" + String(stats.checked) + "/" + String(stats.segments) + " 段可判 · 跨出参考面 "
                        + String(stats.gaps) + " · 走线贴边 " + String(stats.trackNearEdges) + " · 过孔贴边 "
                        + String(stats.viaNearEdges),
                ];
                for (const plane of result.planes)
                    lines.push("平面：" + plane.layer + " → " + plane.net);
                const shown = result.findings.slice(0, 6);
                for (const finding of shown)
                    lines.push((finding.severity === "warning" ? "告警" : "提示") + "：" + finding.message + " → " + finding.fix);
                if (result.findings.length > shown.length)
                    lines.push("…还有 " + String(result.findings.length - shown.length) + " 条");
                for (const note of result.notes)
                    lines.push("说明：" + note);
                return [{ type: "text", text: lines.join("\\n") }];
            },
        },
        timeoutMs: 30_000,
        isConcurrencySafe: () => true,
        execute: async (args, exec) => {
            const empty = {
                ok: false,
                error: "",
                boardFile: "",
                stats: { segments: 0, checked: 0, gaps: 0, viaNearEdges: 0, trackNearEdges: 0 },
                planes: [],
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
            const report = readReference(boardFile, {
                ...(typeof args.trackNearMm === "number" ? { trackNearMm: args.trackNearMm } : {}),
            });
            if (!report.ok)
                return { ...empty, boardFile, error: report.error };
            return {
                ok: true,
                error: "",
                boardFile: report.boardFile,
                stats: report.stats,
                planes: report.planes.map((plane) => ({ layer: plane.layer, net: plane.net, polygons: plane.polygons })),
                findings: report.findings.map((finding) => ({
                    id: finding.id,
                    severity: finding.severity,
                    message: finding.message,
                    fix: finding.fix,
                })),
                notes: [...report.notes],
            };
        },
    };
    ctx.tools.register(referenceTool);
}
