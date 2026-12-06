import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { locateEcadToolchain } from "../../engine/ecad/toolchain.js";
import { connectPcbIpc } from "../../engine/ecad/pcb/ipc.js";
import { findLatestKicadBuild, planEcadWorkspace } from "../../engine/ecad/workspace.js";
import { resolveProjectDir } from "../project-dir.js";
import { resolveProjectLayout } from "../../engine/project-layout.js";
import { runPcbIpc } from "../../engine/ecad/pcb/ipc.js";
import { planWiden, applyWiden } from "../../engine/ecad/pcb/widen.js";
import { readEscapes, applyEscapes } from "../../engine/ecad/pcb/escape.js";
import { planOrthogonalize } from "../../engine/ecad/pcb/ortho.js";
import { backupBoardFile } from "../../engine/ecad/pcb/hand-sync.js";
import { EMPTY_SWAP, runSwap } from "../../engine/ecad/pcb/swap.js";
import { PCB_IPC_TOOL, PCB_ORTHO_TOOL, PCB_WIDEN_TOOL, PCB_ESCAPE_TOOL, PCB_SWAP_TOOL } from "./names.js";
import { pickBoard } from "./shared.js";
export function registerPcbIpc(ctx) {
    const ipcOutput = {
        type: "object",
        additionalProperties: false,
        properties: {
            ok: { type: "boolean" },
            error: { type: "string" },
            kind: { type: "string" },
            action: { type: "string" },
            version: { type: "string" },
            boardName: { type: "string" },
            footprints: { type: "number" },
            tracks: { type: "number" },
            vias: { type: "number" },
            zones: { type: "number" },
            nets: { type: "number" },
            applied: { type: "boolean" },
            planned: { type: "string" },
            items: { type: "array", items: { type: "string" } },
            notes: { type: "array", items: { type: "string" } },
        },
        required: ["ok", "error", "kind", "action", "version", "boardName", "footprints", "tracks", "vias", "zones", "nets", "applied", "planned", "items", "notes"],
    };
    const ipcTool = {
        name: PCB_IPC_TOOL,
        description: "在打开的 KiCad PCB 编辑器里做局部编辑：看当前板况、按位号移动元件、布一段线、加过孔、重铺铜、保存。走 KiCad 官方 IPC 接口，作用于编辑器里当前打开的那块板；默认只回计划（apply=false），要真改必须 apply=true 并给出 expectBoard 防改错板。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                action: { type: "string", enum: ["status", "inspect", "move", "route", "via", "refill", "save"], description: "要做什么：status 看板况、inspect 看元件与网络、move 移元件、route 布线、via 加过孔、refill 重铺铜、save 保存。" },
                ref: { type: "string", description: "元件位号（move 必填；inspect 可用它只看一个）。" },
                x: { type: "number", description: "位置 X（mm，move/via 用）。" },
                y: { type: "number", description: "位置 Y（mm，move/via 用）。" },
                net: { type: "string", description: "网络名（route/via 用；不写则不挂网络，KiCad 会当成无网络铜）。" },
                layer: { type: "string", description: "走线所在铜层，例如 F.Cu（route 用，默认 F.Cu）。" },
                width: { type: "number", description: "线宽（mm，route 用，默认 0.25）。" },
                points: { type: "string", description: "折线顶点，写成 \"x1,y1;x2,y2\"（mm，route 必填，至少两个点）。" },
                size: { type: "number", description: "过孔外径（mm，via 用，默认 0.6）。" },
                drill: { type: "number", description: "过孔孔径（mm，via 用，默认 0.3）。" },
                apply: { type: "boolean", description: "false（默认）只回计划；true 才真的动板子。" },
                expectBoard: { type: "string", description: "期望的活动文档名，例如 PCB1.kicad_pcb；对不上就拒绝，避免改错板子。apply=true 时建议总是给。" },
                projectDir: { type: "string", description: "工程根目录（可选；不给就用当前调试会话的工程）。用来找「最近一次构建的板子」。" },
                boardFile: { type: "string", description: "连不上 IPC 时要打开的板子；默认取本工程最近一次构建出的 .kicad_pcb。" },
                open: { type: "boolean", description: "连不上时自动用 pcbnew 打开板子并等它起来（默认 true）。不想被打开就传 false。" },
            },
            required: ["action"],
        },
        output: {
            schema: ipcOutput,
            render: (_args, value) => {
                const result = value;
                if (!result.ok)
                    return [{ type: "text", text: "KiCad IPC 失败：" + (result.kind === "" ? "" : result.kind + "：") + result.error }];
                const lines = [];
                lines.push("KiCad IPC · " + result.action + (result.boardName === "" ? "" : " · " + result.boardName));
                if (result.footprints > 0 || result.tracks > 0)
                    lines.push("元件 " + String(result.footprints) + " · 走线 " + String(result.tracks) + " · 过孔 " + String(result.vias) + " · 铺铜 " + String(result.zones) + " · 网络 " + String(result.nets));
                if (result.planned !== "")
                    lines.push((result.applied ? "已执行：" : "计划（未动板子）：") + result.planned);
                for (const item of result.items)
                    lines.push("· " + item);
                for (const note of result.notes)
                    lines.push("说明：" + note);
                return [{ type: "text", text: lines.join("\n") }];
            },
        },
        timeoutMs: 90_000,
        isConcurrencySafe: () => false,
        execute: async (args, exec) => {
            const empty = { ok: false, error: "", kind: "", action: args.action, version: "", boardName: "", footprints: 0, tracks: 0, vias: 0, zones: 0, nets: 0, applied: false, planned: "", items: [], notes: [] };
            const found = locateEcadToolchain();
            if (!found.ok || found.toolchain === null)
                return { ...empty, error: found.error + "（KiCad IPC 需要 KiCad 自带的 Python 与 kipy）", kind: "FAILED_PRECONDITION" };
            if (args.apply === true && (args.expectBoard === undefined || args.expectBoard === "")) {
                return { ...empty, error: "要真改板子就带上 expectBoard（例如 PCB1.kicad_pcb），否则可能改错文档", kind: "INVALID_ARGUMENT" };
            }
            const resolved = await resolveProjectDir(ctx, args.projectDir, exec);
            let boardFile = args.boardFile !== undefined && args.boardFile !== "" ? args.boardFile : "";
            if (boardFile === "" && resolved.projectDir !== "") {
                const workspace = planEcadWorkspace(resolved.projectDir, join(resolved.projectDir, "hardware"));
                const latest = findLatestKicadBuild(workspace);
                if (latest.ok && latest.pcbFile !== "")
                    boardFile = latest.pcbFile;
            }
            const ipcOptions = { subprocess: ctx.subprocess, python: found.toolchain.python, kicadRoot: found.toolchain.root, env: process.env };
            const connected = await connectPcbIpc({ ...ipcOptions, autoOpen: args.open !== false, boardFile });
            if (!connected.status.ok) {
                return { ...empty, error: connected.status.error, kind: connected.status.kind, notes: connected.notes.concat(["脚本：" + connected.status.script]) };
            }
            if (args.action === "status") {
                const data = connected.status.data;
                const counts = data.board?.counts ?? {};
                return { ...empty, ok: true, version: data.version ?? "", boardName: data.board?.name ?? "", footprints: counts["footprints"] ?? 0, tracks: counts["tracks"] ?? 0, vias: counts["vias"] ?? 0, zones: counts["zones"] ?? 0, nets: counts["nets"] ?? 0, notes: connected.notes };
            }
            const result = await runPcbIpc(ipcOptions, {
                action: args.action,
                ref: args.ref,
                x: args.x,
                y: args.y,
                net: args.net,
                layer: args.layer,
                width: args.width,
                points: args.points,
                size: args.size,
                drill: args.drill,
                apply: args.apply === true,
                expectBoard: args.expectBoard,
            });
            if (!result.ok)
                return { ...empty, error: result.error, kind: result.kind, notes: connected.notes.concat(["脚本：" + result.script]) };
            const data = result.data;
            const counts = data.board?.counts ?? {};
            const items = [];
            if (Array.isArray(data.selection))
                for (const item of data.selection.slice(0, 12))
                    items.push("已选中：" + item);
            if (Array.isArray(data.footprints))
                for (const fp of data.footprints.slice(0, 12))
                    items.push(JSON.stringify(fp));
            const planned = data.planned === undefined ? "" : JSON.stringify(data.planned);
            return {
                ...empty,
                ok: true,
                version: data.version ?? "",
                boardName: data.board?.name ?? "",
                footprints: counts["footprints"] ?? 0,
                tracks: counts["tracks"] ?? 0,
                vias: counts["vias"] ?? 0,
                zones: counts["zones"] ?? 0,
                nets: counts["nets"] ?? 0,
                applied: data.applied === true,
                planned,
                items,
            };
        },
    };
    ctx.tools.register(ipcTool);
}
export function registerPcbOrtho(ctx) {
    const orthoOutput = {
        type: "object",
        additionalProperties: false,
        properties: {
            ok: { type: "boolean" },
            error: { type: "string" },
            boardFile: { type: "string" },
            runs: { type: "number" },
            feasible: { type: "number" },
            kept: { type: "number" },
            diagonalMm: { type: "number" },
            totalMm: { type: "number" },
            diagonalShare: { type: "number" },
            notes: { type: "array", items: { type: "string" } },
        },
        required: ["ok", "error", "boardFile", "runs", "feasible", "kept", "diagonalMm", "totalMm", "diagonalShare", "notes"],
    };
    const orthoTool = {
        name: PCB_ORTHO_TOOL,
        description: "走线风格体检：统计斜线占比，找出「长斜线改横竖 L 形」的候选，并说明哪些被焊盘/铺铜挡住；只读，不改板子。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                projectDir: { type: "string", description: "工程根目录；缺省为当前调试会话的工程。" },
                boardFile: { type: "string", description: "指定 .kicad_pcb；缺省取最近一次构建的板子。" },
                minRunMm: { type: "number", description: "多长的斜线算「长斜线」，默认 2 mm。" },
            },
            required: [],
        },
        output: {
            schema: orthoOutput,
            render: (_args, value) => {
                const result = value;
                const share = typeof result.diagonalShare === "number" ? (result.diagonalShare * 100).toFixed(1) : "0.0";
                const lines = [
                    "走线风格：" + String(result.boardFile),
                    "斜线 " + String(result.diagonalMm.toFixed(1)) + " / " + String(result.totalMm.toFixed(1)) + " mm（占比 " + share + "%）；长斜线 " +
                        String(result.runs) + " 条，可改 L 形 " + String(result.feasible) + " 条，保留 " + String(result.kept) + " 条",
                ];
                for (const note of result.notes)
                    lines.push("说明：" + note);
                return [{ type: "text", text: lines.join("\n") }];
            },
        },
        timeoutMs: 60_000,
        isConcurrencySafe: () => true,
        execute: async (args, exec) => {
            const empty = {
                ok: false,
                error: "",
                boardFile: "",
                runs: 0,
                feasible: 0,
                kept: 0,
                diagonalMm: 0,
                totalMm: 0,
                diagonalShare: 0,
                notes: [],
            };
            const resolved = await resolveProjectDir(ctx, args.projectDir, exec);
            if (resolved.projectDir === "")
                return { ...empty, error: "projectDir 不能为空：从工具栏「工程」下拉里选一个，或先打开调试会话" };
            let boardFile = "";
            if (typeof args.boardFile === "string" && args.boardFile !== "")
                boardFile = resolve(resolved.projectDir, args.boardFile);
            else {
                const workspace = planEcadWorkspace(resolved.projectDir, join(resolved.projectDir, "hardware"));
                const latest = findLatestKicadBuild(workspace);
                if (!latest.ok || latest.pcbFile === "")
                    return { ...empty, error: latest.ok ? "还没有构建产物：先跑一次 ecad_build" : latest.error };
                boardFile = latest.pcbFile;
            }
            if (!existsSync(boardFile))
                return { ...empty, boardFile, error: "找不到板子文件：" + boardFile };
            const report = planOrthogonalize(readFileSync(boardFile, "utf8"), { minRunMm: args.minRunMm ?? 2 });
            if (!report.ok)
                return { ...empty, boardFile, error: report.error };
            return {
                ok: true,
                error: "",
                boardFile,
                runs: report.runs.length,
                feasible: report.replaced,
                kept: report.kept,
                diagonalMm: report.diagonalMm,
                totalMm: report.totalMm,
                diagonalShare: report.diagonalShare,
                notes: report.notes,
            };
        },
    };
    ctx.tools.register(orthoTool);
}
export function registerPcbWiden(ctx) {
    const widenOutput = {
        type: "object",
        additionalProperties: false,
        properties: {
            ok: { type: "boolean" },
            error: { type: "string" },
            boardFile: { type: "string" },
            targetMm: { type: "number" },
            clearanceMm: { type: "number" },
            thin: { type: "number" },
            widened: { type: "number" },
            blocked: { type: "number" },
            applied: { type: "number" },
            notes: { type: "array", items: { type: "string" } },
        },
        required: ["ok", "error", "boardFile", "targetMm", "clearanceMm", "thin", "widened", "blocked", "applied", "notes"],
    };
    const widenTool = {
        name: PCB_WIDEN_TOOL,
        description: "细走线加宽：把小于目标宽度的走线尽量补到目标宽度，几何上挤不下的如实列出来；apply 才写盘（先留 .bak）。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                projectDir: { type: "string", description: "工程根目录；缺省为当前调试会话的工程。" },
                boardFile: { type: "string", description: "指定 .kicad_pcb；缺省取最近一次构建的板子。" },
                targetMm: { type: "number", description: "目标线宽，默认 0.2 mm。" },
                clearanceMm: { type: "number", description: "判挤不下时用的间距，默认 0.2 mm。" },
                apply: { type: "boolean", description: "是否真的写回板子；默认 false 只出计划。" },
            },
            required: [],
        },
        output: {
            schema: widenOutput,
            render: (_args, value) => {
                const result = value;
                const lines = [];
                lines.push("细走线加宽：" + String(result.boardFile));
                lines.push("目标 " + String(result.targetMm) + " mm（间距 " + String(result.clearanceMm) + " mm）：细线 " +
                    String(result.thin) + " 段，可加宽 " + String(result.widened) + " 段，挤不下 " + String(result.blocked) + " 段，已写回 " +
                    String(result.applied) + " 段");
                for (const note of result.notes)
                    lines.push("说明：" + note);
                return [{ type: "text", text: lines.join("\n") }];
            },
        },
        timeoutMs: 60_000,
        isConcurrencySafe: () => true,
        execute: async (args, exec) => {
            const empty = {
                ok: false,
                error: "",
                boardFile: "",
                targetMm: args.targetMm ?? 0.2,
                clearanceMm: args.clearanceMm ?? 0.2,
                thin: 0,
                widened: 0,
                blocked: 0,
                applied: 0,
                notes: [],
            };
            const resolved = await resolveProjectDir(ctx, args.projectDir, exec);
            if (resolved.projectDir === "")
                return { ...empty, error: "projectDir 不能为空：从工具栏「工程」下拉里选一个，或先打开调试会话" };
            let boardFile = "";
            if (typeof args.boardFile === "string" && args.boardFile !== "")
                boardFile = resolve(resolved.projectDir, args.boardFile);
            else {
                const workspace = planEcadWorkspace(resolved.projectDir, join(resolved.projectDir, "hardware"));
                const latest = findLatestKicadBuild(workspace);
                if (!latest.ok || latest.pcbFile === "")
                    return { ...empty, error: latest.ok ? "还没有构建产物：先跑一次 ecad_build" : latest.error };
                boardFile = latest.pcbFile;
            }
            if (!existsSync(boardFile))
                return { ...empty, boardFile, error: "找不到板子文件：" + boardFile };
            const text = readFileSync(boardFile, "utf8");
            const plan = planWiden(text, { targetMm: empty.targetMm, clearanceMm: empty.clearanceMm });
            if (!plan.ok)
                return { ...empty, boardFile, error: plan.error };
            let applied = 0;
            if (args.apply === true && plan.widened.length > 0) {
                const backup = backupBoardFile(boardFile);
                const next = applyWiden(text, plan);
                writeFileSync(boardFile, next.text, "utf8");
                applied = next.applied;
                const notes = [...plan.notes];
                if (backup !== "")
                    notes.push("原板已备份：" + backup);
                if (next.missed > 0)
                    notes.push("有 " + String(next.missed) + " 段在计划里但没找到对应文本，未改。");
                return {
                    ok: true,
                    error: "",
                    boardFile,
                    targetMm: plan.targetMm,
                    clearanceMm: plan.clearanceMm,
                    thin: plan.thin,
                    widened: plan.widened.length,
                    blocked: plan.blocked.length,
                    applied,
                    notes,
                };
            }
            return {
                ok: true,
                error: "",
                boardFile,
                targetMm: plan.targetMm,
                clearanceMm: plan.clearanceMm,
                thin: plan.thin,
                widened: plan.widened.length,
                blocked: plan.blocked.length,
                applied: 0,
                notes: [...plan.notes],
            };
        },
    };
    ctx.tools.register(widenTool);
}
export function registerPcbEscape(ctx) {
    const escapeOutput = {
        type: "object",
        additionalProperties: false,
        properties: {
            ok: { type: "boolean" },
            error: { type: "string" },
            boardFile: { type: "string" },
            stubMm: { type: "number" },
            clearanceMm: { type: "number" },
            stubs: { type: "number" },
            skipped: { type: "number" },
            applied: { type: "number" },
            notes: { type: "array", items: { type: "string" } },
        },
        required: ["ok", "error", "boardFile", "stubMm", "clearanceMm", "stubs", "skipped", "applied", "notes"],
    };
    const escapeTool = {
        name: PCB_ESCAPE_TOOL,
        description: "焊盘逃逸短段：布线前给每个 SMD 焊盘沿长轴铺一小段同网铜，让布线器从短段末端出发，而不是斜着直接从焊盘中心拉走；apply 才写盘（先留 .bak）。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                projectDir: { type: "string", description: "工程根目录；缺省为当前调试会话的工程。" },
                boardFile: { type: "string", description: "指定 .kicad_pcb；缺省取最近一次构建的板子。" },
                stubMm: { type: "number", description: "短段长度，默认 0.8 mm。" },
                widthMm: { type: "number", description: "短段宽度，默认 0.2 mm。" },
                clearanceMm: { type: "number", description: "与其它网络的间距，默认 0.2 mm。" },
                apply: { type: "boolean", description: "是否真的写回板子；默认 false 只出计划。" },
            },
            required: [],
        },
        output: {
            schema: escapeOutput,
            render: (_args, value) => {
                const result = value;
                const lines = [];
                lines.push("焊盘逃逸短段：" + String(result.boardFile));
                lines.push("短段 " + String(result.stubMm) + " mm（间距 " + String(result.clearanceMm) + " mm）：可铺 " + String(result.stubs) + " 颗，跳过 " + String(result.skipped) + " 颗，已写回 " + String(result.applied) + " 段");
                for (const note of result.notes)
                    lines.push("说明：" + note);
                return [{ type: "text", text: lines.join("\n") }];
            },
        },
        timeoutMs: 120_000,
        isConcurrencySafe: () => true,
        execute: async (args, exec) => {
            const empty = {
                ok: false,
                error: "",
                boardFile: "",
                stubMm: args.stubMm ?? 0.8,
                clearanceMm: args.clearanceMm ?? 0.2,
                stubs: 0,
                skipped: 0,
                applied: 0,
                notes: [],
            };
            const resolved = await resolveProjectDir(ctx, args.projectDir, exec);
            if (resolved.projectDir === "")
                return { ...empty, error: "projectDir 不能为空：从工具栏「工程」下拉里选一个，或先打开调试会话" };
            let boardFile = "";
            if (typeof args.boardFile === "string" && args.boardFile !== "")
                boardFile = resolve(resolved.projectDir, args.boardFile);
            else {
                const workspace = planEcadWorkspace(resolved.projectDir, join(resolved.projectDir, "hardware"));
                const latest = findLatestKicadBuild(workspace);
                if (!latest.ok || latest.pcbFile === "")
                    return { ...empty, error: latest.ok ? "还没有构建产物：先跑一次 ecad_build" : latest.error };
                boardFile = latest.pcbFile;
            }
            if (!existsSync(boardFile))
                return { ...empty, boardFile, error: "找不到板子文件：" + boardFile };
            const plan = readEscapes(boardFile, {
                stubMm: empty.stubMm,
                widthMm: args.widthMm ?? 0.2,
                clearanceMm: empty.clearanceMm,
            });
            if (!plan.ok)
                return { ...empty, boardFile, error: plan.error };
            let applied = 0;
            const notes = [...plan.notes];
            if (args.apply === true && plan.stubs.length > 0) {
                const text = readFileSync(boardFile, "utf8");
                const backup = backupBoardFile(boardFile);
                const next = applyEscapes(text, plan);
                writeFileSync(boardFile, next.text, "utf8");
                applied = next.added;
                if (backup !== "")
                    notes.push("原板已备份：" + backup);
            }
            return {
                ok: true,
                error: "",
                boardFile,
                stubMm: plan.stubMm,
                clearanceMm: plan.clearanceMm,
                stubs: plan.stubs.length,
                skipped: plan.skipped.length,
                applied,
                notes,
            };
        },
    };
    ctx.tools.register(escapeTool);
}
export function registerPcbSwap(ctx) {
    const swapOutput = {
        type: "object",
        additionalProperties: false,
        properties: {
            ok: { type: "boolean" },
            error: { type: "string" },
            ref: { type: "string" },
            from: { type: "string" },
            to: { type: "string" },
            applied: { type: "boolean" },
            pads: { type: "number" },
            assigned: { type: "number" },
            lost: { type: "array", items: { type: "string" } },
            oldPad: {
                type: "object",
                additionalProperties: false,
                properties: { widthMm: { type: "number" }, heightMm: { type: "number" } },
                required: ["widthMm", "heightMm"],
            },
            newPad: {
                type: "object",
                additionalProperties: false,
                properties: { widthMm: { type: "number" }, heightMm: { type: "number" } },
                required: ["widthMm", "heightMm"],
            },
            modelBefore: { type: "string" },
            modelAfter: { type: "string" },
            notes: { type: "array", items: { type: "string" } },
        },
        required: ["ok", "error", "ref", "from", "to", "applied", "pads", "assigned", "lost", "oldPad", "newPad", "modelBefore", "modelAfter", "notes"],
    };
    const swapTool = {
        name: PCB_SWAP_TOOL,
        description: "换封装：把一个位号换成 KiCad 官方库里的封装（`Lib:Name`），保留位号/值/位置/旋转，并按焊盘编号把旧件的网络搬过去；默认只预演，`apply: true` 才写盘（写前留 .bak）。换封装会改焊盘尺寸与位置，附近走线不会跟着动，notes 会提醒重布。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                projectDir: { type: "string", description: "工程根目录；缺省为当前调试会话的工程。" },
                boardFile: { type: "string", description: "指定 .kicad_pcb；缺省取最近一次构建的板子。" },
                ref: { type: "string", description: "要换的位号，例如 U1。" },
                footprint: { type: "string", description: "目标封装 `Lib:Name`，例如 Package_QFP:LQFP-48_7x7mm_P0.5mm。" },
                apply: { type: "boolean", description: "true 才真的写进板子；默认只预演。" },
                footprintDir: { type: "string", description: "KiCad 封装库目录；缺省用探测到的 share/kicad/footprints。" },
            },
            required: ["ref", "footprint"],
        },
        output: {
            schema: swapOutput,
            render: (_args, value) => {
                const result = value;
                if (!result.ok)
                    return [{ type: "text", text: "换封装失败：" + result.error }];
                const lines = [
                    (result.applied ? "已换：" : "预演（未写盘）：") + result.ref + " " + result.from + " → " + result.to,
                    "焊盘 " + String(result.pads) + " 个 · 网络搬过去 " + String(result.assigned) + " 个" + (result.lost.length > 0 ? " · 丢 " + String(result.lost.length) + " 个" : ""),
                    "焊盘尺寸 " + String(result.oldPad.widthMm) + "×" + String(result.oldPad.heightMm) + " → " + String(result.newPad.widthMm) + "×" + String(result.newPad.heightMm) + " mm",
                    "3D 模型：" + (result.modelAfter === "" ? "新封装没有" : result.modelAfter),
                ];
                for (const note of result.notes)
                    lines.push("说明：" + note);
                return [{ type: "text", text: lines.join("\n") }];
            },
        },
        timeoutMs: 180_000,
        isConcurrencySafe: () => false,
        execute: async (args, exec) => {
            const empty = { ...EMPTY_SWAP, lost: [], notes: [] };
            const resolved = await resolveProjectDir(ctx, args.projectDir, exec);
            if (resolved.projectDir === "")
                return { ...empty, error: "projectDir 不能为空：从工具栏「工程」下拉里选一个，或先打开调试会话" };
            const located = locateEcadToolchain();
            if (!located.ok || located.toolchain === null)
                return { ...empty, error: "找不到 KiCad 工具链：" + located.error };
            const workspace = planEcadWorkspace(resolved.projectDir, resolveProjectLayout(resolved.projectDir).hardwareDir);
            const boardFile = pickBoard(resolved.projectDir, workspace, args.boardFile);
            if (boardFile === "")
                return { ...empty, error: "还没有可用的 .kicad_pcb：先跑一次 ecad_build" };
            const footprintDir = typeof args.footprintDir === "string" && args.footprintDir !== "" ? resolve(resolved.projectDir, args.footprintDir) : located.toolchain.footprintDir;
            if (footprintDir === "")
                return { ...empty, error: "没有找到 KiCad 封装库目录：给 footprintDir，或检查 KiCad 安装" };
            const apply = args.apply === true;
            if (apply && !existsSync(boardFile + ".bak"))
                copyFileSync(boardFile, boardFile + ".bak");
            const result = await runSwap({ python: located.toolchain.python, subprocess: ctx.subprocess, timeoutMs: 150_000 }, { boardFile, ref: args.ref ?? "", footprint: args.footprint ?? "", footprintDir, apply });
            return { ...result, lost: [...result.lost], notes: [...result.notes] };
        },
    };
    ctx.tools.register(swapTool);
}
