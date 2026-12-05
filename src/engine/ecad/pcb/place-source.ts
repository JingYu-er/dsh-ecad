/**
 * 落位事实源（S266）：把 circuit.json 与 KiCad 网表折成同一个 PlacePlan。
 *
 * 旧路读 tscircuit 的 circuit.json；默认建板路径已改成「从原理图导网表建板」，
 * 所以网表输入直接复用 board-plan 的 parseKicadNetlist/planBoard，不另写摆放算法。
 * 换源只发生在 planFromSources 里的一个 if：pcb.ts 只负责取文本、把结果写进板子。
 */
import { kindOf, readCircuitNetlist, type PartKind } from "./netlist.js";
import { planPlacement, type PlacementPlan } from "./placement.js";
import { parseKicadNetlist, planBoard } from "./board-plan.js";

/** 板框（mm，KiCad 坐标）。 */
export interface PlaceBoardBox {
  readonly x0Mm: number;
  readonly y0Mm: number;
  readonly widthMm: number;
  readonly heightMm: number;
}

/** 中间结构里的一颗件：两种输入都折成它，写板只用 ref/x/y/rotation。 */
export interface PlacePart {
  readonly ref: string;
  readonly x: number;
  readonly y: number;
  readonly rotation: number;
  readonly kind: PartKind;
  /** 封装引用：网表是 `Lib:Name`，circuit.json 是 tsci 的封装标识；空串 = 没有。 */
  readonly footprint: string;
  readonly value: string;
}

/** 落位中间结构：pcb.ts 转成 PlacementPlan 交给 apply 脚本。 */
export interface PlacePlan {
  readonly ok: boolean;
  readonly error: string;
  readonly source: "circuit" | "netlist" | "";
  readonly items: readonly PlacePart[];
  readonly board: { readonly widthMm: number; readonly heightMm: number };
  readonly unplaced: readonly string[];
  readonly notes: readonly string[];
}

export interface PlaceSourceInput {
  /** circuit.json 文本；空串 = 没有。 */
  readonly circuitJsonText: string;
  /** kicad 网表文本；空串 = 没有。 */
  readonly netlistText: string;
  /** 板上画出来的板框；null = 没有 Edge.Cuts。 */
  readonly board: PlaceBoardBox | null;
}

/** 两种事实源都没有时给用户的话：不静默生成空板。 */
export const NO_SOURCE_ERROR =
  "没有可用的事实源：没有 circuit.json，也没有 .kicad_sch 原理图。先跑 stm32_ecad_build，或在 hardware/ 下放一份 KiCad 原理图";

/** 没有原理图数据时 refineDecaps 只能跳过，这句进 notes。 */
export const DECAP_NO_SCHEMATIC_NOTE = "去耦拉近需要原理图数据：这次没找到 .kicad_sch，跳过（不影响摆放）";

const NO_BOARD_NOTE = "板上没有 Edge.Cuts 板框：按原点 0,0 落位，可能落在板外";

function fail(source: PlacePlan["source"], error: string): PlacePlan {
  return { ok: false, error, source, items: [], board: { widthMm: 0, heightMm: 0 }, unplaced: [], notes: [] };
}

/** 写进板子的坐标保留 3 位小数，与旧路一致。 */
function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/** 两种输入折成同一个 PlacePlan：circuit.json 优先，其次网表；都没有就报人话错误。 */
export function planFromSources(input: PlaceSourceInput): PlacePlan {
  if (input.circuitJsonText !== "") return planFromCircuit(input.circuitJsonText, input.board);
  if (input.netlistText !== "") return planFromNetlist(input.netlistText, input.board);
  return fail("", NO_SOURCE_ERROR);
}

/** 旧路：circuit.json → planPlacement；有板框时整体平移到板框原点（原来是 pcb.ts 里的循环）。 */
function planFromCircuit(text: string, board: PlaceBoardBox | null): PlacePlan {
  const model = readCircuitNetlist(text);
  if (!model.ok) return fail("circuit", model.error);
  const plan = planPlacement(model, board === null ? {} : { widthMm: board.widthMm, heightMm: board.heightMm });
  if (!plan.ok) return fail("circuit", plan.error);
  const byRef = new Map(model.parts.map((part) => [part.ref, part]));
  const notes = [...model.notes, ...plan.notes];
  if (board === null) notes.push(NO_BOARD_NOTE);
  const dx = board === null ? 0 : board.x0Mm;
  const dy = board === null ? 0 : board.y0Mm;
  const items = plan.items.map((item): PlacePart => {
    const part = byRef.get(item.ref);
    return {
      ref: item.ref,
      x: round3(item.x + dx),
      y: round3(item.y + dy),
      rotation: item.rotation,
      kind: item.kind,
      footprint: part === undefined ? "" : part.footprint,
      value: "",
    };
  });
  return {
    ok: true,
    error: "",
    source: "circuit",
    items,
    board: { widthMm: plan.board.width, heightMm: plan.board.height },
    unplaced: plan.unplaced,
    notes,
  };
}

/**
 * 新路：kicad 网表 → parseKicadNetlist + planBoard。
 * 网表没有封装尺寸只有封装名，板框由 planBoard 按器件面积估；有实际板框时按实际原点平移，
 * 估出来比实际板框大就写 note（器件可能落到板外），不悄悄改坐标。
 */
function planFromNetlist(text: string, board: PlaceBoardBox | null): PlacePlan {
  const netlist = parseKicadNetlist(text);
  if (netlist.parts.length === 0) {
    return fail("netlist", "网表里没有器件：原理图可能是空的，或器件还没标注位号");
  }
  const plan = planBoard(netlist, board === null ? {} : { originMm: [board.x0Mm, board.y0Mm] });
  if (plan.components.length === 0) {
    return fail("netlist", "网表里没有可落位的器件：所有器件的封装都缺库前缀或为空，先在原理图里补封装");
  }
  const notes: string[] = ["落位来源：原理图网表"];
  if (board === null) notes.push(NO_BOARD_NOTE);
  else if (plan.board.widthMm > board.widthMm + 0.5 || plan.board.heightMm > board.heightMm + 0.5) {
    notes.push(
      "网表按器件面积估板框 " + String(plan.board.widthMm) + "×" + String(plan.board.heightMm) +
      " mm，比实际板框 " + String(board.widthMm) + "×" + String(board.heightMm) + " mm 大：器件可能落到板外",
    );
  }
  if (plan.overflow) notes.push("器件比最小板框多，板框已按排布放大");
  if (plan.skipped.length > 0) {
    notes.push("网表里 " + String(plan.skipped.length) + " 颗件没有封装，已跳过：" + plan.skipped.map((item) => item.ref).join("、"));
  }
  const items = plan.components.map((component): PlacePart => ({
    ref: component.ref,
    x: round3(component.xMm),
    y: round3(component.yMm),
    rotation: component.angle,
    kind: kindOf(component.ref, component.footprint, component.pads.length),
    footprint: component.footprint,
    value: component.value,
  }));
  return {
    ok: true,
    error: "",
    source: "netlist",
    items,
    board: { widthMm: plan.board.widthMm, heightMm: plan.board.heightMm },
    unplaced: plan.skipped.map((item) => item.ref),
    notes,
  };
}

/** PlacePlan → apply 脚本认的 PlacementPlan（board 从宽高换名，其余原样）。 */
export function toPlacementPlan(plan: PlacePlan): PlacementPlan {
  return {
    ok: plan.ok,
    error: plan.error,
    board: { width: plan.board.widthMm, height: plan.board.heightMm },
    items: plan.items.map((item) => ({
      ref: item.ref,
      x: item.x,
      y: item.y,
      rotation: item.rotation,
      kind: item.kind,
    })),
    unplaced: [...plan.unplaced],
    notes: [...plan.notes],
  };
}

export interface DecapGate {
  readonly run: boolean;
  readonly note: string;
}

/**
 * 去耦拉近的前置判断：它要原理图里的电源脚，网表模式常常只有板子没有原理图，
 * 这时跳过并写一句说明，不把「没有数据」报成失败。
 */
export function decapGate(input: {
  readonly enabled: boolean;
  readonly schematicFile: string;
  readonly source: PlacePlan["source"];
}): DecapGate {
  if (!input.enabled) return { run: false, note: "" };
  if (input.schematicFile === "") return { run: false, note: DECAP_NO_SCHEMATIC_NOTE };
  return { run: true, note: "" };
}
