/**
 * 这组单测钉的是「网表 → 板子计划」这一步的确定性事实：
 * 解析段数对不上会静默丢件（板子看着能开、实际少件，最难查），
 * 封装拆分错会让 pcbnew 找不到库，布局不确定则无法用快照对比回归。
 * 所以断言都落在「数量、拆分结果、两次调用深比较」这些可复算的点上，而不是像素级坐标。
 */
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";

import { parseKicadNetlist, planBoard } from "../lib/engine/ecad/pcb/board-plan.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(here, "fixtures", "kicad-10-d-nfc", "pcb-netlist.net");

function loadFixture() {
  return parseKicadNetlist(readFileSync(FIXTURE, "utf8"));
}

test("夹具网表：43 器件 / 33 网络 / 123 引脚", () => {
  const netlist = loadFixture();
  assert.equal(netlist.parts.length, 43);
  assert.equal(netlist.nets.length, 33);
  const pins = netlist.parts.reduce((sum, part) => sum + part.pins.length, 0);
  assert.equal(pins, 123);
  // 网络名带 sheet 前缀，是 kicad-cli 导出的原样（不做归一化，否则会和 pcbnew 里建出来的网名不一致）。
  assert.ok(netlist.nets.every((net) => typeof net.name === "string" && net.name.length > 0));
  assert.ok(netlist.nets.every((net) => typeof net.code === "string" && net.code.length > 0));
});

test("planBoard 把 Lib:Name 拆成 library / footprintName", () => {
  const plan = planBoard(loadFixture());
  const cap = plan.components.find((item) => item.footprint === "Capacitor_SMD:C_0402_1005Metric");
  assert.ok(cap, "应存在 Capacitor_SMD:C_0402_1005Metric");
  assert.equal(cap.library, "Capacitor_SMD");
  assert.equal(cap.footprintName, "C_0402_1005Metric");
  // 拆分后拼回去必须等于原始 footprint，避免冒号切错位置。
  assert.equal(cap.library + ":" + cap.footprintName, cap.footprint);
});

test("确定性：同输入两次 planBoard 深比较相等", () => {
  const netlist = loadFixture();
  const first = planBoard(netlist, { project: "d-nfc" });
  const second = planBoard(netlist, { project: "d-nfc" });
  assert.deepEqual(second, first);
  // 换一个起点也要整体平移而不是重排：这里只校验件数与顺序不变。
  const shifted = planBoard(netlist, { project: "d-nfc", originMm: [50, 50] });
  assert.deepEqual(shifted.components.map((c) => c.ref), first.components.map((c) => c.ref));
});

test("无封装 / 缺库前缀的件进 skipped，且不进 components", () => {
  const synthetic = parseKicadNetlist(
    `(export (version "E")
      (components
        (comp (ref "R1") (value "10k") (footprint "Resistor_SMD:R_0402_1005Metric"))
        (comp (ref "R2") (value "10k") (footprint ""))
        (comp (ref "U1") (value "mcu") (footprint "NoColonFootprint"))
        (comp (ref "C1") (value "1u") (footprint "Capacitor_SMD:C_0402_1005Metric")))
      (nets
        (net (code "1") (name "GND")
          (node (ref "R1") (pin "1"))
          (node (ref "C1") (pin "1")))))`,
  );
  const plan = planBoard(synthetic);
  assert.deepEqual(plan.components.map((c) => c.ref).sort(), ["C1", "R1"]);
  const reasons = new Map(plan.skipped.map((item) => [item.ref, item.reason]));
  assert.equal(reasons.get("R2"), "footprint 为空");
  assert.equal(reasons.get("U1"), "footprint 缺少库前缀");
});

test("板框不小于最小尺寸，且所有器件落在板框内", () => {
  const plan = planBoard(loadFixture());
  assert.ok(plan.board.widthMm >= 60, "宽度下限 60mm");
  assert.ok(plan.board.heightMm >= 50, "高度下限 50mm");
  // 取整到 5mm：板框尺寸必须是 5 的倍数，否则工厂/图纸上会出现非整数边界。
  assert.equal(plan.board.widthMm % 5, 0);
  assert.equal(plan.board.heightMm % 5, 0);
  const [ox, oy] = plan.board.originMm;
  for (const comp of plan.components) {
    assert.ok(comp.xMm >= ox && comp.xMm <= ox + plan.board.widthMm, comp.ref + " x 应在板内");
    assert.ok(comp.yMm >= oy && comp.yMm <= oy + plan.board.heightMm, comp.ref + " y 应在板内");
  }
  // 夹具里的封装都能拆出库前缀（自定义库也一样），所以不该有 skipped。
  assert.equal(plan.skipped.length, 0);
  assert.equal(plan.components.reduce((sum, c) => sum + c.pads.length, 0), 123);
});

test("解析容错：引号转义与多余右括号不抛异常", () => {
  const text = `(export (version "E")
    (components (comp (ref "R1") (value "a\\"b") (footprint "Resistor_SMD:R_0402_1005Metric")))
    (nets (net (code "1") (name "N1") (node (ref "R1") (pin "1")))))
  )))`;
  const netlist = parseKicadNetlist(text);
  assert.equal(netlist.parts.length, 1);
  assert.equal(netlist.parts[0].value, 'a"b');
  assert.equal(netlist.nets.length, 1);
  assert.equal(netlist.parts[0].pins.length, 1);
});
