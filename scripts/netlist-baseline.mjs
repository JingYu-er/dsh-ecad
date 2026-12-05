/**
 * 打印某份原理图的网络表基线摘要（计数 + 稳定序列化的 sha256 + 若干引脚样本）。
 *
 * 为什么用摘要而不是整份快照：整份快照会随夹具每次微调而变，diff 读起来噪声大；
 * 摘要只回答一件事——「这份图纸的电气内容是否还是那一份」。
 * 需要逐引脚差异时用 lib/engine/schematic/netlist.js 的 diffSnapshots，不要看这个文件。
 *
 * 用法：node scripts/netlist-baseline.mjs [图纸目录或入口文件]
 * 退出码恒为 0，只打印；是否一致由调用方（测试）判断。
 */

import { createHash } from "node:crypto";
import path from "node:path";

import { findRootSchematic, readSchematic } from "../lib/engine/schematic/model.js";
import { serializeSnapshot, snapshotOf } from "../lib/engine/schematic/netlist.js";

const target = process.argv[2] ?? path.join("test", "fixtures", "kicad-10-d-nfc");
const root = target.endsWith(".kicad_sch") ? target : findRootSchematic(target);
if (root === null || root === "") {
  console.error(`找不到入口图纸：${target}`);
  process.exit(2);
}

const { report } = readSchematic(root);
const snapshot = snapshotOf(report);
const text = serializeSnapshot(snapshot);

let pinsConnected = 0;
for (const part of snapshot.parts) {
  for (const pin of part.pins) if (pin.net !== "") pinsConnected += 1;
}

const result = {
  rootFile: path.basename(snapshot.rootFile),
  parts: snapshot.parts.length,
  nets: snapshot.nets.length,
  pinsConnected,
  bytes: Buffer.byteLength(text, "utf8"),
  sha256: createHash("sha256").update(text, "utf8").digest("hex"),
  sample: snapshot.parts.slice(0, 8).map((part) => ({
    ref: part.ref,
    value: part.value,
    pins: part.pins.slice(0, 4).map((pin) => `${pin.number}:${pin.net === "" ? "-" : pin.net}`),
  })),
};
console.log(JSON.stringify(result, null, 2));
