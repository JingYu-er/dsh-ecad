/**
 * 符号实际占位（mm）：按符号库记录的图形与引脚算，不按格子猜。
 *
 * 为什么需要它：早先每个器件都塞进 38.1×25.4 的固定格子里，48 脚的 MCU 本体有 60mm 高，
 * 直接压到邻格器件上、跑出功能块框（S294 用华秋原理图对照时抓到）。写图器只认「锚点 + 旋转」，
 * 不告诉我们符号多大，所以尺寸只能从 .kicad_sym 记录里量。
 *
 * 量法取保守值：图形（矩形/折线/圆/弧）与引脚端点的绝对值最大者 ×2 当作边长，
 * 再把位号与值的字高算进去。宁可格子略大（留白），也不让器件互相压。
 */
import { readFileSync } from "node:fs";

import { sliceSymbolRecord } from "./symbol-library.js";

export interface SymbolExtent {
  /** 未旋转时的宽高（mm），已含位号/值的文字空间。 */
  readonly width: number;
  readonly height: number;
}

/** 位号与值默认画在符号上方，各占一行 1.27mm 字高 + 间距；这里一次性留够。 */
const FIELD_ROOM = 5.08;

/** 从一段符号正文量出最大半宽/半高（KiCad 符号坐标以锚点为原点）。 */
function measure(body: string): { halfW: number; halfH: number } {
  let halfW = 0;
  let halfH = 0;
  const grow = (x: number, y: number): void => {
    halfW = Math.max(halfW, Math.abs(x));
    halfH = Math.max(halfH, Math.abs(y));
  };
  const scan = (pattern: RegExp): void => {
    let match = pattern.exec(body);
    while (match !== null) {
      grow(Number(match[1]), Number(match[2]));
      match = pattern.exec(body);
    }
  };
  scan(/\(start\s+(-?[0-9.]+)\s+(-?[0-9.]+)/gu);
  scan(/\(end\s+(-?[0-9.]+)\s+(-?[0-9.]+)/gu);
  scan(/\(center\s+(-?[0-9.]+)\s+(-?[0-9.]+)/gu);
  scan(/\(mid\s+(-?[0-9.]+)\s+(-?[0-9.]+)/gu);
  scan(/\(xy\s+(-?[0-9.]+)\s+(-?[0-9.]+)/gu);
  // 引脚：起点在 (at x y)，按角度与长度伸出，端点也要算进范围。
  const pin = /\(pin\s[^()]*?\(at\s+(-?[0-9.]+)\s+(-?[0-9.]+)\s+(-?[0-9.]+)\)[\s\S]*?\(length\s+(-?[0-9.]+)\)/gu;
  let match = pin.exec(body);
  while (match !== null) {
    const x = Number(match[1]);
    const y = Number(match[2]);
    const angle = (Number(match[3]) * Math.PI) / 180;
    const length = Number(match[4]);
    grow(x, y);
    grow(x + Math.cos(angle) * length, y + Math.sin(angle) * length);
    match = pin.exec(body);
  }
  const radius = /\(radius\s+(-?[0-9.]+)/u.exec(body);
  if (radius !== null) halfW = Math.max(halfW, Number(radius[1] ?? 0));
  return { halfW, halfH };
}

/**
 * 量一颗符号。
 *
 * 只认库文件里的记录：读不到（库缺、名字不对）就返回 null，由调用方退回固定格子，
 * 不在这里编一个尺寸出来——编出来的尺寸会让版面看起来对、器件却压在一起。
 */
export function symbolExtent(
  libraryPath: string,
  symbolName: string,
  angle: 0 | 90 | 180 | 270 = 0,
  depth = 0,
): SymbolExtent | null {
  let text = "";
  try {
    text = readFileSync(libraryPath, "utf8");
  } catch {
    return null;
  }
  const body = sliceSymbolRecord(text, symbolName);
  if (body === null) return null;
  const { halfW, halfH } = measure(body);
  // 派生符号（(extends "基类")）自己只有属性、没有图形与引脚：尺寸要去基类上量。
  // 早先没跟派生链，STM32F103C8Tx / AMS1117-3.3 量出来是 null，格子退回 38.1×25.4，
  // 61mm 高的 MCU 直接压到邻格、跑出蓝框（S294 对照华秋时抓到的那两条）。
  if (halfW <= 0 || halfH <= 0) {
    const parent = /\(extends\s+"([^"]+)"\)/u.exec(body);
    if (parent === null || depth >= 4) return null;
    return symbolExtent(libraryPath, parent[1]!, angle, depth + 1);
  }
  const width = halfW * 2;
  const height = halfH * 2 + FIELD_ROOM;
  // 90°/270° 摆放时宽高互换：格子要按旋转后的外形留。
  return angle === 90 || angle === 270 ? { width: height, height: width } : { width, height };
}

/** 向上取到 grid 的整数倍：写图器拒收半格坐标。 */
export function snapUp(value: number, grid: number): number {
  return Math.ceil(value / grid - 1e-9) * grid;
}
