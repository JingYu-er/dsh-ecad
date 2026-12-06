import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { runCapture } from "../../engine/subprocess-runner.js";
import { locateEcadToolchain } from "../../engine/ecad/toolchain.js";
import { findLatestKicadBuild, planEcadWorkspace } from "../../engine/ecad/workspace.js";
import { resolveProjectDir } from "../project-dir.js";
import { resolveProjectLayout } from "../../engine/project-layout.js";
import { readPcbScene } from "../../engine/ecad/pcb/scene.js";
import { renderPcbSvg } from "../../engine/ecad/pcb/pcb-svg.js";
import { readDiff, renderDiffHtml, renderDiffSvg, writeDiffSvgs } from "../../engine/ecad/pcb/diff.js";
import { EMPTY_LAYERS, exportLayerSvgs } from "../../engine/ecad/pcb/layers.js";
import { readGerberSet } from "../../engine/ecad/pcb/gerber.js";
import { EMPTY_RENDER3D, exportBoard3d, renderBoard3d } from "../../engine/ecad/pcb/render3d.js";
import { suggestModelFixes } from "../../engine/ecad/pcb/model-fix.js";
import { PCB_RENDER_TOOL, PCB_LAYERS_TOOL, PCB_DIFF_TOOL, PCB_GERBER_TOOL, PCB_3D_TOOL } from "./names.js";
import { pickBoard, fsMkdir, readText } from "./shared.js";
export function registerPcbRender(ctx) {
    const renderOutput = {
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
            copperLayers: { type: "number" },
            pads: { type: "number" },
            tracks: { type: "number" },
            innerTracks: { type: "number" },
            vias: { type: "number" },
            elements: { type: "number" },
            notes: { type: "array", items: { type: "string" } },
        },
        required: ["ok", "error", "boardFile", "savedTo", "bytes", "widthMm", "heightMm", "copperLayers", "pads", "tracks", "innerTracks", "vias", "elements", "notes"],
    };
    const renderTool = {
        name: PCB_RENDER_TOOL,
        description: "把 .kicad_pcb 画成 SVG 板图：板框、顶层与底层走线、焊盘、过孔、丝印、铺铜。用于回答「板子多大、线有多密、元件摆得开不开」；默认只回尺寸与计数，给 saveAs 才把 SVG 落盘。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                projectDir: { type: "string", description: "工程根目录；缺省为会话工作目录。" },
                boardFile: { type: "string", description: "指定 .kicad_pcb；缺省取 hardware/kicad 下最新的一份。" },
                layers: { type: "string", enum: ["all", "top", "bottom"], description: "画哪几层铜：all（默认）、top 或 bottom。" },
                refs: { type: "boolean", description: "是否在图上标位号；元件密集时会压线，默认 false。" },
                saveAs: { type: "string", description: "把 SVG 写到这个路径（相对路径按工程根解析）；不传则只回计数。" },
            },
            required: [],
        },
        output: {
            schema: renderOutput,
            render: (_args, value) => {
                const result = value;
                if (!result.ok)
                    return [{ type: "text", text: "板图生成失败：" + result.error }];
                const lines = [];
                lines.push("板图：" + String(result.widthMm) + " × " + String(result.heightMm) + " mm · " + String(result.copperLayers) + " 层铜");
                lines.push("焊盘 " + String(result.pads) + " · 走线 " + String(result.tracks) + (result.innerTracks > 0 ? "（内层另有 " + String(result.innerTracks) + " 条不画）" : "") + " · 过孔 " + String(result.vias));
                if (result.savedTo !== "")
                    lines.push("已保存：" + result.savedTo + "（" + String(Math.round(result.bytes / 102.4) / 10) + " KB）");
                else
                    lines.push("SVG 没有落盘：需要文件时给 saveAs。");
                for (const note of result.notes)
                    lines.push("说明：" + note);
                return [{ type: "text", text: lines.join("\n") }];
            },
        },
        timeoutMs: 30_000,
        isConcurrencySafe: () => true,
        execute: async (args, exec) => {
            const empty = { ok: false, error: "", boardFile: "", savedTo: "", bytes: 0, widthMm: 0, heightMm: 0, copperLayers: 0, pads: 0, tracks: 0, innerTracks: 0, vias: 0, elements: 0, notes: [] };
            const resolved = await resolveProjectDir(ctx, args.projectDir, exec);
            if (resolved.projectDir === "")
                return { ...empty, error: "projectDir 不能为空：从工具栏「工程」下拉里选一个，或先打开调试会话" };
            const workspace = planEcadWorkspace(resolved.projectDir, join(resolved.projectDir, "hardware"));
            const board = pickBoard(resolved.projectDir, workspace, args.boardFile);
            if (board === "" || !existsSync(board))
                return { ...empty, error: "还没有 .kicad_pcb：先构建，或传 boardFile 指定板子" };
            const scene = readPcbScene(board);
            if (!scene.ok)
                return { ...empty, error: scene.error };
            const layer = typeof args.layers === "string" ? args.layers : "all";
            const rendered = renderPcbSvg(scene, {
                show: { top: layer !== "bottom", bottom: layer !== "top", pads: true, vias: true, silk: true, edge: true, zones: true, refs: args.refs === true },
            });
            if (!rendered.ok)
                return { ...empty, error: rendered.error, boardFile: board, notes: [...scene.notes] };
            let savedTo = "";
            if (typeof args.saveAs === "string" && args.saveAs !== "") {
                savedTo = resolve(resolved.projectDir, args.saveAs);
                // saveAs 可能带子目录（out/board.svg），缺目录时补上，否则写到一半才报 ENOENT。
                mkdirSync(dirname(savedTo), { recursive: true });
                writeFileSync(savedTo, rendered.svg);
            }
            return {
                ok: true,
                error: "",
                boardFile: board,
                savedTo,
                bytes: rendered.svg.length,
                widthMm: rendered.widthMm,
                heightMm: rendered.heightMm,
                copperLayers: scene.copperLayers,
                pads: rendered.pads,
                tracks: rendered.tracks,
                innerTracks: scene.innerTracks,
                vias: rendered.vias,
                elements: rendered.elements,
                notes: [...scene.notes],
            };
        },
    };
    ctx.tools.register(renderTool);
}
export function registerPcbLayers(ctx) {
    ctx.tools.register({
        name: PCB_LAYERS_TOOL,
        description: "逐层物理图：让 KiCad 每层铜各出一张 SVG（只留板面、原点与比例一致），用于逐层核对与改前改后叠图。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                projectDir: { type: "string", description: "工程根目录；缺省为当前调试会话的工程。" },
                boardFile: { type: "string", description: "指定 .kicad_pcb；缺省取最近一次构建的板子。" },
                blackAndWhite: { type: "boolean", description: "黑白稿，默认 true；要配色就传 false。" },
            },
            required: [],
        },
        output: {
            schema: {
                type: "object",
                properties: {
                    ok: { type: "boolean" },
                    error: { type: "string" },
                    dir: { type: "string" },
                    layers: {
                        type: "array",
                        items: {
                            type: "object",
                            properties: {
                                name: { type: "string" },
                                file: { type: "string" },
                                bytes: { type: "number" },
                            },
                            required: ["name", "file", "bytes"],
                            additionalProperties: false,
                        },
                    },
                    notes: { type: "array", items: { type: "string" } },
                },
                required: ["ok", "error", "dir", "layers", "notes"],
                additionalProperties: false,
            },
            render: (_args, rawArgs) => {
                const result = rawArgs;
                if (!result.ok)
                    return [{ type: "text", text: "逐层图导出失败：" + result.error }];
                const lines = ["逐层图：" + String(result.layers.length) + " 层 → " + result.dir];
                for (const layer of result.layers)
                    lines.push("- " + layer.name + "：" + layer.file);
                for (const note of result.notes)
                    lines.push("说明：" + note);
                return [{ type: "text", text: lines.join("\n") }];
            },
        },
        timeoutMs: 300_000,
        isConcurrencySafe: () => false,
        execute: async (args, exec) => {
            const resolved = await resolveProjectDir(ctx, args.projectDir, exec);
            if (resolved.projectDir === "")
                return { ...EMPTY_LAYERS, error: "projectDir 不能为空：从工具栏「工程」下拉里选一个，或先打开调试会话" };
            let boardFile = "";
            if (typeof args.boardFile === "string" && args.boardFile !== "") {
                boardFile = resolve(resolved.projectDir, args.boardFile);
            }
            else {
                const workspace = planEcadWorkspace(resolved.projectDir, join(resolved.projectDir, "hardware"));
                const latest = findLatestKicadBuild(workspace);
                if (!latest.ok || latest.pcbFile === "")
                    return { ...EMPTY_LAYERS, error: latest.ok ? "还没有构建产物：先跑一次 ecad_build" : latest.error };
                boardFile = latest.pcbFile;
            }
            if (!existsSync(boardFile))
                return { ...EMPTY_LAYERS, error: "找不到板子文件：" + boardFile };
            const located = locateEcadToolchain();
            if (!located.ok || located.toolchain === null)
                return { ...EMPTY_LAYERS, error: located.error };
            const workspace = planEcadWorkspace(resolved.projectDir, join(resolved.projectDir, "hardware"));
            const outDir = join(workspace.outDir, "layers");
            fsMkdir(outDir);
            const result = await exportLayerSvgs({ kicadCli: located.toolchain.kicadCli, env: located.toolchain.env, subprocess: ctx.subprocess }, boardFile, readText(boardFile), { outDir, blackAndWhite: args.blackAndWhite !== false });
            return {
                ok: result.ok,
                error: result.error,
                dir: result.dir,
                layers: result.layers.map((layer) => ({ name: layer.name, file: layer.file, bytes: layer.bytes })),
                notes: [...result.notes],
            };
        },
    });
}
export function registerPcbDiff(ctx) {
    const diffTool = {
        name: PCB_DIFF_TOOL,
        description: "改前改后对比：按层列出新增与删除的走线、过孔与长度变化，并在 out/diff 下写同原点同比例的叠图（红=删除、绿=新增）。只比几何，不改板子。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                projectDir: { type: "string", description: "工程根目录；缺省为当前调试会话的工程。" },
                beforeFile: { type: "string", description: "改之前的 .kicad_pcb（相对工程目录或绝对路径）。" },
                afterFile: { type: "string", description: "改之后的 .kicad_pcb；缺省取最近一次构建的板子。" },
            },
            required: ["beforeFile"],
        },
        output: {
            schema: {
                type: "object",
                additionalProperties: false,
                properties: {
                    ok: { type: "boolean" },
                    error: { type: "string" },
                    beforeFile: { type: "string" },
                    afterFile: { type: "string" },
                    layers: {
                        type: "array",
                        items: {
                            type: "object",
                            additionalProperties: false,
                            properties: {
                                layer: { type: "string" },
                                before: { type: "number" },
                                after: { type: "number" },
                                added: { type: "number" },
                                removed: { type: "number" },
                                addedMm: { type: "number" },
                                removedMm: { type: "number" },
                            },
                            required: ["layer", "before", "after", "added", "removed", "addedMm", "removedMm"],
                        },
                    },
                    stats: {
                        type: "object",
                        additionalProperties: false,
                        properties: {
                            beforeSegments: { type: "number" },
                            afterSegments: { type: "number" },
                            added: { type: "number" },
                            removed: { type: "number" },
                            addedMm: { type: "number" },
                            removedMm: { type: "number" },
                            addedVias: { type: "number" },
                            removedVias: { type: "number" },
                        },
                        required: ["beforeSegments", "afterSegments", "added", "removed", "addedMm", "removedMm", "addedVias", "removedVias"],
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
                    svgDir: { type: "string" },
                    svgLayers: { type: "array", items: { type: "string" } },
                    htmlFile: { type: "string" },
                    notes: { type: "array", items: { type: "string" } },
                },
                required: ["ok", "error", "beforeFile", "afterFile", "layers", "stats", "findings", "svgDir", "svgLayers", "htmlFile", "notes"],
            },
            render: (_args, value) => {
                const result = value;
                if (!result.ok)
                    return [{ type: "text", text: "改前改后对比失败：" + result.error }];
                const stats = result.stats;
                const lines = [
                    "改动：新增 " + String(stats.added) + " 段（" + stats.addedMm.toFixed(1) + " mm）· 删除 "
                        + String(stats.removed) + " 段（" + stats.removedMm.toFixed(1) + " mm）· 过孔 +"
                        + String(stats.addedVias) + "/-" + String(stats.removedVias),
                ];
                for (const layer of result.layers) {
                    if (layer.added + layer.removed === 0)
                        continue;
                    lines.push("- " + layer.layer + "：+" + String(layer.added) + " / -" + String(layer.removed));
                }
                if (result.svgDir !== "")
                    lines.push("叠图：" + result.svgDir + "（" + result.svgLayers.join("、") + "）");
                if (result.htmlFile !== "")
                    lines.push("逐层报告：" + result.htmlFile);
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
                beforeFile: "",
                afterFile: "",
                layers: [],
                stats: { beforeSegments: 0, afterSegments: 0, added: 0, removed: 0, addedMm: 0, removedMm: 0, addedVias: 0, removedVias: 0 },
                findings: [],
                svgDir: "",
                svgLayers: [],
                htmlFile: "",
                notes: [],
            };
            const resolved = await resolveProjectDir(ctx, args.projectDir, exec);
            if (resolved.projectDir === "")
                return { ...empty, error: "projectDir 不能为空：从工具栏「工程」下拉里选一个，或先打开调试会话" };
            const beforeArg = typeof args.beforeFile === "string" ? args.beforeFile.trim() : "";
            if (beforeArg === "")
                return { ...empty, error: "beforeFile 不能为空：给出改之前的 .kicad_pcb 路径（或文件名，相对工程目录）" };
            const beforeFile = resolve(resolved.projectDir, beforeArg);
            if (!existsSync(beforeFile))
                return { ...empty, beforeFile, error: "找不到改之前的板子：" + beforeFile };
            let afterFile = "";
            if (typeof args.afterFile === "string" && args.afterFile !== "") {
                afterFile = resolve(resolved.projectDir, args.afterFile);
            }
            else {
                const workspace = planEcadWorkspace(resolved.projectDir, join(resolved.projectDir, "hardware"));
                const latest = findLatestKicadBuild(workspace);
                if (!latest.ok || latest.pcbFile === "")
                    return { ...empty, beforeFile, error: latest.ok ? "还没有构建产物：先跑一次 ecad_build" : latest.error };
                afterFile = latest.pcbFile;
            }
            if (!existsSync(afterFile))
                return { ...empty, beforeFile, afterFile, error: "找不到改之后的板子：" + afterFile };
            const report = readDiff(beforeFile, afterFile);
            if (!report.ok)
                return { ...empty, beforeFile, afterFile, error: report.error };
            const workspace = planEcadWorkspace(resolved.projectDir, join(resolved.projectDir, "hardware"));
            const outDir = join(workspace.outDir, "diff");
            const svg = writeDiffSvgs(beforeFile, afterFile, outDir, (dir) => { fsMkdir(dir); });
            // 逐层并排 HTML（S237）：图直接内联，报告能单独发出去。
            let htmlFile = "";
            if (svg.ok) {
                const beforeText = readFileSync(beforeFile, "utf8");
                const afterText = readFileSync(afterFile, "utf8");
                const svgs = new Map();
                for (const layer of svg.layers) {
                    svgs.set(layer, renderDiffSvg(beforeText, afterText, { layers: [layer] }).svg);
                }
                htmlFile = join(outDir, "report.html");
                writeFileSync(htmlFile, renderDiffHtml(report, { svgs, title: "改前改后对比" }), "utf8");
            }
            return {
                ok: true,
                error: "",
                beforeFile: report.beforeFile,
                afterFile: report.afterFile,
                layers: report.layers.map((layer) => ({
                    layer: layer.layer,
                    before: layer.before,
                    after: layer.after,
                    added: layer.added,
                    removed: layer.removed,
                    addedMm: layer.addedMm,
                    removedMm: layer.removedMm,
                })),
                stats: report.stats,
                findings: report.findings.map((finding) => ({ ...finding })),
                svgDir: svg.ok ? svg.file : "",
                svgLayers: svg.ok ? [...svg.layers] : [],
                htmlFile,
                notes: [...report.notes, ...svg.notes, ...(svg.ok ? [] : [svg.error])],
            };
        },
    };
    ctx.tools.register(diffTool);
}
export function registerPcbGerber(ctx) {
    const gerberOutput = {
        type: "object",
        additionalProperties: false,
        properties: {
            ok: { type: "boolean" },
            error: { type: "string" },
            dir: { type: "string" },
            savedTo: { type: "string" },
            bytes: { type: "number" },
            widthMm: { type: "number" },
            heightMm: { type: "number" },
            drillHoles: { type: "number" },
            holes: {
                type: "object",
                additionalProperties: false,
                properties: {
                    round: { type: "number" },
                    slots: { type: "number" },
                    smallestMm: { type: "number" },
                    largestMm: { type: "number" },
                    diameters: {
                        type: "array",
                        items: {
                            type: "object",
                            additionalProperties: false,
                            properties: { d: { type: "number" }, count: { type: "number" } },
                            required: ["d", "count"],
                        },
                    },
                },
                required: ["round", "slots", "smallestMm", "largestMm", "diameters"],
            },
            findings: {
                type: "array",
                items: {
                    type: "object",
                    additionalProperties: false,
                    properties: { id: { type: "string" }, severity: { type: "string" }, message: { type: "string" }, fix: { type: "string" } },
                    required: ["id", "severity", "message", "fix"],
                },
            },
            layers: {
                type: "array",
                items: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                        name: { type: "string" },
                        file: { type: "string" },
                        kind: { type: "string", enum: ["copper", "silk", "mask", "paste", "edge", "other"] },
                        segments: { type: "number" },
                        flashes: { type: "number" },
                        regions: { type: "number" },
                        skipped: { type: "number" },
                    },
                    required: ["name", "file", "kind", "segments", "flashes", "regions", "skipped"],
                },
            },
            notes: { type: "array", items: { type: "string" } },
        },
        required: ["ok", "error", "dir", "savedTo", "bytes", "widthMm", "heightMm", "drillHoles", "holes", "findings", "layers", "notes"],
    };
    const gerberTool = {
        name: PCB_GERBER_TOOL,
        description: "制造文件回看：把 ecad_export 导出的 Gerber 与钻孔读回来画成一张 SVG，交付前核对板框、铜、丝印与孔位。只读 RS-274X 的 D01/D02/D03、圆/矩形光标、G36 区域与 Excellon 孔位，读不懂的构造计入 notes。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                projectDir: { type: "string", description: "工程根目录；缺省为当前调试会话的工程。" },
                dir: { type: "string", description: "Gerber 目录；缺省 <工程>/hardware/out/gerbers。" },
                layers: { type: "array", items: { type: "string" }, description: "只画名字里含这些后缀的层，例如 F_Cu、Edge_Cuts；不传给全部。" },
                saveAs: { type: "string", description: "写成这个路径（相对工程根）；缺省 <工程>/hardware/out/gerber-preview.svg。" },
                maxPx: { type: "number", description: "SVG 最长边像素，默认 760。" },
            },
            required: [],
        },
        output: {
            schema: gerberOutput,
            render: (_args, value) => {
                const result = value;
                if (!result.ok)
                    return [{ type: "text", text: "制造文件回看失败：" + result.error }];
                const lines = [
                    "制造文件：" + String(result.widthMm) + " × " + String(result.heightMm) + " mm，钻孔 " + String(result.drillHoles) + " 个（圆 " +
                        String(result.holes.round) + " · 槽 " + String(result.holes.slots) + "；Ø" + String(result.holes.smallestMm) + "–" + String(result.holes.largestMm) + " mm）",
                    "SVG：" + result.savedTo + "（" + String(Math.round(result.bytes / 1024)) + " KB）",
                ];
                for (const finding of result.findings)
                    lines.push((finding.severity === "warning" ? "注意 " : "提示 ") + finding.message + " 修法：" + finding.fix);
                for (const layer of result.layers) {
                    if (layer.segments === 0 && layer.flashes === 0 && layer.regions === 0 && layer.skipped === 0)
                        continue;
                    lines.push("层 " + layer.name + "（" + layer.kind + "）：线 " + String(layer.segments) + " · 焊盘 " + String(layer.flashes) + " · 区域 " + String(layer.regions) +
                        (layer.skipped > 0 ? " · 跳过 " + String(layer.skipped) : ""));
                }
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
                dir: "",
                savedTo: "",
                bytes: 0,
                widthMm: 0,
                heightMm: 0,
                drillHoles: 0,
                holes: { round: 0, slots: 0, smallestMm: 0, largestMm: 0, diameters: [] },
                findings: [],
                layers: [],
                notes: [],
            };
            const resolved = await resolveProjectDir(ctx, args.projectDir, exec);
            if (resolved.projectDir === "")
                return { ...empty, error: "projectDir 不能为空：从工具栏「工程」下拉里选一个，或先打开调试会话" };
            const dir = typeof args.dir === "string" && args.dir !== "" ? resolve(resolved.projectDir, args.dir) : join(resolved.projectDir, "hardware", "out", "gerbers");
            const view = readGerberSet(dir, {
                ...(Array.isArray(args.layers) && args.layers.length > 0 ? { layers: args.layers } : {}),
                ...(typeof args.maxPx === "number" ? { maxPx: args.maxPx } : {}),
            });
            if (!view.ok)
                return { ...empty, dir, error: view.error };
            const savedTo = typeof args.saveAs === "string" && args.saveAs !== "" ? resolve(resolved.projectDir, args.saveAs) : join(resolved.projectDir, "hardware", "out", "gerber-preview.svg");
            mkdirSync(dirname(savedTo), { recursive: true });
            writeFileSync(savedTo, view.svg);
            return {
                ok: true,
                error: "",
                dir: view.dir,
                savedTo,
                bytes: Buffer.byteLength(view.svg, "utf8"),
                widthMm: view.widthMm,
                heightMm: view.heightMm,
                drillHoles: view.drillHoles,
                holes: view.holes,
                findings: view.findings.map((item) => ({ ...item })),
                layers: view.layers.map((item) => ({ ...item })),
                notes: [...view.notes],
            };
        },
    };
    ctx.tools.register(gerberTool);
}
export function registerPcb3D(ctx) {
    const render3dOutput = {
        type: "object",
        additionalProperties: false,
        properties: {
            ok: { type: "boolean" },
            error: { type: "string" },
            file: { type: "string" },
            bytes: { type: "number" },
            side: { type: "string" },
            width: { type: "number" },
            height: { type: "number" },
            models: {
                type: "array",
                items: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                        ref: { type: "string" },
                        file: { type: "string" },
                        exists: { type: "boolean" },
                        bytes: { type: "number" },
                    },
                    required: ["ref", "file", "exists", "bytes"],
                },
            },
            missing: { type: "array", items: { type: "string" } },
            fixes: {
                type: "array",
                items: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                        ref: { type: "string" },
                        footprint: { type: "string" },
                        family: { type: "string" },
                        missingFile: { type: "string" },
                        note: { type: "string" },
                        candidates: {
                            type: "array",
                            items: {
                                type: "object",
                                additionalProperties: false,
                                properties: {
                                    libId: { type: "string" },
                                    stepPath: { type: "string" },
                                    has3d: { type: "boolean" },
                                    pitchMm: { type: "number" },
                                },
                                required: ["libId", "stepPath", "has3d", "pitchMm"],
                            },
                        },
                    },
                    required: ["ref", "footprint", "family", "missingFile", "note", "candidates"],
                },
            },
            notes: { type: "array", items: { type: "string" } },
        },
        required: ["ok", "error", "file", "bytes", "side", "width", "height", "models", "missing", "fixes", "notes"],
    };
    const render3dTool = {
        name: PCB_3D_TOOL,
        description: "3D 预览：用 KiCad 自带的 `kicad-cli pcb render` 把板子渲成 PNG（顶/底/左右/前后，可透视与旋转），并列出封装引用的 3D 模型里哪些文件不存在（渲染器会跳过它们，对应器件在 3D 里是空的）。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                projectDir: { type: "string", description: "工程根目录；缺省为当前调试会话的工程。" },
                boardFile: { type: "string", description: "指定 .kicad_pcb；缺省取最近一次构建的板子。" },
                side: { type: "string", enum: ["top", "bottom", "left", "right", "front", "back"], description: "从哪一侧看，默认 top。" },
                rotate: { type: "string", description: "旋转角度 X,Y,Z（度），例如 -45,0,45 得等轴视图。" },
                perspective: { type: "boolean", description: "透视投影；默认正交。" },
                width: { type: "number", description: "图片宽度，默认 1200。" },
                height: { type: "number", description: "图片高度，默认 900。" },
                quality: { type: "string", enum: ["basic", "high", "user", "job_settings"], description: "渲染质量，默认 basic。" },
                saveAs: { type: "string", description: "输出路径（相对工程根）；缺省 hardware/out/board-3d-<侧>.png。" },
                format: { type: "string", enum: ["png", "glb", "step"], description: "png 是渲染图（默认）；glb 给网页/演示；step 给机械。" },
                substModels: { type: "boolean", description: "导出时用同名 STEP/IGS 替换 VRML 模型。" },
                boardOnly: { type: "boolean", description: "只导出板体，不带元件。" },
                includeTracks: { type: "boolean", description: "导出里带上走线几何。" },
                includePads: { type: "boolean", description: "导出里带上焊盘几何。" },
            },
            required: [],
        },
        output: {
            schema: render3dOutput,
            render: (_args, value) => {
                const result = value;
                if (!result.ok)
                    return [{ type: "text", text: "3D 渲染失败：" + result.error }];
                const lines = [
                    "3D 预览：" + result.file,
                    "尺寸 " + String(result.width) + " × " + String(result.height) + " · 视角 " + result.side + " · " + String(Math.round(result.bytes / 1024)) + " KB",
                    "模型：引用 " + String(result.models.length) + " 个 · 缺文件 " + String(result.missing.length) + " 个",
                ];
                for (const item of result.missing.slice(0, 8))
                    lines.push("  缺：" + item);
                for (const fix of result.fixes) {
                    const best = fix.candidates.find((candidate) => candidate.has3d) ?? fix.candidates[0];
                    lines.push("可换：" + fix.ref + " " + fix.footprint + (best === undefined ? " → 没有同族候选" : " → " + best.libId + (best.has3d ? "（有 STEP）" : "（STEP 也缺）")));
                    if (best === undefined)
                        lines.push("  " + fix.note);
                }
                if (result.missing.length > 8)
                    lines.push("  另有 " + String(result.missing.length - 8) + " 个缺文件项");
                for (const note of result.notes)
                    lines.push("说明：" + note);
                return [{ type: "text", text: lines.join("\n") }];
            },
        },
        timeoutMs: 300_000,
        isConcurrencySafe: () => true,
        execute: async (args, exec) => {
            const empty = { ...EMPTY_RENDER3D, models: [], missing: [], fixes: [], notes: [] };
            const resolved = await resolveProjectDir(ctx, args.projectDir, exec);
            if (resolved.projectDir === "")
                return { ...empty, error: "projectDir 不能为空：从工具栏「工程」下拉里选一个，或先打开调试会话" };
            const located = locateEcadToolchain();
            if (!located.ok || located.toolchain === null)
                return { ...empty, error: "找不到 KiCad 工具链：" + located.error };
            const workspace = planEcadWorkspace(resolved.projectDir, resolveProjectLayout(resolved.projectDir).hardwareDir);
            const boardFile = pickBoard(resolved.projectDir, workspace, args.boardFile);
            if (boardFile === "")
                return { ...empty, error: "还没有可用的 .kicad_pcb：先跑一次 ecad_build，或在 KiCad 里存一次板子" };
            const output = typeof args.saveAs === "string" && args.saveAs !== "" ? resolve(resolved.projectDir, args.saveAs) : undefined;
            const exportFormat = args.format === "glb" || args.format === "step" ? args.format : "";
            if (exportFormat !== "") {
                const exported = await exportBoard3d({
                    kicadCli: located.toolchain.kicadCli,
                    model3dDir: located.toolchain.model3dDir,
                    run: async (argv, timeoutMs) => {
                        const outcome = await runCapture(ctx.subprocess, { argv: [...argv], cwd: dirname(boardFile), timeoutMs });
                        return { exitCode: outcome.exitCode ?? 1, stdout: outcome.stdout, stderr: outcome.stderr };
                    },
                }, boardFile, {
                    format: exportFormat,
                    ...(output === undefined ? {} : { output }),
                    ...(args.substModels === true ? { substModels: true } : {}),
                    ...(args.boardOnly === true ? { boardOnly: true } : {}),
                    ...(args.includeTracks === true ? { includeTracks: true } : {}),
                    ...(args.includePads === true ? { includePads: true } : {}),
                });
                return {
                    ...empty,
                    ok: exported.ok,
                    error: exported.error,
                    file: exported.file,
                    bytes: exported.bytes,
                    side: exportFormat,
                    missing: [...exported.missing],
                    notes: [...exported.notes],
                };
            }
            const result = await renderBoard3d({
                kicadCli: located.toolchain.kicadCli,
                model3dDir: located.toolchain.model3dDir,
                run: async (argv, timeoutMs) => {
                    const outcome = await runCapture(ctx.subprocess, { argv: [...argv], cwd: dirname(boardFile), timeoutMs });
                    return { exitCode: outcome.exitCode ?? 1, stdout: outcome.stdout, stderr: outcome.stderr };
                },
            }, boardFile, {
                ...(args.side === undefined ? {} : { side: args.side }),
                ...(args.rotate === undefined || args.rotate === "" ? {} : { rotate: args.rotate }),
                ...(args.perspective === true ? { perspective: true } : {}),
                ...(typeof args.width === "number" ? { width: args.width } : {}),
                ...(typeof args.height === "number" ? { height: args.height } : {}),
                ...(args.quality === undefined ? {} : { quality: args.quality }),
                ...(output === undefined ? {} : { output }),
            });
            const fixes = result.missing.length > 0 && located.toolchain.footprintDir !== ""
                ? suggestModelFixes(readFileSync(boardFile, "utf8"), boardFile, { model3dDir: located.toolchain.model3dDir, footprintDir: located.toolchain.footprintDir })
                : [];
            return {
                ...result,
                models: result.models.map((model) => ({ ...model })),
                missing: [...result.missing],
                fixes: fixes.map((fix) => ({ ...fix, candidates: fix.candidates.map((candidate) => ({ ...candidate })) })),
                notes: [...result.notes],
            };
        },
    };
    ctx.tools.register(render3dTool);
}
