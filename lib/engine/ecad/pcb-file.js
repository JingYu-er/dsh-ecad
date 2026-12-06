/**
 * KiCad 工程目录里「该用哪个文件」的唯一判定（S290 P0）。
 *
 * 为什么需要它：构建会在同一目录留下中间板——`.norm.`（改封装名后的副本）、
 * `.auto.` / `.own.`（布线器产出的候选板）、`-backup` / `_backup` 与 `.bak`。
 * 以前各处直接 `readdirSync(dir).find(n => n.endsWith(".kicad_pcb"))`，目录顺序一变
 * 就可能把中间板当成品板检查/写规则，报告与 DRC 规则会落在错的板子上。统一到一处。
 */
import { readdirSync } from "node:fs";
import { basename, join } from "node:path";
const BOARD_EXT = ".kicad_pcb";
const PROJECT_EXT = ".kicad_pro";
/** 名字是否是构建中间产物或备份；调用方拿到的候选板一律先过这一关。 */
export function isWorkingArtifact(name) {
    if (name.startsWith("."))
        return true; // 隐藏文件：KiCad 与编辑器的临时件（.~lock、.swp）
    if (name.endsWith(".bak"))
        return true;
    // 中间板的名字形如 PCB.norm.kicad_pcb / PCB.auto.kicad_pcb / PCB.own.kicad_pcb。
    if (/\.(?:norm|auto|own)\./u.test(name))
        return true;
    const stem = name.replace(/\.[^.]+$/u, ""); // PCB-backup.kicad_pcb 的结尾在扩展名之前
    return /(?:-|_)backup$/u.test(name) || /(?:-|_)backup$/u.test(stem);
}
/** 目录里符合扩展名且不是中间产物的文件名；目录不存在时返回空（构建早期很常见）。 */
function listByExt(dir, ext) {
    try {
        return readdirSync(dir).filter((name) => name.endsWith(ext) && !isWorkingArtifact(name));
    }
    catch {
        return [];
    }
}
/** 保证「其余按名字排序取第一」是确定的（不依赖文件系统的返回顺序）。 */
function byName(a, b) {
    return a < b ? -1 : a > b ? 1 : 0;
}
/** 成品工程文件绝对路径；没有返回 ""。多个时优先与成品板同名的那个。 */
export function pickProjectFile(dir) {
    const projects = listByExt(dir, PROJECT_EXT).sort(byName);
    const first = projects[0] ?? "";
    if (first === "")
        return "";
    if (projects.length === 1)
        return join(dir, first);
    const boards = new Set(listByExt(dir, BOARD_EXT).map((name) => basename(name, BOARD_EXT)));
    const matched = projects.find((name) => boards.has(basename(name, PROJECT_EXT)));
    return join(dir, matched ?? first);
}
/** 成品板绝对路径；没有返回 ""。优先与 `.kicad_pro` 同名，其余按名字排序取第一。 */
export function pickBoardFile(dir) {
    const boards = listByExt(dir, BOARD_EXT).sort(byName);
    const first = boards[0] ?? "";
    if (first === "")
        return "";
    const project = pickProjectFile(dir);
    if (project === "")
        return join(dir, first);
    const stem = basename(project, PROJECT_EXT);
    const same = boards.find((name) => basename(name, BOARD_EXT) === stem);
    return join(dir, same ?? first);
}
