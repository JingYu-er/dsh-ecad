/**
 * 板级引脚分区对账（S256）：两块 PCB 的「哪些脚连在一起」是否等价。
 *
 * 为什么按分区而不按网名：tscircuit 产物与网表建板对同一网络可能用不同名字
 * （/GND 与 /GND_1），按名字比会把等价的两块板全报成差异；反过来两个网被误短时，
 * 按名字又看不出是哪几只脚。分区比只看连通簇，差异能点名到引脚。
 *
 * 用法：
 *   node scripts/pcb-partition.mjs --a <旧板> --b <新板> [--json]
 * 退出码：0 等价、1 有差异、2 参数或解析失败。
 */

import { readFileSync } from "node:fs";
import { parsePcbText } from "../lib/engine/schematic/pcb.js";
import { partitionDiff } from "../lib/engine/schematic/netlist.js";

function argOf(name, fallback = "") {
  const index = process.argv.indexOf(name);
  return index >= 0 ? (process.argv[index + 1] ?? fallback) : fallback;
}

const a = argOf("--a");
const b = argOf("--b");
if (a === "" || b === "") {
  console.error("用法：node scripts/pcb-partition.mjs --a <旧板.kicad_pcb> --b <新板.kicad_pcb> [--json]");
  process.exit(2);
}

function pinSets(file) {
  const report = parsePcbText(readFileSync(file, "utf8"), file);
  const sets = [];
  let pads = 0;
  for (const [name, list] of report.nets) {
    const pins = list.map((pad) => pad.ref + "." + pad.number);
    pads += pins.length;
    sets.push({ name, pins });
  }
  return { report, sets, pads };
}

let left;
let right;
try {
  left = pinSets(a);
  right = pinSets(b);
} catch (error) {
  console.error("解析失败：" + (error instanceof Error ? error.message : String(error)));
  process.exit(2);
}

const diff = partitionDiff(left.sets, right.sets);
const result = {
  ok: diff.ok,
  a: { file: a, footprints: left.report.footprints, nets: left.sets.length, pads: left.pads },
  b: { file: b, footprints: right.report.footprints, nets: right.sets.length, pads: right.pads },
  pinsOnlyInA: diff.pinsOnlyInBefore,
  pinsOnlyInB: diff.pinsOnlyInAfter,
  changes: diff.changes,
  summary: diff.summary,
};

if (process.argv.includes("--json")) {
  console.log(JSON.stringify(result, null, 2));
} else {
  console.log("A " + a + "：" + result.a.footprints + " 件 / " + result.a.nets + " 网 / " + result.a.pads + " 焊盘");
  console.log("B " + b + "：" + result.b.footprints + " 件 / " + result.b.nets + " 网 / " + result.b.pads + " 焊盘");
  console.log(diff.ok ? "分区等价：两侧连通簇完全一致（与网名无关）" : "分区不等价：" + diff.summary);
  for (const change of diff.changes.slice(0, 5)) {
    console.log("  " + change.kind + "：" + change.pins.join("、") + "（A " + change.before.length + " 团 / B " + change.after.length + " 团）");
  }
  if (result.pinsOnlyInA.length > 0) console.log("只在 A 的脚：" + result.pinsOnlyInA.slice(0, 10).join("、"));
  if (result.pinsOnlyInB.length > 0) console.log("只在 B 的脚：" + result.pinsOnlyInB.slice(0, 10).join("、"));
}
process.exit(diff.ok ? 0 : 1);
