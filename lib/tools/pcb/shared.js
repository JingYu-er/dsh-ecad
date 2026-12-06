/**
 * PCB 工具层共享件（S291）：共用输出 schema、选板与取最新文件、两个小工具。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { findLatestKicadBuild } from "../../engine/ecad/workspace.js";
import { findRootSchematic } from "../../engine/schematic/model.js";
export const output = {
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
export const autorouteOutput = {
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
export function formatBuses(report) {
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
/** 选板子：显式路径优先；没有就看 hardware/kicad，再退到最近一次构建的产物（tscircuit 把板子写在 circuit/dist 下）。 */
export function pickBoard(projectDir, workspace, explicit) {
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
export function locatePlaceSchematic(projectDir, hardwareDir, explicit) {
    if (typeof explicit === "string" && explicit !== "")
        return resolve(projectDir, explicit);
    return findRootSchematic(hardwareDir) ?? findRootSchematic(join(hardwareDir, "schematic")) ?? findRootSchematic(projectDir) ?? "";
}
export function newestFile(dir, pattern, depth = 3) {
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
/** mkdir -p；目录已存在不算错。 */
export function fsMkdir(dir) {
    try {
        mkdirSync(dir, { recursive: true });
    }
    catch {
        // 建不出来就让后续的导出报错，这里不吞掉更多信息。
    }
}
/** 读板子文本；读不到回空串，导出会因为「没有铜层」而失败并给出原因。 */
export function readText(file) {
    try {
        return readFileSync(file, "utf8");
    }
    catch {
        return "";
    }
}
