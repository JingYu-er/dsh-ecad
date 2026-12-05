/**
 * 本机 KiCad 符号库守卫：CI 没装 KiCad 时让依赖官方库/参考子集的用例 skip，而不是红。
 *
 * 用法（node:test 的 options 位置）：
 *   test("...", hostKicadSkip("本机没有 KiCad 符号库（CI 跳过）"), async () => { ... });
 * 本机库可用时返回 {}，用例照常执行，断言一条不少。
 *
 * 判断顺序（只用仓库现有 API，不新写符号查找逻辑）：
 *   1. ECAD_TEST_NO_KICAD=1 —— 强制按 CI 的行为跑一遍（本地复现 CI 的唯一手段）；
 *   2. needs 里给了本机路径的，逐个 existsSync，缺一个就 skip；
 *   3. kicadSymbolDirs() 非空 —— 有官方库目录；
 *   4. findSymbol("Device:R") 命中 —— 参考子集或官方库里确实有符号。
 */
import { existsSync } from "node:fs";
import { findSymbol, kicadSymbolDirs } from "../../lib/engine/schematic/symbol-map.js";

export const DEFAULT_SKIP_REASON = "本机没有 KiCad 符号库（CI 跳过）";

/** 本机是否真的能用 KiCad 符号（官方库目录或参考子集至少一个可用）。 */
export function hostKicadAvailable() {
  if (kicadSymbolDirs().length > 0) return true;
  try {
    return findSymbol("Device:R").found !== null;
  } catch {
    return false;
  }
}

/**
 * @param {string} [reason] 缺库时写进 skip 的原因，会显示在汇总里。
 * @param {string[]} [needs] 该用例额外依赖的本机路径，缺一个就 skip（例如写死的官方库文件）。
 */
export function hostKicadSkip(reason = DEFAULT_SKIP_REASON, needs = []) {
  if (process.env.ECAD_TEST_NO_KICAD === "1") return { skip: reason };
  const missing = needs.find((p) => !existsSync(p));
  if (missing !== undefined) return { skip: `${reason}：缺 ${missing}` };
  return hostKicadAvailable() ? {} : { skip: reason };
}
