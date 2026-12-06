/**
 * 从 `.kicad_pcb` 读板面几何（S151，S292 起改为板级模型的一个投影）。
 *
 * 面板要看见板子，工具要能回答「板多大、几个焊盘、线有多密」。解析与坐标换算
 * 都收在 `board-model.ts`：那里把封装、焊盘、走线、过孔、铺铜、板框读成一份带类型的
 * 模型；这里只把它投影成「画得出来」的形状，并保留预览特有的取舍——
 * 内层走线不画只计数、圆弧按折线近似、板框缺省时用焊盘与走线范围裁切。
 *
 * 这里不做判断：板框是否闭合、焊盘数量与网络对不对，分别由 `checks.ts`、`dfm.ts`、
 * `schematic/pcb.ts` 负责。预览读不出几何时返回可读的失败，不抛异常——一块板打不开，
 * 不该让整个面板白屏。
 */
import { readFileSync } from "node:fs";
import { parseBoardModel } from "./board-model.js";
const EMPTY_SCENE = {
    ok: false,
    error: "",
    file: "",
    copperLayers: 0,
    outline: [],
    silk: [],
    pads: [],
    tracks: [],
    innerTracks: 0,
    arcs: 0,
    vias: [],
    zones: [],
    refs: [],
    bbox: null,
    notes: [],
};
function lineOf(x1, y1, x2, y2) {
    return { x1, y1, x2, y2 };
}
function rectLines(start, end) {
    return [
        lineOf(start.x, start.y, end.x, start.y),
        lineOf(end.x, start.y, end.x, end.y),
        lineOf(end.x, end.y, start.x, end.y),
        lineOf(start.x, end.y, start.x, start.y),
    ];
}
function polyLines(points) {
    const out = [];
    for (let index = 0; index < points.length; index += 1) {
        const current = points[index];
        const next = points[(index + 1) % points.length];
        if (current === undefined || next === undefined)
            continue;
        out.push(lineOf(current.x, current.y, next.x, next.y));
    }
    return out;
}
/** 三点圆弧采样成折线：预览只需要形状，不需要精确的圆弧图元。 */
function arcLines(start, mid, end, steps = 12) {
    const ax = start.x;
    const ay = start.y;
    const bx = mid.x;
    const by = mid.y;
    const cx = end.x;
    const cy = end.y;
    const d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by));
    if (Math.abs(d) < 1e-9)
        return [lineOf(ax, ay, cx, cy)];
    const a2 = ax * ax + ay * ay;
    const b2 = bx * bx + by * by;
    const c2 = cx * cx + cy * cy;
    const ux = (a2 * (by - cy) + b2 * (cy - ay) + c2 * (ay - by)) / d;
    const uy = (a2 * (cx - bx) + b2 * (ax - cx) + c2 * (bx - ax)) / d;
    const radius = Math.hypot(ax - ux, ay - uy);
    const angleOf = (point) => Math.atan2(point.y - uy, point.x - ux);
    const from = angleOf(start);
    const to = angleOf(end);
    const middle = angleOf(mid);
    // 选择经过 mid 的那一段：跨越 ±π 时角度差要按同一方向归一。
    const normalize = (value) => {
        let angle = value;
        while (angle <= -Math.PI)
            angle += Math.PI * 2;
        while (angle > Math.PI)
            angle -= Math.PI * 2;
        return angle;
    };
    let delta = normalize(to - from);
    const middleDelta = normalize(middle - from);
    if (delta >= 0 !== middleDelta >= 0 || Math.abs(middleDelta) > Math.abs(delta)) {
        delta = delta >= 0 ? delta - Math.PI * 2 : delta + Math.PI * 2;
    }
    const points = [];
    for (let index = 0; index <= steps; index += 1) {
        const angle = from + (delta * index) / steps;
        points.push({ x: ux + radius * Math.cos(angle), y: uy + radius * Math.sin(angle) });
    }
    return polyLines(points);
}
function circleLines(center, radius, steps, phase = 0) {
    const points = [];
    for (let index = 0; index < steps; index += 1) {
        const angle = phase + (index / steps) * Math.PI * 2;
        points.push({ x: center.x + radius * Math.cos(angle), y: center.y + radius * Math.sin(angle) });
    }
    return polyLines(points);
}
/** 把模型里的图形采样成折线；圆与圆弧的采样密度按预览用得起的分辨率取。 */
function pathLines(path, circleSteps, arcSteps) {
    if (path.kind === "line") {
        const [start, end] = path.points;
        if (start === undefined || end === undefined)
            return [];
        return [lineOf(start.x, start.y, end.x, end.y)];
    }
    if (path.kind === "rect") {
        const [start, end] = path.points;
        if (start === undefined || end === undefined)
            return [];
        return rectLines(start, end);
    }
    if (path.kind === "poly")
        return path.points.length >= 2 ? polyLines(path.points) : [];
    if (path.kind === "circle") {
        if (path.center === undefined || path.radius === undefined)
            return [];
        // 圆的顶点相位跟着封装旋转走：圆本身旋转不变，但按 16 边形采样时顶点位置差半步。
        return circleLines(path.center, path.radius, circleSteps, -((path.rotation ?? 0) * Math.PI) / 180);
    }
    const [start, mid, end] = path.points;
    if (start === undefined || end === undefined)
        return [];
    // 板模型对弧只保留三点；三点共线（或缺中点）时 arcLines 会自己退化成直线。
    return arcLines(start, mid ?? start, end, arcSteps);
}
function bboxOf(lines, pads, tracks) {
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    const grow = (x, y) => {
        if (x < minX)
            minX = x;
        if (y < minY)
            minY = y;
        if (x > maxX)
            maxX = x;
        if (y > maxY)
            maxY = y;
    };
    for (const line of lines) {
        grow(line.x1, line.y1);
        grow(line.x2, line.y2);
    }
    if (!Number.isFinite(minX)) {
        for (const pad of pads) {
            grow(pad.x - pad.width / 2, pad.y - pad.height / 2);
            grow(pad.x + pad.width / 2, pad.y + pad.height / 2);
        }
        for (const track of tracks) {
            grow(track.x1, track.y1);
            grow(track.x2, track.y2);
        }
    }
    if (!Number.isFinite(minX))
        return null;
    return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}
/** 把板级模型投影成预览要的形状：只画顶层/底层，内层与圆弧只计数。 */
export function parsePcbScene(text, file) {
    const board = parseBoardModel(text, file);
    if (!board.ok)
        return { ...EMPTY_SCENE, file, error: board.error };
    const pads = board.pads.map((pad) => ({
        ref: pad.ref,
        number: pad.number,
        x: pad.x,
        y: pad.y,
        width: pad.width,
        height: pad.height,
        rotation: pad.rotation,
        shape: pad.shape,
        side: pad.side === "B" ? "bottom" : "top",
        net: pad.net,
    }));
    const tracks = [];
    let innerTracks = 0;
    let arcs = 0;
    for (const track of board.tracks) {
        if (track.isArc)
            arcs += 1;
        if (track.side === "inner") {
            innerTracks += 1;
            continue;
        }
        tracks.push({
            x1: track.x1,
            y1: track.y1,
            x2: track.x2,
            y2: track.y2,
            width: track.width,
            side: track.side === "bottom" ? "bottom" : "top",
            net: track.net,
        });
    }
    const vias = board.vias.map((via) => ({ x: via.x, y: via.y, size: via.size, drill: via.drill, net: via.net }));
    const zones = [];
    for (const zone of board.zones) {
        if (zone.layer !== "F.Cu" && zone.layer !== "B.Cu")
            continue;
        const side = zone.layer === "B.Cu" ? "bottom" : "top";
        for (const polygon of zone.outline) {
            if (polygon.length >= 3)
                zones.push({ side, points: polygon });
        }
        for (const fill of zone.fills) {
            if (fill.points.length >= 3)
                zones.push({ side, points: fill.points });
        }
    }
    const silk = [];
    for (const path of board.silk) {
        if (!path.layer.endsWith("SilkS"))
            continue;
        silk.push(...pathLines(path, 16, 12));
    }
    const outline = [];
    for (const path of board.graphics) {
        if (path.layer !== "Edge.Cuts")
            continue;
        outline.push(...pathLines(path, 32, 12));
    }
    const refs = [];
    for (const text of board.texts) {
        if (text.kind !== "reference" && text.kind !== "value")
            continue;
        refs.push({ x: text.x, y: text.y, text: text.text });
    }
    const notes = [];
    if (outline.length === 0)
        notes.push("没有找到板框（Edge.Cuts）：预览按焊盘与走线的范围裁切。");
    if (arcs > 0)
        notes.push("有 " + String(arcs) + " 条弧形走线按直线近似绘制。");
    if (innerTracks > 0)
        notes.push("内层有 " + String(innerTracks) + " 条走线：预览只画顶层与底层。");
    return {
        ok: true,
        error: "",
        file,
        copperLayers: board.copperLayers.length,
        outline,
        silk,
        pads,
        tracks,
        innerTracks,
        arcs,
        vias,
        zones,
        refs,
        bbox: bboxOf(outline, pads, tracks),
        notes,
    };
}
export function readPcbScene(file) {
    let text = "";
    try {
        text = readFileSync(file, "utf8");
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { ...EMPTY_SCENE, error: "读不到板子文件：" + message };
    }
    try {
        return parsePcbScene(text, file);
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { ...EMPTY_SCENE, error: "板子文件不是合法的 KiCad 语法：" + message };
    }
}
