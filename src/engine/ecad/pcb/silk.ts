import { readFileSync } from "node:fs";
import { parseBoardModel } from "./board-model.js";

/** 一段丝印线（板级或封装级），世界坐标。 */
export interface SilkSegment {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly layer: string;
  readonly ref: string;
}

/** 一处丝印文字（位号本身或板级文本），世界坐标。 */
export interface SilkText {
  readonly text: string;
  readonly x: number;
  readonly y: number;
  readonly layer: string;
  readonly ref: string;
  readonly centered: boolean;
}

export interface SilkPad {
  readonly ref: string;
  readonly number: string;
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
  readonly side: "F" | "B";
}

export interface SilkFinding {
  readonly id: string;
  readonly severity: "warning" | "info";
  readonly message: string;
  readonly fix: string;
  readonly ref: string;
  readonly at: { readonly x: number; readonly y: number };
}

export interface SilkHits {
  readonly segments: number;
  readonly texts: number;
  readonly pads: number;
  readonly overPad: number;
  readonly textOnPad: number;
  readonly centered: number;
}

export interface SilkReport {
  readonly ok: boolean;
  readonly error: string;
  readonly boardFile: string;
  readonly hits: SilkHits;
  readonly findings: SilkFinding[];
  readonly notes: string[];
}

export const EMPTY_SILK: SilkReport = {
  ok: false,
  error: "",
  boardFile: "",
  hits: { segments: 0, texts: 0, pads: 0, overPad: 0, textOnPad: 0, centered: 0 },
  findings: [],
  notes: [],
};

/** 线段与轴对齐矩形是否相交（Liang–Barsky，贴边算相交）。 */
function crosses(segment: SilkSegment, pad: SilkPad): boolean {
  const dx = segment.x2 - segment.x1;
  const dy = segment.y2 - segment.y1;
  let t0 = 0;
  let t1 = 1;
  const clip = (p: number, q: number): boolean => {
    if (p === 0) return q >= 0;
    const r = q / p;
    if (p < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
    return true;
  };
  if (!clip(-dx, segment.x1 - pad.x0)) return false;
  if (!clip(dx, pad.x1 - segment.x1)) return false;
  if (!clip(-dy, segment.y1 - pad.y0)) return false;
  if (!clip(dy, pad.y1 - segment.y1)) return false;
  return t1 >= t0;
}

interface Parsed {
  readonly segments: SilkSegment[];
  readonly texts: SilkText[];
  readonly pads: SilkPad[];
}

const SILK_LAYER = /^(?:F|B)\.SilkS$/u;

function sideOf(layer: string): "F" | "B" {
  return layer.startsWith("B.") ? "B" : "F";
}

function parseBoard(text: string): Parsed {
  // 板级解析统一走 board-model（S292 C5）：丝印线、文字、焊盘都从模型投影，口径与旧实现逐项对齐。
  const model = parseBoardModel(text, "");
  const segments: SilkSegment[] = [];
  const texts: SilkText[] = [];
  const pads: SilkPad[] = [];
  if (!model.ok) return { segments, texts, pads };
  const labelOf = (ref: string): string => (ref === "" ? "?" : ref);

  // 旧实现的分组顺序：按封装出现顺序，先该封装的 fp_line、再它的 fp_rect；板级 gr_line 收尾。
  const refs: string[] = [];
  for (const path of model.silk) if (!refs.includes(path.ref)) refs.push(path.ref);
  for (const ref of refs) {
    const paths = model.silk.filter((path) => path.ref === ref);
    for (const path of paths) {
      // 旧实现只认 fp_line / fp_rect：封装里的 fp_arc、fp_circle、fp_poly 不上报。
      if (path.kind !== "line" || !SILK_LAYER.test(path.layer)) continue;
      const [start, end] = path.points;
      if (start === undefined || end === undefined) continue;
      segments.push({ x1: start.x, y1: start.y, x2: end.x, y2: end.y, layer: path.layer, ref: labelOf(ref) });
    }
    for (const path of paths) {
      if (path.kind !== "rect" || !SILK_LAYER.test(path.layer)) continue;
      const [start, end] = path.points;
      if (start === undefined || end === undefined) continue;
      const corners = [
        { x: start.x, y: start.y },
        { x: end.x, y: start.y },
        { x: end.x, y: end.y },
        { x: start.x, y: end.y },
      ];
      for (let index = 0; index < 4; index += 1) {
        const a = corners[index];
        const b = corners[(index + 1) % 4];
        if (a === undefined || b === undefined) continue;
        segments.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, layer: path.layer, ref: labelOf(ref) });
      }
    }
  }
  // 板级只读 gr_line（gr_rect / gr_poly / gr_arc 旧实现不上报），ref 记「板」。
  for (const path of model.graphics) {
    if (path.kind !== "line" || !SILK_LAYER.test(path.layer)) continue;
    const [start, end] = path.points;
    if (start === undefined || end === undefined) continue;
    segments.push({ x1: start.x, y1: start.y, x2: end.x, y2: end.y, layer: path.layer, ref: "板" });
  }

  for (const text of model.texts) {
    if (!SILK_LAYER.test(text.layer)) continue;
    if (text.kind === "board") {
      texts.push({ text: text.text, x: text.x, y: text.y, layer: text.layer, ref: "板", centered: false });
      continue;
    }
    texts.push({ text: text.text, x: text.x, y: text.y, layer: text.layer, ref: labelOf(text.ref), centered: text.centered });
  }

  for (const pad of model.pads) {
    if (!(pad.width > 0) || !(pad.height > 0)) continue;
    // 焊盘自身也可能旋转：用旋转后的外接半轴，避免把窄焊盘算成一个正方形。
    const rad = (pad.rotation * Math.PI) / 180;
    const halfX = Math.abs((pad.width / 2) * Math.cos(rad)) + Math.abs((pad.height / 2) * Math.sin(rad));
    const halfY = Math.abs((pad.width / 2) * Math.sin(rad)) + Math.abs((pad.height / 2) * Math.cos(rad));
    pads.push({
      ref: labelOf(pad.ref),
      number: pad.number,
      x0: pad.x - halfX,
      y0: pad.y - halfY,
      x1: pad.x + halfX,
      y1: pad.y + halfY,
      side: pad.side === "B" ? "B" : "F",
    });
  }

  return { segments, texts, pads };
}

export function analyzeSilk(text: string): SilkReport {
  if (text.trim() === "") return { ...EMPTY_SILK, error: "板子文件是空的" };
  if (!text.includes("(kicad_pcb")) return { ...EMPTY_SILK, error: "没有找到完整的 (kicad_pcb 块，文件可能被截断" };
  const parsed = parseBoard(text);
  const findings: SilkFinding[] = [];
  const notes: string[] = [];

  let overPad = 0;
  for (const segment of parsed.segments) {
    const side = sideOf(segment.layer);
    for (const pad of parsed.pads) {
      if (pad.side !== side) continue;
      if (!crosses(segment, pad)) continue;
      overPad += 1;
      if (findings.filter((finding) => finding.id === "silk.over-pad").length < 12) {
        findings.push({
          id: "silk.over-pad",
          severity: "warning",
          message: segment.ref + " 的丝印压到了 " + (pad.ref === segment.ref ? "本器件" : pad.ref) + " 的焊盘 " + pad.number,
          fix: "把这段丝印挪到焊盘外侧，或在焊盘上开一个丝印缺口；板上印在焊盘上的丝印会被板厂裁掉，装配时还容易和引脚混淆。",
          ref: segment.ref,
          at: { x: segment.x1, y: segment.y1 },
        });
      }
      break;
    }
  }

  let textOnPad = 0;
  for (const textItem of parsed.texts) {
    const side = sideOf(textItem.layer);
    for (const pad of parsed.pads) {
      if (pad.side !== side) continue;
      if (textItem.x < pad.x0 || textItem.x > pad.x1 || textItem.y < pad.y0 || textItem.y > pad.y1) continue;
      textOnPad += 1;
      findings.push({
        id: "silk.text-on-pad",
        severity: "warning",
        message: "丝印文字「" + textItem.text + "」（" + textItem.ref + "）压在焊盘 " + pad.number + " 上",
        fix: "把文字移出焊盘；被焊盘开窗裁掉一半的位号，装配时没人能确认是哪个器件。",
        ref: textItem.ref,
        at: { x: textItem.x, y: textItem.y },
      });
      break;
    }
  }

  const centered = parsed.texts.filter((textItem) => textItem.centered).length;
  if (centered > 0) {
    findings.push({
      id: "silk.centered-ref",
      severity: "info",
      message: "有 " + String(centered) + " 个位号丝印放在器件本体正中",
      fix: "位号挪到本体一角或外侧：居中跨座时印在器件下面，装配和返修都读不到。",
      ref: "",
      at: { x: 0, y: 0 },
    });
  }

  if (parsed.segments.length === 0) notes.push("板子上没有丝印线：这轮只核对了文字与焊盘的关系。");
  notes.push("丝印与焊盘按外接矩形判交（旋转器件用最大边近似），贴边算相交。");

  return {
    ok: overPad === 0 && textOnPad === 0,
    error: "",
    boardFile: "",
    hits: {
      segments: parsed.segments.length,
      texts: parsed.texts.length,
      pads: parsed.pads.length,
      overPad,
      textOnPad,
      centered,
    },
    findings,
    notes,
  };
}

export function readSilk(boardFile: string): SilkReport {
  let text = "";
  try {
    text = readFileSync(boardFile, "utf8");
  } catch (error) {
    return { ...EMPTY_SILK, boardFile, error: "读不到板子文件：" + (error instanceof Error ? error.message : String(error)) };
  }
  const report = analyzeSilk(text);
  return { ...report, boardFile };
}

