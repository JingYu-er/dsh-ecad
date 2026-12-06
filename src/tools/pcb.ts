/**
 * PCB 工具聚合器（S291 从 4143 行拆出）：28 个 `ecad_pcb_*` 工具按类分到六个 part。
 *
 * 这里只做注册编排，不放实现：
 * - `place.ts` 落位与布线（place / route / autoroute）
 * - `render.ts` 出图与叠图（render / layers / diff / gerber / 3d）
 * - `checks.ts` 几何与网表体检（links / layout / routing / silk / bus / reference）
 * - `power.ts` 电源、叠层与机械约束（stackup / impedance / power / emc / mech / candidates）
 * - `docs.ts` 清单与文档（bom / brief / netgate）
 * - `edit.ts` 改板子（ipc / ortho / widen / escape / swap）
 *
 * 工具名、描述、参数 schema 与注册顺序与拆分前逐字一致；公共助手在 `pcb/shared.ts`，
 * 常量在 `pcb/names.ts` 并由此文件 `export *` 保持对外导出面不变。
 */

import type { DshContext } from "../types.js";
import { registerPcbPlace, registerPcbRoute, registerPcbAutoroute } from "./pcb/place.js";
import { registerPcbRender, registerPcbLayers, registerPcbDiff, registerPcbGerber, registerPcb3D } from "./pcb/render.js";
import { registerPcbLinks, registerPcbLayout, registerPcbRouting, registerPcbSilk, registerPcbBus, registerPcbReference } from "./pcb/checks.js";
import { registerPcbStackup, registerPcbImpedance, registerPcbPower, registerPcbEmc, registerPcbMech, registerPcbCandidates } from "./pcb/power.js";
import { registerPcbBom, registerPcbBrief, registerPcbNetgate } from "./pcb/docs.js";
import { registerPcbIpc, registerPcbOrtho, registerPcbWiden, registerPcbEscape, registerPcbSwap } from "./pcb/edit.js";

export * from "./pcb/names.js";

/**
 * 注册全部 PCB 工具（S291 拆成 6 个 part，每个工具一个函数）。
 *
 * 调用顺序与拆分前一致：工具清单、描述与参数 schema 都不变。
 */
export function registerPcbTools(ctx: DshContext): void {
  registerPcbPlace(ctx);
  registerPcbRoute(ctx);
  registerPcbAutoroute(ctx);
  registerPcbIpc(ctx);
  registerPcb3D(ctx);
  registerPcbSwap(ctx);
  registerPcbRender(ctx);
  registerPcbBom(ctx);
  registerPcbStackup(ctx);
  registerPcbImpedance(ctx);
  registerPcbNetgate(ctx);
  registerPcbBrief(ctx);
  registerPcbPower(ctx);
  registerPcbEmc(ctx);
  registerPcbMech(ctx);
  registerPcbLinks(ctx);
  registerPcbLayout(ctx);
  registerPcbRouting(ctx);
  registerPcbReference(ctx);
  registerPcbBus(ctx);
  registerPcbSilk(ctx);
  registerPcbCandidates(ctx);
  registerPcbWiden(ctx);
  registerPcbEscape(ctx);
  registerPcbOrtho(ctx);
  registerPcbDiff(ctx);
  registerPcbLayers(ctx);
  registerPcbGerber(ctx);
}
