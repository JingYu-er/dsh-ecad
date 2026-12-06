/**
 * 说明文字的排版尺度：唯一来源是 vendor 的 frame-style.json。
 *
 * 为什么单独成一层：emit.ts 算功能框高度、pages.ts 摆图纸标题、单测的期望值都依赖同一组数，
 * 以前三处各写一份常量，vendor 一改就只剩一处跟着变（S290 审计 A3）。这里读一次、兜一次底，
 * 谁要用都从这里取；以后调版面只改 JSON，不再改代码。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { VENDORED_TEMPLATES } from "./upstream.js";

/** vendor 缺失或字段读不出时的兜底：与 frame-style.json 的现值一致，改 JSON 时一起改。 */
const FALLBACK_TITLE_OFFSET = 3.81;
const FALLBACK_LINE_HEIGHT = 2.54;
/** 说明区在图框里的上下留白；vendor 没有单独字段，口径是「上下各一个标题偏移」。 */
const FALLBACK_FRAME_ROOM = 7.62;

interface FrameStyle {
  readonly titleOffset?: number;
  readonly lineHeight?: number;
}

/** 读不到就当没配：一张图不该因为样式文件缺失就画不出来。 */
function readFrameStyle(): FrameStyle {
  try {
    const raw = readFileSync(join(VENDORED_TEMPLATES, "frame-style.json"), "utf8");
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" ? (parsed as FrameStyle) : {};
  } catch {
    return {};
  }
}

const positive = (value: number | undefined, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;

const style = readFrameStyle();

/** 说明首行相对框顶的偏移（也就是标题偏移）。 */
export const NOTE_TITLE_OFFSET = positive(style.titleOffset, FALLBACK_TITLE_OFFSET);

/** 说明的行高。 */
export const NOTE_LINE_HEIGHT = positive(style.lineHeight, FALLBACK_LINE_HEIGHT);

/** 说明区的上下留白：与 titleOffset * 2 同值（7.62），框高公式里的留白跟着 vendor 一起变。 */
export const NOTE_FRAME_ROOM =
  typeof style.titleOffset === "number" && Number.isFinite(style.titleOffset) && style.titleOffset > 0
    ? style.titleOffset * 2
    : FALLBACK_FRAME_ROOM;
