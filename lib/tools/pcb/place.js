import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { runCapture } from "../../engine/subprocess-runner.js";
import { locateEcadToolchain } from "../../engine/ecad/toolchain.js";
import { planEcadWorkspace } from "../../engine/ecad/workspace.js";
import { exportSchematicNetlist } from "../../engine/ecad/pcb/netlist-board.js";
import { decapGate, NO_SOURCE_ERROR, planFromSources, toPlacementPlan } from "../../engine/ecad/pcb/place-source.js";
import { countCopperLayers, ensureDesignRules } from "../../engine/ecad/pcb/rules.js";
import { buildApplyScript, parseApplyOutput } from "../../engine/ecad/pcb/apply.js";
import { defaultSchematicFile } from "../../engine/ecad/pcb/layout-check.js";
import { planDecapMoves } from "../../engine/ecad/pcb/decap-place.js";
import { buildGeometryScript, parseGeometry } from "../../engine/ecad/pcb/geometry.js";
import { planRouting } from "../../engine/ecad/pcb/router.js";
import { buildTrackScript, parseTrackReport } from "../../engine/ecad/pcb/tracks.js";
import { optimizeRoutes } from "../../engine/ecad/pcb/route-opt.js";
import { fillZones } from "../../engine/ecad/pcb/zone-fill.js";
import { mergeCollinearTracks } from "../../engine/ecad/pcb/track-merge.js";
import { copperLayersOf, effectiveRouteSpec, planeAssignment, runOwnRulePlanes, runOwnRuleRouteWithRetry } from "../../engine/ecad/pcb/krt-own.js";
import { routingPreset } from "../../engine/ecad/pcb/fab-tier.js";
import { readBoardBox } from "../../engine/ecad/dfm.js";
import { resolveProjectDir } from "../project-dir.js";
import { assignNetIds, krtRoot, krtStatus, krtVersion, quoteLayerNames, runKrtAutoroute, runKrtConnectedCheck } from "../../engine/ecad/pcb/krt.js";
import { PCB_PLACE_TOOL, PCB_ROUTE_TOOL, PCB_AUTOROUTE_TOOL } from "./names.js";
import { output, autorouteOutput, pickBoard, locatePlaceSchematic, newestFile } from "./shared.js";
export function registerPcbPlace(ctx) {
    const tool = {
        name: PCB_PLACE_TOOL,
        description: "按原理图网表算落位，再调 KiCad 自带 python 把元件搬进 .kicad_pcb：默认从 .kicad_sch 导网表（标准源）；circuit.json 只在没有网表且显式传 legacyCircuit=true 时作为旧路读取。默认清掉旧走线（重新放置后它们已失效）。只放置，不布线、不铺铜。",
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
                legacyCircuit: { type: "boolean", description: "允许退回 circuit.json（旧路）：只有找不到原理图网表时才生效，默认 false。" },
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
            if (placeSchematic !== "") {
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
            // 优先级：原理图网表是标准源；只有网表为空、且调用方显式承认这是旧工程（legacyCircuit）时，才退回 circuit.json。
            const useLegacyCircuit = netlistText === "" && args.legacyCircuit === true && circuitFile !== "";
            if (netlistText === "" && !useLegacyCircuit)
                return { ...empty, boardFile, error: NO_SOURCE_ERROR };
            const planned = planFromSources({
                circuitJsonText: useLegacyCircuit ? readFileSync(circuitFile, "utf8") : "",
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
            // 把这次实际用的源写进 notes：事后能判断落位依据是网表还是旧 circuit.json。
            notes.push(useLegacyCircuit
                ? "落位来源：circuit.json（没有原理图网表，且显式传了 legacyCircuit）"
                : "落位来源：原理图网表 " + basename(placeSchematic));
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
}
export function registerPcbRoute(ctx) {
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
                // 单层模式一直是死参数（schema 从未暴露），这里显式关掉，行为与之前一致。
                singleLayer: false,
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
}
export function registerPcbAutoroute(ctx) {
    const autorouteTool = {
        name: PCB_AUTOROUTE_TOOL,
        description: "用 KiCadRoutingTools（Rust 网格布线器）给已放置的板布线：铺平面、QFN/BGA 扇出、差分与等长、逐网布线，并回报未连接数。这是真调外部引擎：本机没装 KRT 时直接失败并报缺什么，不会退化成简化布线；要不依赖引擎的兜底请用 ecad_pcb_route。默认只出计划不写板。",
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
    ctx.tools.register(autorouteTool);
}
