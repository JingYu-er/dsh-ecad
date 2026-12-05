/**
 * PCB 放置工具（S139）：把算好的落位写进 .kicad_pcb。
 *
 * 只做一件事：把落位算出来，调 KiCad 自带 python 搬元件存盘。事实源二选一：
 * circuit.json（旧路）或原理图导出的网表（工程里有 .kicad_sch 时的默认建板路径）。
 * 布线、铺铜、检查都在后面的工具里，这里不越界。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync, readdirSync } from "node:fs";
import { basename, join, dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { runCapture } from "../engine/subprocess-runner.js";
import { locateEcadToolchain } from "../engine/ecad/toolchain.js";
import { connectPcbIpc } from "../engine/ecad/pcb/ipc.js";
import { findLatestKicadBuild, planEcadWorkspace } from "../engine/ecad/tsci.js";
import { readCircuitNetlist } from "../engine/ecad/pcb/netlist.js";
import { exportSchematicNetlist } from "../engine/ecad/pcb/netlist-board.js";
import { decapGate, NO_SOURCE_ERROR, planFromSources, toPlacementPlan } from "../engine/ecad/pcb/place-source.js";
import { countCopperLayers, ensureDesignRules } from "../engine/ecad/pcb/rules.js";
import { buildApplyScript, parseApplyOutput } from "../engine/ecad/pcb/apply.js";
import { defaultSchematicFile } from "../engine/ecad/pcb/layout-check.js";
import { analyzePower } from "../engine/ecad/pcb/power-spec.js";
import { planDecapMoves } from "../engine/ecad/pcb/decap-place.js";
import { buildGeometryScript, parseGeometry } from "../engine/ecad/pcb/geometry.js";
import { planRouting } from "../engine/ecad/pcb/router.js";
import { buildTrackScript, parseTrackReport } from "../engine/ecad/pcb/tracks.js";
import { optimizeRoutes } from "../engine/ecad/pcb/route-opt.js";
import { fillZones } from "../engine/ecad/pcb/zone-fill.js";
import { mergeCollinearTracks } from "../engine/ecad/pcb/track-merge.js";
import { copperLayersOf, effectiveRouteSpec, planeAssignment, runOwnRulePlanes, runOwnRuleRouteWithRetry } from "../engine/ecad/pcb/krt-own.js";
import { routingPreset } from "../engine/ecad/pcb/fab-tier.js";
import { readBoardBox } from "../engine/ecad/dfm.js";
import { resolveProjectDir } from "./project-dir.js";
import { resolveProjectLayout } from "../engine/project-layout.js";
import { assignNetIds, krtRoot, krtStatus, krtVersion, quoteLayerNames, runKrtAutoroute, runKrtConnectedCheck } from "../engine/ecad/pcb/krt.js";
import { readPcbScene } from "../engine/ecad/pcb/scene.js";
import { readMech, writeMechDxf } from "../engine/ecad/pcb/mech.js";
import { renderPcbSvg } from "../engine/ecad/pcb/pcb-svg.js";
import { runPcbIpc } from "../engine/ecad/pcb/ipc.js";
import { applyQuotes, buildBomFromParts, readBom, renderBomCsv, renderBomMarkdown } from "../engine/ecad/bom.js";
import { findRootSchematic, readSchematic } from "../engine/schematic/model.js";
import { ensurePrices, priceCachePath, readPriceCache } from "../engine/datasheet/price.js";
import { analyzeStackup, DEFAULT_TARGETS } from "../engine/ecad/pcb/stackup.js";
import { readImpedancePlan } from "../engine/ecad/pcb/impedance.js";
import { checkNetGate } from "../engine/ecad/netgate.js";
import { analyzeEmc } from "../engine/ecad/pcb/emc.js";
import { readEmcDeep } from "../engine/ecad/pcb/emc-deep.js";
import { readLayout } from "../engine/ecad/pcb/layout-check.js";
import { readRouting } from "../engine/ecad/pcb/routing.js";
import { readReference } from "../engine/ecad/pcb/reference.js";
import { readBuses } from "../engine/ecad/pcb/bus.js";
import { readSilk } from "../engine/ecad/pcb/silk.js";
import { compareCandidates } from "../engine/ecad/pcb/candidates.js";
import { planWiden, applyWiden } from "../engine/ecad/pcb/widen.js";
import { readEscapes, applyEscapes } from "../engine/ecad/pcb/escape.js";
import { planOrthogonalize } from "../engine/ecad/pcb/ortho.js";
import { backupBoardFile } from "../engine/ecad/pcb/hand-sync.js";
import { readDiff, renderDiffHtml, renderDiffSvg, writeDiffSvgs } from "../engine/ecad/pcb/diff.js";
import { EMPTY_LAYERS, exportLayerSvgs } from "../engine/ecad/pcb/layers.js";
import { readLinks } from "../engine/ecad/pcb/links.js";
import { readGerberSet } from "../engine/ecad/pcb/gerber.js";
import { collectBriefFacts, renderBrief, renderMrd, renderPrd, writeBriefs } from "../engine/ecad/brief.js";
import { analyzePowerBudget } from "../engine/ecad/pcb/power.js";
import { EMPTY_RENDER3D, exportBoard3d, renderBoard3d } from "../engine/ecad/pcb/render3d.js";
import { suggestModelFixes } from "../engine/ecad/pcb/model-fix.js";
import { EMPTY_SWAP, runSwap } from "../engine/ecad/pcb/swap.js";
export const PCB_PLACE_TOOL = "ecad_pcb_place";
export const PCB_ROUTE_TOOL = "ecad_pcb_route";
export const PCB_AUTOROUTE_TOOL = "ecad_pcb_autoroute";
export const PCB_IPC_TOOL = "ecad_pcb_ipc";
export const PCB_3D_TOOL = "ecad_pcb_3d";
export const PCB_SWAP_TOOL = "ecad_pcb_swap";
export const PCB_RENDER_TOOL = "ecad_pcb_render";
export const PCB_BOM_TOOL = "ecad_bom";
export const PCB_STACKUP_TOOL = "ecad_stackup";
export const PCB_IMPEDANCE_TOOL = "ecad_impedance";
export const PCB_NETGATE_TOOL = "ecad_netgate";
export const PCB_BRIEF_TOOL = "ecad_brief";
export const PCB_POWER_TOOL = "ecad_power";
export const PCB_EMC_TOOL = "ecad_emc";
export const PCB_MECH_TOOL = "ecad_mech";
export const PCB_LINKS_TOOL = "ecad_pcb_links";
export const PCB_LAYOUT_TOOL = "ecad_pcb_layout";
export const PCB_ROUTING_TOOL = "ecad_pcb_routing";
/** 双向参考面复核（S231）：走线是否跨参考缺口、过孔是否贴平面边缘。 */
export const PCB_REFERENCE_TOOL = "ecad_pcb_reference";
export const PCB_BUS_TOOL = "ecad_pcb_bus";
export const PCB_SILK_TOOL = "ecad_pcb_silk";
export const PCB_CANDIDATES_TOOL = "ecad_pcb_candidates";
export const PCB_WIDEN_TOOL = "ecad_pcb_widen";
export const PCB_ESCAPE_TOOL = "ecad_pcb_escape";
export const PCB_ORTHO_TOOL = "ecad_pcb_ortho";
/** 改前改后对比（S232）：逐层列新增/删除的走线与过孔，并写同原点叠图。 */
export const PCB_DIFF_TOOL = "ecad_pcb_diff";
/** 逐层物理图：每层一张，同原点同比例（S230）。 */
export const PCB_LAYERS_TOOL = "ecad_pcb_layers";
export const PCB_GERBER_TOOL = "ecad_pcb_gerber";
const output = {
    type: "object",
    additionalProperties: false,
    properties: {
        ok: { type: "boolean" },
        error: { type: "string" },
        boardFile: { type: "string" },
        moved: { type: "number" },
        missing: { type: "array", items: { type: "string" } },
        removedTracks: { type: "number" },
        parts: { type: "number" },
        boardWidth: { type: "number" },
        boardHeight: { type: "number" },
        notes: { type: "array", items: { type: "string" } },
    },
    required: ["ok", "error", "boardFile", "moved", "missing", "removedTracks", "parts", "boardWidth", "boardHeight", "notes"],
};
/** 选板子：显式路径优先；没有就看 hardware/kicad，再退到最近一次构建的产物（tscircuit 把板子写在 circuit/dist 下）。 */
function pickBoard(projectDir, workspace, explicit) {
    if (explicit !== undefined && explicit !== "")
        return resolve(projectDir, explicit);
    const direct = newestFile(workspace.kicadDir, /\.kicad_pcb$/u);
    if (direct !== "")
        return direct;
    try {
        return findLatestKicadBuild(workspace)?.pcbFile ?? "";
    }
    catch {
        return "";
    }
}
/** 找摆放要用的原理图：显式路径 > 硬件目录 > hardware/schematic（手绘层）> 工程根。 */
function locatePlaceSchematic(projectDir, hardwareDir, explicit) {
    if (typeof explicit === "string" && explicit !== "")
        return resolve(projectDir, explicit);
    return findRootSchematic(hardwareDir) ?? findRootSchematic(join(hardwareDir, "schematic")) ?? findRootSchematic(projectDir) ?? "";
}
function newestFile(dir, pattern, depth = 3) {
    if (!existsSync(dir))
        return "";
    let best = "";
    let bestTime = -1;
    const walk = (current, level) => {
        if (level > depth)
            return;
        let entries;
        try {
            entries = readdirSync(current);
        }
        catch {
            return;
        }
        for (const name of entries) {
            const full = join(current, name);
            let stat;
            try {
                stat = statSync(full);
            }
            catch {
                continue;
            }
            if (stat.isDirectory()) {
                if (name === "node_modules" || name === ".history")
                    continue;
                walk(full, level + 1);
                continue;
            }
            if (!pattern.test(name))
                continue;
            if (stat.mtimeMs > bestTime) {
                bestTime = stat.mtimeMs;
                best = full;
            }
        }
    };
    walk(dir, 0);
    return best;
}
const autorouteOutput = {
    type: "object",
    additionalProperties: false,
    properties: {
        ok: { type: "boolean" },
        error: { type: "string" },
        dryRun: { type: "boolean" },
        boardFile: { type: "string" },
        output: { type: "string" },
        engine: { type: "string" },
        seconds: { type: "number" },
        openNets: { type: "number", description: "未连接网络数；-1 表示引擎没报" },
        steps: {
            type: "array",
            items: {
                type: "object",
                additionalProperties: false,
                properties: { tag: { type: "string" }, tool: { type: "string" }, what: { type: "string" }, why: { type: "string" }, optional: { type: "boolean" } },
                required: ["tag", "tool", "what", "why", "optional"],
            },
        },
        warnings: { type: "array", items: { type: "string" } },
        notes: { type: "array", items: { type: "string" } },
        clearance: {
            type: "object",
            description: "间距对账：请求值、引擎自报的最小值，以及是否降档；只对 strategy=own 有意义。",
            additionalProperties: false,
            properties: {
                requestedMm: { type: "number" },
                minUsedMm: { type: "number", description: "引擎自报的最小间距；-1 表示它没报" },
                shortfall: { type: "boolean" },
            },
            required: ["requestedMm", "minUsedMm", "shortfall"],
        },
    },
    required: ["ok", "error", "dryRun", "boardFile", "output", "engine", "seconds", "openNets", "steps", "warnings", "notes"],
};
function formatBuses(report) {
    const lines = [];
    lines.push("总线体检：" + report.boardFile);
    lines.push("输入：平行线束 " + String(report.groups.length) + " 组，电源主干 " + String(report.trunks.length) + " 条");
    for (const group of report.groups.slice(0, 10)) {
        lines.push("· " + group.layer + " " + String(group.angleDeg) + "° ×" + String(group.lines) + "（" + group.net + "）间距 " +
            group.spacingMm.join(" / ") + " mm，差 " + String(group.unevenMm) + " mm");
    }
    for (const trunk of report.trunks.slice(0, 6)) {
        lines.push("· 主干 " + trunk.net + " " + trunk.layer + "：" + String(trunk.dominantMm) + " mm（" + String(trunk.total) + " 段，细段 " + String(trunk.narrow) + "）");
    }
    for (const finding of report.findings) {
        lines.push("[" + finding.severity + "] " + finding.message + (finding.fix === "" ? "" : " → " + finding.fix));
    }
    return lines.join("\n");
}
export function registerPcbTools(ctx) {
    const tool = {
        name: PCB_PLACE_TOOL,
        description: "按网表算落位，再调 KiCad 自带 python 把元件搬进 .kicad_pcb：有 circuit.json 走旧路，没有就从 .kicad_sch 导网表再用 planBoard 落位；默认清掉旧走线（重新放置后它们已失效）。只放置，不布线、不铺铜。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                projectDir: { type: "string", description: "工程根目录；缺省为会话工作目录。" },
                boardFile: { type: "string", description: "指定要改的 .kicad_pcb；缺省取 hardware/kicad 下最新的一份。" },
                keepTracks: { type: "boolean", description: "保留既有走线（默认 false：重新放置会清掉）。" },
                refineDecaps: {
                    type: "boolean",
                    description: "放置后把去耦电容拉到它服务的电源脚旁边（默认 true；需要原理图才能认出电源输入脚）。",
                },
                schematicFile: { type: "string", description: "指定 .kicad_sch；缺省在板子旁边与 hardware/schematic 里找。" },
            },
            required: [],
        },
        output: {
            schema: output,
            render: (_args, value) => {
                const result = value;
                if (!result.ok)
                    return [{ type: "text", text: "放置未执行：" + result.error }];
                const lines = [
                    "放置完成：搬了 " + String(result.moved) + " / " + String(result.parts) + " 个元件，板框 " + String(result.boardWidth) + "×" + String(result.boardHeight) + " mm",
                    "板文件：" + result.boardFile,
                    "清掉的旧走线：" + String(result.removedTracks) + " 条",
                ];
                if (result.missing.length > 0)
                    lines.push("板上找不到的位号：" + result.missing.join("、"));
                for (const note of result.notes)
                    lines.push("说明：" + note);
                return [{ type: "text", text: lines.join("\n") }];
            },
        },
        timeoutMs: 120_000,
        isConcurrencySafe: () => true,
        execute: async (args, exec) => {
            const empty = { ok: false, error: "", boardFile: "", moved: 0, missing: [], removedTracks: 0, parts: 0, boardWidth: 0, boardHeight: 0, notes: [] };
            const resolved = await resolveProjectDir(ctx, args.projectDir, exec);
            if (resolved.projectDir === "")
                return { ...empty, error: "projectDir 不能为空：从工具栏「工程」下拉里选一个，或先打开调试会话" };
            const located = locateEcadToolchain();
            if (located.toolchain === null)
                return { ...empty, error: located.error };
            const workspace = planEcadWorkspace(resolved.projectDir, join(resolved.projectDir, "hardware"));
            const circuitFile = newestFile(workspace.circuitDir, /^circuit\.json$/u);
            const boardFile = pickBoard(resolved.projectDir, workspace, args.boardFile);
            if (boardFile === "" || !existsSync(boardFile))
                return { ...empty, error: "还没有 .kicad_pcb：先跑一次 ecad_build，或传 boardFile 指定板子" };
            // 板框以 KiCad 画的那块为准：circuit.json 的尺寸与网表估的尺寸都可能和实际不一致。
            const box = readBoardBox(readFileSync(boardFile, "utf8"));
            const boardBox = box === null ? null : { x0Mm: box.x0, y0Mm: box.y0, widthMm: box.x1 - box.x0, heightMm: box.y1 - box.y0 };
            // 事实源二选一：有 circuit.json 走旧路；否则从原理图导网表，用同一套 planBoard 落位。
            const placeSchematic = locatePlaceSchematic(resolved.projectDir, workspace.root, args.schematicFile);
            let netlistText = "";
            if (circuitFile === "") {
                if (placeSchematic === "")
                    return { ...empty, error: NO_SOURCE_ERROR };
                const netFile = join(tmpdir(), "dsh-ecad-place-" + String(Date.now()) + ".net");
                const exported = await exportSchematicNetlist({
                    subprocess: ctx.subprocess,
                    toolchain: located.toolchain,
                    schematicFile: placeSchematic,
                    outNet: netFile,
                    timeoutMs: 180_000,
                    signal: exec.signal,
                });
                if (!exported.ok)
                    return { ...empty, boardFile, error: "导网表失败：" + exported.error };
                netlistText = existsSync(netFile) ? readFileSync(netFile, "utf8") : "";
            }
            const planned = planFromSources({
                circuitJsonText: circuitFile === "" ? "" : readFileSync(circuitFile, "utf8"),
                netlistText,
                board: boardBox,
            });
            if (!planned.ok)
                return { ...empty, boardFile, error: planned.error };
            const plan = toPlacementPlan(planned);
            copyFileSync(boardFile, boardFile + ".bak");
            const script = buildApplyScript({ plan, boardFile, keepTracks: args.keepTracks === true });
            const scriptFile = join(tmpdir(), "dsh-ecad-place-" + String(Date.now()) + ".py");
            writeFileSync(scriptFile, script, "utf8");
            const payload = JSON.stringify({ boardFile, keepTracks: args.keepTracks === true, items: plan.items, board: plan.board });
            const resultFile = join(tmpdir(), "dsh-ecad-place-" + String(Date.now()) + ".json");
            const run = await runCapture(ctx.subprocess, {
                argv: [located.toolchain.python, scriptFile, payload, resultFile],
                cwd: dirname(boardFile),
                env: located.toolchain.env,
                timeoutMs: 90_000,
                maxBytes: 256_000,
                signal: exec.signal,
            });
            if (run.exitCode !== 0) {
                return { ...empty, boardFile, error: "KiCad python 执行失败：" + (run.stderr === "" ? run.stdout : run.stderr).slice(-400) };
            }
            const parsedText = existsSync(resultFile) ? readFileSync(resultFile, "utf8") : "";
            const parsed = parseApplyOutput(parsedText);
            if (!parsed.ok)
                return { ...empty, boardFile, error: "没读到放置结果：脚本没有写出结果文件（板子可能已被锁定或路径不可写）" };
            const notes = [...planned.notes];
            // 板子落下来之后焊盘坐标才知道：把去耦电容拉到它服务的电源脚旁边。
            // 挪一次会改变几何，可能空出更好的位置，所以最多重排四轮、直到没有可挪的。
            if (args.refineDecaps !== false) {
                const decapSchematic = placeSchematic === "" ? defaultSchematicFile(boardFile) : placeSchematic;
                if (decapSchematic !== "" && placeSchematic === "")
                    notes.push("去耦落位用了板子旁边的原理图：" + basename(decapSchematic));
                // 网表模式常常只有板子没有原理图：没有电源脚数据就跳过，并写一句说明。
                const decapReady = decapGate({ enabled: true, schematicFile: decapSchematic, source: planned.source });
                if (decapReady.note !== "")
                    notes.push(decapReady.note);
                let total = 0;
                const movedRefs = [];
                for (let pass = 0; decapReady.run && pass < 3; pass += 1) {
                    const text = readFileSync(boardFile, "utf8");
                    const decap = planDecapMoves(text, {
                        ...(decapSchematic === "" ? {} : { schematicFile: decapSchematic }),
                        ...(movedRefs.length === 0 ? {} : { skipRefs: movedRefs }),
                    });
                    if (pass === 0)
                        notes.push(...decap.notes);
                    if (decap.moves.length === 0)
                        break;
                    const items = decap.moves.map((move) => ({ ref: move.ref, x: move.to.x, y: move.to.y, rotation: 0, kind: "passive" }));
                    const refineScript = buildApplyScript({
                        plan: { ok: true, error: "", board: plan.board, items, unplaced: [], notes: [] },
                        boardFile,
                        keepTracks: true,
                    });
                    const stamp = String(Date.now()) + "-" + String(pass);
                    const refineFile = join(tmpdir(), "dsh-ecad-decap-" + stamp + ".py");
                    writeFileSync(refineFile, refineScript, "utf8");
                    const refineResult = join(tmpdir(), "dsh-ecad-decap-" + stamp + ".json");
                    const refineRun = await runCapture(ctx.subprocess, {
                        argv: [located.toolchain.python, refineFile, JSON.stringify({ boardFile, keepTracks: true, items, board: plan.board }), refineResult],
                        cwd: dirname(boardFile),
                        env: located.toolchain.env,
                        timeoutMs: 60_000,
                        maxBytes: 128_000,
                        signal: exec.signal,
                    });
                    if (refineRun.exitCode !== 0) {
                        notes.push("去耦拉近没执行成功：" + (refineRun.stderr === "" ? refineRun.stdout : refineRun.stderr).slice(-200));
                        break;
                    }
                    const moved = parseApplyOutput(existsSync(refineResult) ? readFileSync(refineResult, "utf8") : "");
                    if (!moved.ok) {
                        notes.push("去耦落位结果没读到：位置可能没写进板子");
                        break;
                    }
                    total += decap.moves.length;
                    for (const move of decap.moves)
                        movedRefs.push(move.ref);
                    if (pass > 0)
                        notes.push("第 " + String(pass + 1) + " 轮又挪了 " + String(decap.moves.length) + " 颗");
                }
                if (total > 0)
                    notes.push("去耦落位合计：" + String(total) + " 颗次");
            }
            return {
                ok: true,
                error: "",
                boardFile,
                moved: parsed.moved,
                missing: parsed.missing,
                removedTracks: parsed.removedTracks,
                parts: plan.items.length,
                boardWidth: plan.board.width,
                boardHeight: plan.board.height,
                notes,
            };
        },
    };
    ctx.tools.register(tool);
    const routeTool = {
        name: PCB_ROUTE_TOOL,
        description: "实验性的自研布线器：在已放置的板上按网络把焊盘用最近邻链连起来并尝试补 GND 铺铜。已被 ecad_pcb_autoroute 取代，保留用于对照与无引擎时的兜底。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                projectDir: { type: "string", description: "工程根目录；缺省为会话工作目录。" },
                boardFile: { type: "string", description: "显式指定 .kicad_pcb；缺省取最近一次构建产物。" },
                keepTracks: { type: "boolean", description: "保留板上的既有走线；默认清掉（重新布线前它们多半已失效）。" },
                nets: { type: "array", items: { type: "string" }, description: "要布的网络名；缺省用 GND/VCC/3V3/5V/VBUS 这些常见电源网。" },
                apply: { type: "boolean", description: "真的写进板子；默认只预览（先算段数与走向，不改文件）。" },
                optimize: { type: "boolean", description: "线形后处理：45° 合法化、共线合并、清理悬浮过孔；默认开，传 false 看原始栅格结果。" },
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
                    boardFile: { type: "string" },
                    tracks: { type: "number" },
                    vias: { type: "number" },
                    nets: { type: "array", items: { type: "object", additionalProperties: false, properties: { net: { type: "string" }, pads: { type: "number" }, segments: { type: "number" } }, required: ["net", "pads", "segments"] } },
                    plane: { type: "string" },
                    notes: { type: "array", items: { type: "string" } },
                },
                required: ["ok", "error", "boardFile", "tracks", "vias", "nets", "plane", "notes"],
            },
            render: (_args, value) => {
                const result = value;
                if (!result.ok)
                    return [{ type: "text", text: "布线未执行：" + result.error }];
                const lines = ["已布 " + String(result.tracks) + " 段电源与地，过孔 " + String(result.vias) + " 个"];
                for (const item of result.nets)
                    lines.push("- " + item.net + "：" + String(item.segments) + " 段");
                lines.push(result.plane === "" ? "铺铜：未写入（见提示）" : "铺铜：" + result.plane);
                for (const note of result.notes)
                    lines.push("· " + note);
                return [{ type: "text", text: lines.join("\n") }];
            },
        },
        timeoutMs: 180_000,
        isConcurrencySafe: () => false,
        execute: async (args, exec) => {
            const empty = { ok: false, error: "", boardFile: "", tracks: 0, vias: 0, nets: [], plane: "", notes: [] };
            const resolved = await resolveProjectDir(ctx, args.projectDir, exec);
            if (resolved.projectDir === "")
                return { ...empty, error: "projectDir 不能为空：从工具栏「工程」下拉里选一个，或先打开调试会话" };
            const located = locateEcadToolchain();
            if (located.toolchain === null)
                return { ...empty, error: located.error };
            const workspace = planEcadWorkspace(resolved.projectDir, join(resolved.projectDir, "hardware"));
            const boardFile = args.boardFile !== undefined && args.boardFile !== ""
                ? args.boardFile
                : pickBoard(resolved.projectDir, workspace);
            if (boardFile === "" || !existsSync(boardFile))
                return { ...empty, error: "还没有可用的 .kicad_pcb：先跑 ecad_build 或 ecad_pcb_place" };
            const notes = [];
            const geometryScript = join(tmpdir(), "dsh-ecad-geo-" + String(Date.now()) + ".py");
            writeFileSync(geometryScript, buildGeometryScript(boardFile), "utf8");
            const geoRun = await runCapture(ctx.subprocess, {
                argv: [located.toolchain.python, geometryScript],
                cwd: resolved.projectDir,
                timeoutMs: 60_000,
                maxBytes: 64 << 20,
                signal: exec.signal,
            });
            if (geoRun.exitCode !== 0)
                return { ...empty, boardFile, error: "读取板子几何失败：" + (geoRun.stderr === "" ? geoRun.stdout : geoRun.stderr).slice(-300) };
            const geometry = parseGeometry(geoRun.stdout);
            if (!geometry.ok)
                return { ...empty, boardFile, error: geometry.error };
            const wanted = args.nets ?? [];
            const plan = planRouting(geometry, {
                resolutionMm: 0.25,
                onlyPower: wanted.length === 0,
                maxPadsPerNet: 24,
                singleLayer: args.singleLayer === true,
            });
            if (!plan.ok)
                return { ...empty, boardFile, error: plan.error };
            const keep = wanted.length === 0 ? plan.segments : plan.segments.filter((segment) => wanted.includes(segment.net));
            const keepVias = wanted.length === 0 ? plan.vias : plan.vias.filter((via) => wanted.includes(via.net));
            const optimized = args.optimize === false
                ? { segments: keep, vias: keepVias, notes: ["按原始栅格结果输出（optimize: false）：线形可能带锯齿"], diagonalRatio: 0 }
                : optimizeRoutes(keep, keepVias);
            const routed = optimized.segments;
            const routedVias = optimized.vias;
            if (args.optimize !== false) {
                notes.push("线形后处理：45° 段占比 " + (optimized.diagonalRatio * 100).toFixed(0) + "%");
                for (const note of optimized.notes)
                    notes.push(note);
            }
            if (args.apply === true && routed.length > 0) {
                copyFileSync(boardFile, boardFile + ".bak");
                const trackScript = join(tmpdir(), "dsh-ecad-tracks-" + String(Date.now()) + ".py");
                writeFileSync(trackScript, buildTrackScript(boardFile, routed, false, routedVias), "utf8");
                const trackResult = join(tmpdir(), "dsh-ecad-tracks-" + String(Date.now()) + ".json");
                const trackPayload = join(tmpdir(), "dsh-ecad-tracks-" + String(Date.now()) + ".payload.json");
                writeFileSync(trackPayload, JSON.stringify({ boardFile, segments: routed, vias: routedVias, dryRun: false }), "utf8");
                const trackRun = await runCapture(ctx.subprocess, {
                    argv: [located.toolchain.python, trackScript, trackPayload, trackResult],
                    cwd: resolved.projectDir,
                    timeoutMs: 120_000,
                    maxBytes: 1 << 20,
                    signal: exec.signal,
                });
                if (trackRun.exitCode !== 0)
                    return { ...empty, boardFile, error: "写走线失败：" + (trackRun.stderr === "" ? trackRun.stdout : trackRun.stderr).slice(-300) };
                const report = parseTrackReport(existsSync(trackResult) ? readFileSync(trackResult, "utf8") : "");
                if (!report.ok)
                    return { ...empty, boardFile, error: report.error };
                notes.push("已写入 " + String(report.added) + " 段走线、" + String(report.vias) + " 个过孔（原文件留 .bak）");
                notes.push("写完请跑 ecad_check：栅格布线仍有短接风险，必须过 DRC 才算数");
            }
            else {
                notes.push("预览模式：只算路径不写板；确认无误后传 apply: true");
            }
            for (const item of plan.notes)
                notes.push(item);
            const nets = plan.nets.map((item) => ({ net: item.net, pads: item.pads, segments: item.segments }));
            return {
                ok: true,
                error: "",
                boardFile,
                tracks: keep.length,
                vias: keepVias.length,
                nets,
                plane: "",
                notes: [...notes, ...(plan.unrouted.length > 0 ? ["未布通：" + plan.unrouted.join("、")] : [])],
            };
        },
    };
    ctx.tools.register(routeTool);
    const autorouteTool = {
        name: PCB_AUTOROUTE_TOOL,
        description: "用 KiCadRoutingTools（Rust 网格布线器）给已放置的板布线：铺平面、QFN/BGA 扇出、差分与等长、逐网布线，并回报未连接数。默认只出计划不写板。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                projectDir: { type: "string", description: "工程根目录；缺省为会话工作目录。" },
                boardFile: { type: "string", description: "指定 .kicad_pcb；缺省取 hardware/kicad 下最新的一份。" },
                dryRun: { type: "boolean", description: "只出计划、不写板；默认 true。" },
                normalize: { type: "boolean", description: "先给层名补引号（tscircuit 导出的板子需要）；默认 true。" },
                apply: { type: "boolean", description: "把布好的板子写回原文件（先备份 .bak）；默认 false 只写到 <板名>.auto.kicad_pcb。" },
                strategy: { type: "string", enum: ["krt", "own"], description: "krt = 引擎自带的整套 autoroute（默认）；own = 用我们自己的规则直接调 route.py（显式线宽/间距/电源网/45° 平滑）。" },
                nets: { type: "array", items: { type: "string" }, description: "strategy=own 时要布的网络；缺省交给引擎按全部网络处理（耗时长）。" },
                ordering: { type: "string", enum: ["mps", "inside_out"], description: "strategy=own 的网络排序：mps（默认，先布大网）/ inside_out（由内向外）。" },
                strictSizes: { type: "boolean", description: "strategy=own 时要求引擎不交付低于请求尺寸的板子（route.py 的 --strict-sizes）：细间距焊盘出口挤不下就整次失败，而不是悄悄降档。" },
                turnCost: { type: "number", description: "拐弯代价，引擎默认 1000；调高（如 4000）能减少 S 形折，代价是未连接数可能略升。" },
                directionPreferenceCost: { type: "number", description: "偏离首选方向的代价，引擎默认 250。" },
            },
            required: [],
        },
        output: {
            schema: autorouteOutput,
            render: (_args, value) => {
                const result = value;
                if (!result.ok)
                    return [{ type: "text", text: "布线未完成：" + result.error }];
                const lines = [];
                lines.push((result.dryRun ? "布线计划" : "布线完成") + "：" + result.engine + " · " + String(result.seconds) + " 秒" + (result.openNets < 0 ? "" : " · 未连接 " + String(result.openNets)));
                lines.push("输入板：" + result.boardFile);
                if (result.output !== "")
                    lines.push("输出板：" + result.output);
                for (const step of result.steps)
                    lines.push("- " + step.tag + "：" + step.what + (step.why === "" ? "" : "（" + step.why + "）"));
                for (const note of result.notes)
                    lines.push("说明：" + note);
                for (const warning of result.warnings.slice(0, 5))
                    lines.push("告警：" + warning);
                return [{ type: "text", text: lines.join("\n") }];
            },
        },
        timeoutMs: 1_900_000,
        isConcurrencySafe: () => false,
        execute: async (args, exec) => {
            const empty = { ok: false, error: "", dryRun: args.dryRun !== false, boardFile: "", output: "", engine: "", seconds: 0, openNets: -1, steps: [], warnings: [], notes: [] };
            const resolved = await resolveProjectDir(ctx, args.projectDir, exec);
            if (resolved.projectDir === "")
                return { ...empty, error: "projectDir 不能为空：从工具栏「工程」下拉里选一个，或先打开调试会话" };
            const root = krtRoot();
            const status = krtStatus(root);
            if (!status.ok)
                return { ...empty, error: status.error + "（可用 DSH_ECAD_KRT_ROOT 指定目录）" };
            const located = locateEcadToolchain();
            if (located.toolchain === null)
                return { ...empty, error: located.error };
            const workspace = planEcadWorkspace(resolved.projectDir, join(resolved.projectDir, "hardware"));
            const board = pickBoard(resolved.projectDir, workspace, args.boardFile);
            if (board === "" || !existsSync(board))
                return { ...empty, error: "还没有 .kicad_pcb：先构建，或传 boardFile 指定板子" };
            const notes = [];
            // 布线器从 DSN 读间距与线宽，DSN 又取自网络类；先抬到工艺下限，避免「合规于 0.09、违规于 0.2」（S149）。
            // 规则必须落在**板子所在目录**：KiCadRoutingTools 只认「输入板同名的 .kicad_pro」（#441），
            // 拿 workspace/kicad 的工程去对齐，布线器看不到，会退回 stock netclass（0.1 mm 线、0.15 mm 孔）。
            const boardDir = dirname(board);
            let rules = ensureDesignRules(boardDir);
            if (!rules.ok && boardDir !== workspace.kicadDir)
                rules = ensureDesignRules(workspace.kicadDir);
            if (!rules.ok)
                notes.push("设计规则未对齐：" + rules.error);
            else
                notes.push("设计规则按 " + String(countCopperLayers(boardDir)) + " 层嘉立创常规档：间距 "
                    + String(rules.floor.clearanceMm) + " mm、线宽 " + String(rules.floor.trackWidthMm) + " mm"
                    + (rules.changed.length === 0 ? "（已是该档）" : "（抬升：" + rules.changed.join("、") + "）"));
            let input = board;
            if (args.normalize !== false) {
                const normalized = quoteLayerNames(readFileSync(board, "utf8"));
                // tscircuit 的板子只有焊盘内联网络、没有顶层网络表，布线器会当成「0 个网络」（S208）。
                const nets = assignNetIds(normalized.text);
                input = board.replace(/\.kicad_pcb$/u, ".norm.kicad_pcb");
                writeFileSync(input, nets.text);
                if (normalized.quoted > 0)
                    notes.push("层名补引号：" + String(normalized.quoted) + " 处（引擎只认带引号的写法）");
                if (nets.nets > 0 && nets.text !== normalized.text)
                    notes.push("补网络表：" + String(nets.nets) + " 个网络（板子里只有焊盘内联网络，没有顶层声明）");
            }
            const outFile = board.replace(/\.kicad_pcb$/u, ".auto.kicad_pcb");
            // 引擎按「输入/输出板同名的 .kicad_pro」取 DRC 下限；板子改过名（.norm / .auto）就退回 stock 规则（#441）。
            // 工程文件按同名补齐，布线才按 0.2 mm 档走，不然过孔用 0.15 mm 钻、0.25 mm 盘，DRC 全红。
            if (rules.ok && rules.file !== "") {
                for (const target of [input, outFile]) {
                    const pro = target.replace(/\.kicad_pcb$/u, ".kicad_pro");
                    if (!existsSync(pro))
                        copyFileSync(rules.file, pro);
                }
            }
            // 布线器会把设置写回 .kicad_pro，布线后再抬一次，后续 DRC 才按工艺下限判。
            const restoreRules = () => {
                const again = ensureDesignRules(workspace.kicadDir, rules.floor);
                if (again.changed.length > 0)
                    notes.push("布线器重写了网络类，已按同一档再次对齐：" + again.changed.join("、"));
            };
            if (args.strategy === "own") {
                const preset = routingPreset(copperLayersOf(readFileSync(input, "utf8")));
                // 板子自己的 NetClass 比预设更严时按板子走（S200）。
                const spec = effectiveRouteSpec(input, preset);
                notes.push(...spec.notes);
                const ownOut = board.replace(/\.kicad_pcb$/u, ".own.kicad_pcb");
                // 4/6 层先铺平面（GND → In1，电源 → In2），再在 F/B 上布信号（S198）。
                let routeInput = input;
                if (preset.layers >= 4) {
                    const planeOut = board.replace(/\.kicad_pcb$/u, ".own-plane.kicad_pcb");
                    // 哪一层铺哪个网由焊盘数决定：地固定 In1，电源取焊盘最多的那个（S199）。
                    const assignment = planeAssignment(readFileSync(input, "utf8"), preset.layers);
                    const planes = await runOwnRulePlanes({
                        subprocess: ctx.subprocess,
                        runtime: { root, python: located.toolchain.python },
                        inputPcb: input,
                        outputPcb: planeOut,
                        options: {
                            trackWidthMm: spec.trackWidthMm,
                            clearanceMm: spec.clearanceMm,
                            powerNets: ["*GND*", "*VCC*", "*VDD*", "*3V3*", "*5V*", "*VBUS*", "*VBAT*"],
                            powerWidthMm: preset.powerWidthMm,
                            viaSizeMm: spec.viaDiameterMm,
                            viaDrillMm: spec.viaDrillMm,
                        },
                        planeNets: assignment.nets.length > 0 ? assignment.nets : ["GND"],
                        planeLayers: assignment.layers.length > 0 ? assignment.layers : ["In1.Cu"],
                        signal: exec.signal,
                    });
                    if (planes.ok) {
                        routeInput = planes.output;
                        notes.push("平面：" + planes.zones.map((zone) => zone.net + "→" + zone.layer).join("、") + "（" + String(planes.seconds) + " s）");
                    }
                    else {
                        notes.push("平面没铺成，退回全外层布线：" + planes.error);
                    }
                }
                const own = await runOwnRuleRouteWithRetry({
                    subprocess: ctx.subprocess,
                    runtime: { root, python: located.toolchain.python },
                    inputPcb: routeInput,
                    outputPcb: ownOut,
                    options: {
                        trackWidthMm: spec.trackWidthMm,
                        clearanceMm: spec.clearanceMm,
                        powerNets: ["*GND*", "*VCC*", "*VDD*", "*3V3*", "*5V*", "*VBUS*", "*VBAT*"],
                        powerWidthMm: preset.powerWidthMm,
                        layers: ["F.Cu", "B.Cu"],
                        ordering: args.ordering === "inside_out" ? "inside_out" : "mps",
                        viaSizeMm: spec.viaDiameterMm,
                        viaDrillMm: spec.viaDrillMm,
                        maxRipup: 5,
                        boardEdgeClearanceMm: 0.3,
                        neckdownMm: 0.8,
                        strictSizes: args.strictSizes === true,
                        turnCost: typeof args.turnCost === "number" && args.turnCost > 0 ? args.turnCost : undefined,
                        directionPreferenceCost: typeof args.directionPreferenceCost === "number" && args.directionPreferenceCost >= 0
                            ? args.directionPreferenceCost
                            : undefined,
                        nets: args.nets ?? [],
                    },
                    signal: exec.signal,
                });
                restoreRules();
                // 平面与铺铜在布线后必须重填：route.py 出来的板子里 filled_polygon 是旧的，
                // KiCad 的 DRC 会按「未连接」算（实测 70 条 unconnected，重填后 0）。
                if (own.ok) {
                    const refilled = await fillZones(ctx.subprocess, located.toolchain, own.output, exec.signal);
                    if (refilled.ok) {
                        notes.push("铺铜已重填：" + String(refilled.zones) + " 个区");
                    }
                    // 网格布线会留下首尾相接的共线段，合并一次（几何不变，只是少几段）。
                    const merged = mergeCollinearTracks(readFileSync(own.output, "utf8"));
                    if (merged.merged > 0) {
                        writeFileSync(own.output, merged.text, "utf8");
                        notes.push("共线合并：" + String(merged.before) + " → " + String(merged.after) + " 段");
                    }
                    else {
                        notes.push("铺铜重填没成功（DRC 可能报未连接）：" + refilled.error);
                    }
                }
                const summary = own.summary;
                notes.push("自有规则：线宽 " + String(spec.trackWidthMm) + " mm、间距 " + String(spec.clearanceMm) + " mm、电源 " + String(preset.powerWidthMm) + " mm、过孔 " + String(spec.viaDiameterMm) + "/" + String(spec.viaDrillMm) + " mm");
                if (own.retried.length > 0) {
                    notes.push("第一轮没布通 " + String(own.retried.length) + " 个网，已用更大的 rip-up 预算补第二轮：" + own.retried.join("、"));
                }
                notes.push("关键网（时钟/差分/复位）串扰间距建议 " + String(preset.criticalSpacingMm) + " mm（3 倍线宽）；全局按 " + String(preset.signalClearanceMm) + " mm 布，两者分开看");
                const widthList = Object.entries(own.widths).sort((a, b) => Number(a[0]) - Number(b[0]));
                if (widthList.length > 0) {
                    notes.push("线宽分布：" + widthList.slice(0, 4).map(([width, count]) => width + " mm × " + String(count)).join("、") + (widthList.length > 4 ? " 等" : ""));
                    notes.push("细段（焊盘出口 tap，引擎压到工艺下限）占 " + String(Math.round(own.thinRatio * 100)) + "%，共 " + String(own.segments) + " 段");
                }
                if (own.clearanceShortfall) {
                    notes.push("间距降档：请求 " + String(own.requestedClearanceMm) + " mm，实际最小 " + String(own.minClearanceUsedMm) + " mm（细间距焊盘出口挤不下时引擎按工艺下限走；要它拒绝交付就传 strictSizes: true）");
                }
                else if (own.minClearanceUsedMm !== null) {
                    notes.push("间距按请求执行：实际最小 " + String(own.minClearanceUsedMm) + " mm");
                }
                if (args.apply === true && own.ok) {
                    copyFileSync(board, board + ".bak");
                    copyFileSync(ownOut, board);
                    notes.push("已写回 " + board + "（原文件留 .bak）");
                }
                return {
                    ...empty,
                    ok: own.ok,
                    error: own.error,
                    dryRun: args.apply !== true,
                    boardFile: board,
                    output: own.output,
                    engine: "KiCadRoutingTools route.py（自有规则）",
                    seconds: own.seconds,
                    openNets: -1,
                    clearance: { requestedMm: own.requestedClearanceMm, minUsedMm: own.minClearanceUsedMm === null ? -1 : own.minClearanceUsedMm, shortfall: own.clearanceShortfall },
                    steps: [],
                    warnings: (summary.failed_single ?? []).concat(summary.open_single ?? []).map((net) => "未布通：" + net),
                    notes,
                };
            }
            const report = await runKrtAutoroute({
                subprocess: ctx.subprocess,
                runtime: { root, python: located.toolchain.python },
                inputPcb: input,
                outputPcb: outFile,
                dryRun: args.dryRun !== false,
                signal: exec.signal,
            });
            if (!report.ok)
                return { ...empty, boardFile: board, error: report.error, steps: report.steps, warnings: report.warnings, notes };
            restoreRules();
            let output = report.output;
            if (!report.dryRun) {
                const check = await runKrtConnectedCheck({ subprocess: ctx.subprocess, runtime: { root, python: located.toolchain.python }, pcbFile: outFile, signal: exec.signal });
                notes.push(check.unconnected === null ? "连通性检查未给出数字" : "连通性检查：未连接 " + String(check.unconnected) + " 条");
                if (args.apply === true) {
                    copyFileSync(board, board + ".bak");
                    copyFileSync(outFile, board);
                    output = board;
                    notes.push("已写回原板（备份：" + board + ".bak）");
                }
            }
            return {
                ok: true,
                error: "",
                dryRun: report.dryRun,
                boardFile: board,
                output,
                engine: "KiCadRoutingTools " + krtVersion(root),
                seconds: report.seconds,
                openNets: report.openNets === null ? -1 : report.openNets,
                steps: report.steps,
                warnings: report.warnings,
                notes,
            };
        },
    };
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
            thin: {
                type: "array",
                description: "细于所需宽度的电源走线段（只算没有整块铺铜的网络）。",
                items: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                        net: { type: "string" },
                        layer: { type: "string" },
                        widthMm: { type: "number" },
                        requiredMm: { type: "number" },
                        lengthMm: { type: "number" },
                    },
                    required: ["net", "layer", "widthMm", "requiredMm", "lengthMm"],
                },
            },
            vias: {
                type: "array",
                description: "每个电源网络的过孔数与按电流算出的最少需求。",
                items: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                        net: { type: "string" },
                        currentA: { type: "number" },
                        vias: { type: "number" },
                        needed: { type: "number" },
                        perViaA: { type: "number" },
                        ok: { type: "boolean" },
                    },
                    required: ["net", "currentA", "vias", "needed", "perViaA", "ok"],
                },
            },
            powerFindings: {
                type: "array",
                items: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                        id: { type: "string" },
                        severity: { type: "string", enum: ["warning", "info"] },
                        message: { type: "string" },
                        fix: { type: "string" },
                    },
                    required: ["id", "severity", "message", "fix"],
                },
            },
            notes: { type: "array", items: { type: "string" } },
        },
        required: ["ok", "error", "boardFile", "rails", "totalA", "totalW", "estimatedA", "estimatedW", "inputA", "inputV", "efficiency", "unfilled", "thin", "vias", "powerFindings", "notes"],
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
                const coarseThin = result.thin ?? [];
                const coarseVias = result.vias ?? [];
                const coarseFindings = result.powerFindings ?? [];
                if (coarseThin.length > 0) {
                    const worst = coarseThin.reduce((pick, item) => (item.widthMm < pick.widthMm ? item : pick), coarseThin[0]);
                    lines.push("细段：" + String(coarseThin.length) + " 段不足（最窄 " + worst.net + " " + String(worst.widthMm) + " mm / 需 " + String(worst.requiredMm) + " mm）");
                }
                for (const via of coarseVias) {
                    if (!via.ok)
                        lines.push("过孔不足：" + via.net + " 有 " + String(via.vias) + " 个，按每孔 " + String(via.perViaA) + " A 至少要 " + String(via.needed) + " 个");
                }
                for (const finding of coarseFindings)
                    lines.push("· " + finding.message + " 修法：" + finding.fix);
                for (const note of result.notes)
                    lines.push("说明：" + note);
                return [{ type: "text", text: lines.join("\n") }];
            },
        },
        timeoutMs: 30_000,
        isConcurrencySafe: () => true,
        execute: async (args, exec) => {
            const empty = { ok: false, error: "", boardFile: "", rails: [], totalA: 0, totalW: 0, estimatedA: 0, estimatedW: 0, inputA: 0, inputV: 0, efficiency: 0, unfilled: 0, thin: [], vias: [], powerFindings: [], notes: [] };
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
            const coarse = analyzePower(readFileSync(boardFile, "utf8"), { currents: args.currents ?? [] });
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
                thin: coarse.thin.map((item) => ({
                    net: item.net,
                    layer: item.layer,
                    widthMm: item.widthMm,
                    requiredMm: item.requiredMm,
                    lengthMm: item.lengthMm,
                })),
                vias: coarse.vias.map((item) => ({
                    net: item.net,
                    currentA: item.currentA,
                    vias: item.vias,
                    needed: item.needed,
                    perViaA: item.perViaA,
                    ok: item.ok,
                })),
                powerFindings: coarse.findings.map((finding) => ({ ...finding })),
                notes: [...budget.notes, ...coarse.notes],
            };
        },
    };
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
    ctx.tools.register(autorouteTool);
    ctx.tools.register(renderTool);
    ctx.tools.register(ipcTool);
    ctx.tools.register(bomTool);
    ctx.tools.register(stackupTool);
    ctx.tools.register(emcTool);
    ctx.tools.register(briefTool);
    ctx.tools.register(powerTool);
    ctx.tools.register(mechTool);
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
    ctx.tools.register(linksTool);
    ctx.tools.register(gerberTool);
    ctx.tools.register(impedanceTool);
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
    ctx.tools.register(netgateTool);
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
    ctx.tools.register(render3dTool);
    ctx.tools.register(swapTool);
}
/** mkdir -p；目录已存在不算错。 */
function fsMkdir(dir) {
    try {
        mkdirSync(dir, { recursive: true });
    }
    catch {
        // 建不出来就让后续的导出报错，这里不吞掉更多信息。
    }
}
/** 读板子文本；读不到回空串，导出会因为「没有铜层」而失败并给出原因。 */
function readText(file) {
    try {
        return readFileSync(file, "utf8");
    }
    catch {
        return "";
    }
}
