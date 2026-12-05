/**
 * 这组单测钉的是「source 模型 → 落位输入」这一段：不经过 circuit.json，也不经过原理图导出的网表，
 * 手写的器件与网络必须原样变成 planBoard 认的 PcbNetlist。
 * 断言重点是三件容易静默出错的事：件数（少一件的板子也能打开）、位号/封装原样传递（换封装=换料）、
 * 以及没写封装的件必须留下诊断而不是抛异常消失。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { planBoard } from "../lib/engine/ecad/pcb/board-plan.js";
import {
  buildBoardSourceFromModel,
  buildBoardSourceFromProject,
  planBoardFromSource,
} from "../lib/engine/ecad/pcb/source-board.js";
import { sourceToEmitModel } from "../lib/engine/schematic/source.js";

/** 手写工程模型：5 颗件，故意做成「有封装 / 没封装 / 库里没有」三种都有。 */
const PROJECT = {
  schema: 1,
  projectName: "hand-written-demo",
  title: "手写 source 的最小工程",
  paper: "A4",
  parts: [
    {
      ref: "U1",
      libId: "MCU_ST_STM32F1:STM32F103C8Tx",
      value: "STM32F103C8T6",
      footprint: "Package_QFP:LQFP-48_7x7mm_P0.5mm",
    },
    { ref: "R1", libId: "Device:R", value: "10k", footprint: "Resistor_SMD:R_0402_1005Metric" },
    { ref: "R2", libId: "Device:R", value: "1k", footprint: "Resistor_SMD:R_0402_1005Metric" },
    // 故意不写封装：应进诊断、仍进 netlist，但落板时被 planBoard 跳过。
    { ref: "C1", libId: "Device:C", value: "100nF" },
    // 封装写了但本机库里没有：诊断要指出来；落位本身不受影响（planBoard 不查库）。
    { ref: "J1", libId: "Connector:USB_C_Receptacle", value: "USB-C", footprint: "Connector:USB_C_Receptacle_USB2.0_16P" },
  ],
  nets: [
    { name: "GND", pins: ["U1.8", "C1.2", "J1.A1"] },
    { name: "+3V3", pins: ["U1.9", "R1.1"] },
    { name: "LED", pins: ["R1.2", "R2.1"] },
    { name: "BOOT", pins: ["R2.2", "C1.1"] },
  ],
};

/** 假封装库：只有前两颗件的封装真的存在，J1 那个故意缺。 */
const KNOWN = new Set([
  "Package_QFP:LQFP-48_7x7mm_P0.5mm",
  "Resistor_SMD:R_0402_1005Metric",
]);

const footprintExists = (library, name) => KNOWN.has(library + ":" + name);

function build() {
  return buildBoardSourceFromProject(PROJECT, { footprintExists });
}

function codesOf(source) {
  return source.diagnostics.map((item) => item.code);
}

function codesFor(source, ref) {
  return source.diagnostics.filter((item) => item.where === ref).map((item) => item.code);
}

test("手写 source 的 5 颗件全部变成落位输入，位号 / 值 / 封装原样传递", () => {
  const source = build();
  assert.equal(source.source, "source");
  assert.equal(source.project, "hand-written-demo");
  assert.equal(source.netlist.parts.length, PROJECT.parts.length);

  const byRef = new Map(source.netlist.parts.map((part) => [part.ref, part]));
  assert.deepEqual([...byRef.keys()], ["U1", "R1", "R2", "C1", "J1"]);
  assert.equal(byRef.get("U1").footprint, "Package_QFP:LQFP-48_7x7mm_P0.5mm");
  assert.equal(byRef.get("U1").value, "STM32F103C8T6");
  assert.equal(byRef.get("C1").footprint, "");

  // 「位号.引脚号」要拆到每颗件的 pads 上，planBoard 就是靠它给焊盘赋网。
  assert.deepEqual(
    byRef.get("R1").pins.map((pin) => [pin.number, pin.net]),
    [["1", "+3V3"], ["2", "LED"]],
  );
  assert.equal(source.netlist.nets.length, PROJECT.nets.length);
  assert.deepEqual(source.netlist.nets.map((net) => net.name), ["GND", "+3V3", "LED", "BOOT"]);
});

test("没写封装的件进诊断且不抛异常；写了但库里没有的也指出来", () => {
  const source = build();
  assert.deepEqual(codesFor(source, "C1"), ["pcb.source.part.no_footprint"]);
  assert.deepEqual(codesFor(source, "J1"), ["pcb.source.footprint.not_found"]);
  assert.deepEqual(codesFor(source, "U1"), []);
  // 这两类都是「还能落板、但要人补」的问题，不能升级成 error 把整次构建拦下。
  assert.ok(source.diagnostics.every((item) => item.severity === "warning"));
  assert.equal(source.placeable, 4);
  assert.equal(source.unplaceable, 1);
});

test("产出的 netlist 能被现有 planBoard 直接接受", () => {
  const source = build();
  const plan = planBoard(source.netlist, { project: "hand-written-demo" });

  assert.equal(plan.project, "hand-written-demo");
  assert.equal(plan.components.length, source.placeable);
  assert.deepEqual(
    plan.components.map((item) => item.ref).sort(),
    ["J1", "R1", "R2", "U1"],
  );
  assert.deepEqual(plan.skipped.map((item) => item.ref), ["C1"]);
  assert.match(plan.skipped[0].reason, /footprint/u);

  const u1 = plan.components.find((item) => item.ref === "U1");
  assert.ok(u1, "U1 应被摆上板");
  assert.equal(u1.library, "Package_QFP");
  assert.equal(u1.footprintName, "LQFP-48_7x7mm_P0.5mm");
  assert.equal(u1.value, "STM32F103C8T6");
  assert.ok(Number.isFinite(u1.xMm) && Number.isFinite(u1.yMm));
  // 网络必须跟着器件一路传进来，落位阶段就要有网名，后面赋网才不用再读原理图。
  assert.deepEqual(
    u1.pads.map((pad) => [pad.number, pad.net]).sort(),
    [["8", "GND"], ["9", "+3V3"]],
  );
  assert.ok(plan.board.widthMm > 0 && plan.board.heightMm > 0);

  // 同输入必须同输出，否则摆放没法做快照回归。
  assert.deepEqual(planBoard(source.netlist, { project: "hand-written-demo" }), plan);
});

test("planBoardFromSource 与直接 planBoard 是同一个结果", () => {
  const source = build();
  assert.deepEqual(planBoardFromSource(source), planBoard(source.netlist, { project: source.project }));
});

test("从 EmitModel（sourceToEmitModel）进来的结果与从 SourceProject 进来的一致", () => {
  const fromProject = build();
  const fromModel = buildBoardSourceFromModel(sourceToEmitModel(PROJECT), { footprintExists });

  assert.equal(fromModel.source, "model");
  assert.equal(fromModel.project, fromProject.project);
  assert.deepEqual(fromModel.netlist, fromProject.netlist);
  assert.equal(fromModel.placeable, fromProject.placeable);
  assert.equal(fromModel.unplaceable, fromProject.unplaceable);
  // 两个入口对同一份模型的判断也要一致，否则「选哪条入口」会改变构建结论。
  assert.deepEqual(
    fromModel.diagnostics.map((item) => item.code).sort(),
    fromProject.diagnostics.map((item) => item.code).sort(),
  );
});

test("没有封装库可比对时给一条「本次没查库」的提示，而不是假装都找到了", () => {
  const source = buildBoardSourceFromProject(PROJECT, { footprintRoot: "" });
  const codes = codesOf(source);
  assert.ok(codes.includes("pcb.source.footprint_check_skipped"));
  assert.ok(!codes.includes("pcb.source.footprint.not_found"));
  assert.equal(source.placeable, 4);
});

test("调用方显式关掉库检查时不产生「没查库」告警", () => {
  const source = buildBoardSourceFromProject(PROJECT, { checkFootprints: false });
  assert.deepEqual(codesOf(source), ["pcb.source.part.no_footprint"]);
  assert.equal(source.placeable, 4);
});

test("坏输入（重复位号 / 空位号 / 未知位号 / 坏端点）只出诊断，一次也不抛", () => {
  const model = {
    projectName: "broken",
    parts: [
      { ref: "R1", libId: "Device:R", value: "10k", footprint: "Resistor_SMD:R_0402_1005Metric" },
      { ref: "R1", libId: "Device:R", value: "22k" },
      { ref: "", libId: "Device:R", value: "1k" },
    ],
    nets: [
      { name: "N1", pins: ["R1.1", "X9.2", "R1"] },
      { name: "N1", pins: ["R1.2"] },
    ],
    blocks: [],
  };
  const source = buildBoardSourceFromModel(model, { checkFootprints: false });
  const codes = codesOf(source);

  assert.equal(source.netlist.parts.length, 1);
  assert.ok(codes.includes("pcb.source.part.duplicate"));
  assert.ok(codes.includes("pcb.source.part.ref_empty"));
  assert.ok(codes.includes("pcb.source.pin.unknown_ref"));
  assert.ok(codes.includes("pcb.source.pin.endpoint"));
  assert.ok(codes.includes("pcb.source.net.duplicate"));
  // 同名网络合并后，两颗真端点都留在同一颗件上，坏端点没有伪造连接。
  assert.deepEqual(source.netlist.parts[0].pins.map((pin) => pin.number), ["1", "2"]);
  assert.equal(source.netlist.nets.length, 1);
});

test("模型里没有器件时说清楚，不给一块空板", () => {
  const source = buildBoardSourceFromProject({ projectName: "empty", parts: [], nets: [] });
  assert.ok(codesOf(source).includes("pcb.source.part.none"));
  assert.equal(source.netlist.parts.length, 0);
  assert.equal(planBoardFromSource(source).components.length, 0);
});
