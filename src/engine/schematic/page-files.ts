/**
 * 子页文件名（S293）。
 *
 * 命名学华秋导出目录（gen/<工程>/export/）：
 *   HT7533-3_LDO_Module.kicad_sch
 *   STM32F411CEU6_MCU_Core_Board.kicad_sch
 *   placeholder_SWD 调试下载接口.kicad_sch
 *
 * 三条口径都在这里，别再散到调用点上：
 *   · 有实体的一页 = <主器件型号>_<英文模块名>；块没声明 primary 就只写模块名。
 *     型号绝不从 BOM 猜——猜错比不写更误导，插件整条链的口径都是「不猜器件」。
 *   · 一页没有任何器件 = placeholder_<中文块名>：占位页本身就是交付内容，
 *     它告诉画图的人这页还缺什么，所以用中文，跟工程名同一种写法。
 *   · 不带工程名前缀：华秋那边工程名只出现在根图与 .kicad_pro 上，前缀会把文件名拉得很长。
 */

import { englishSlug } from "./block-names.js";

const SCH_EXT = ".kicad_sch";
/** KiCad 不认路径分隔符；这几个字符在 Windows 上也不合法。 */
const UNSAFE = /[\\/:*?"<>|]+/gu;

/** 文件名片段：去掉路径分隔符等非法字符，空白压成下划线。 */
export function sanitizeToken(text: string): string {
  return text
    .trim()
    .replace(UNSAFE, "_")
    .replace(/\s+/gu, "_")
    .replace(/_+/gu, "_")
    .replace(/^_+|_+$/gu, "");
}

/** 占位页的名字：中文与空格原样保留（`placeholder_SWD 调试下载接口.kicad_sch`）。 */
export function sanitizePlaceholder(text: string): string {
  return text
    .trim()
    .replace(UNSAFE, "_")
    .replace(/\s+/gu, " ")
    .trim();
}

export interface PageFileInput {
  /** 块名（不是切页后的页名：切页的 _2 由重名去重补上）。 */
  readonly blockName: string;
  /** 块声明的主器件型号；空串表示没声明。 */
  readonly primary?: string;
  /** 这一页有没有器件；没有就走 placeholder。 */
  readonly hasParts: boolean;
}

/** 一页的文件名主干（不含扩展名、不含重名后缀）。 */
export function pageFileBase(input: PageFileInput): string {
  const name = input.blockName.trim();
  if (!input.hasParts) {
    const label = sanitizePlaceholder(name === "" ? "module" : name);
    return "placeholder_" + (label === "" ? "module" : label);
  }
  const english = englishSlug(name);
  const primary = sanitizeToken(input.primary ?? "");
  return primary === "" ? english : primary + "_" + english;
}

/** 加扩展名并保证同目录唯一：重名按 _2、_3 顺延（与华秋的 _2 切页后缀同一种写法）。 */
export function uniquePageFile(base: string, used: Set<string>): string {
  let candidate = base;
  let index = 2;
  while (used.has(candidate)) {
    candidate = base + "_" + String(index);
    index += 1;
  }
  used.add(candidate);
  return candidate + SCH_EXT;
}
