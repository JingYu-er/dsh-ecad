/**
 * 网络表快照的单测：夹具是真实工程 D_NFC_V1.3_1.1.2 的入口图纸。
 *
 * 断言的着力点：
 *   · 快照是纯函数——同一份读图结果跑两次，序列化字节必须一致（DoD 的可重复性）
 *   · 端点语法只有一种（位号.引脚号），且引脚表与网络表互为倒影（内部一致）
 *   · 差异能被逐条点出来——少一只器件、改一个值、一个引脚换网络，都要报对类型
 */

import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { findRootSchematic, readSchematic } from "../lib/engine/schematic/model.js";
import {
  compareEndpoint,
  describeDiff,
  diffSnapshots,
  pinEndpoint,
  serializeSnapshot,
  snapshotOf,
} from "../lib/engine/schematic/netlist.js";

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "kicad-10-d-nfc");

function loadSnapshot() {
  const root = findRootSchematic(FIXTURE);
  assert.ok(root !== null && root !== "", "找不到入口图纸");
  const { report } = readSchematic(root);
  return snapshotOf(report);
}

function sortedCopy(items) {
  return [...items];
}

test("端点语法是 位号.引脚号", () => {
  assert.equal(pinEndpoint("R1", "2"), "R1.2");
  assert.equal(pinEndpoint("U1", "A10"), "U1.A10");
});

test("端点排序按数值段，R2.2 排在 R2.10 之前", () => {
  const list = ["R2.10", "R2.2", "R2.1", "R1.10"].sort(compareEndpoint);
  assert.deepEqual(list, ["R1.10", "R2.1", "R2.2", "R2.10"]);
});

test("快照里器件与网络都按码点排序，端点是 位号.引脚号", () => {
  const snapshot = loadSnapshot();
  assert.ok(snapshot.parts.length >= 10, `器件太少：${String(snapshot.parts.length)}`);
  assert.ok(snapshot.nets.length >= 10, `网络太少：${String(snapshot.nets.length)}`);

  const refs = snapshot.parts.map((part) => part.ref);
  assert.deepEqual(refs, sortedCopy(refs).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)));

  const names = snapshot.nets.map((net) => net.name);
  assert.deepEqual(names, sortedCopy(names).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)));

  for (const net of snapshot.nets) {
    for (const endpoint of net.pins) {
      assert.match(endpoint, /^[^.]+\.\S+$/u, `端点不是 位号.引脚号：${endpoint}`);
    }
  }
});

test("快照是纯函数：同一份读图结果序列化两次字节一致", () => {
  const first = loadSnapshot();
  const second = loadSnapshot();
  assert.equal(serializeSnapshot(first), serializeSnapshot(second));
  assert.ok(serializeSnapshot(first).endsWith("\n"), "稳定序列化应以换行收尾");
  const parsed = JSON.parse(serializeSnapshot(first));
  assert.equal(parsed.parts.length, first.parts.length, "稳定序列化必须是可解析的 JSON");
  assert.equal(parsed.nets.length, first.nets.length, "稳定序列化必须是可解析的 JSON");
});

test("引脚表与网络表互为倒影", () => {
  const snapshot = loadSnapshot();
  const endpointsOfParts = new Map();
  for (const part of snapshot.parts) {
    for (const pin of part.pins) endpointsOfParts.set(pinEndpoint(part.ref, pin.number), pin.net);
  }

  for (const net of snapshot.nets) {
    for (const endpoint of net.pins) {
      assert.ok(endpointsOfParts.has(endpoint), `网络 ${net.name} 引用了不存在的引脚 ${endpoint}`);
      assert.equal(endpointsOfParts.get(endpoint), net.name, `引脚 ${endpoint} 的归属与网络表不一致`);
    }
  }

  const netNames = new Set(snapshot.nets.map((net) => net.name));
  let connected = 0;
  for (const [endpoint, net] of endpointsOfParts) {
    if (net === "") continue;
    connected += 1;
    assert.ok(netNames.has(net), `引脚 ${endpoint} 指向未登记的网络 ${net}`);
  }
  assert.ok(connected > 0, "没有任何已连网络，夹具或建网逻辑退化");
});

test("与 D_NFC 基线比对：器件/网络/连接引脚与摘要都不许变", async () => {
  const { createHash } = await import("node:crypto");
  const { readFileSync } = await import("node:fs");
  const baseline = JSON.parse(readFileSync(path.join(FIXTURE, "netlist-baseline.json"), "utf8"));
  const snapshot = loadSnapshot();
  let connected = 0;
  for (const part of snapshot.parts) {
    for (const pin of part.pins) if (pin.net !== "") connected += 1;
  }
  assert.equal(snapshot.parts.length, baseline.parts, "器件数变了：先确认是想要的改动，再更新基线");
  assert.equal(snapshot.nets.length, baseline.nets, "网络数变了");
  assert.equal(connected, baseline.pinsConnected, "连上的引脚数变了");
  const digest = createHash("sha256").update(serializeSnapshot(snapshot), "utf8").digest("hex");
  assert.equal(digest, baseline.sha256, "网络表摘要变了：逐引脚差异用 diffSnapshots 看，别直接改基线");
});

test("同一份快照自比对：ok 且总结说一致", () => {
  const snapshot = loadSnapshot();
  const diff = diffSnapshots(snapshot, snapshot);
  assert.equal(diff.ok, true);
  assert.equal(diff.pinNetChanges.length, 0);
  assert.equal(diff.netPinChanges.length, 0);
  assert.match(diff.summary, /一致/u);
});

test("改一个器件值能报成字段差异，而不是笼统的“不一样”", () => {
  const before = loadSnapshot();
  const target = before.parts[0];
  assert.ok(target !== undefined);
  const after = {
    ...before,
    parts: before.parts.map((part) =>
      part.ref === target.ref ? { ...part, value: (part.value || "") + "_EDITED" } : part,
    ),
  };
  const diff = diffSnapshots(before, after);
  assert.equal(diff.ok, false);
  assert.deepEqual(diff.changedParts.map((change) => `${change.ref}:${change.field}`), [`${target.ref}:value`]);
  assert.match(describeDiff(diff), /器件字段变了/u);
});

test("少一只器件能被点名", () => {
  const before = loadSnapshot();
  const dropped = before.parts[0];
  assert.ok(dropped !== undefined);
  const after = { ...before, parts: before.parts.filter((part) => part.ref !== dropped.ref) };
  const diff = diffSnapshots(before, after);
  assert.equal(diff.ok, false);
  assert.deepEqual(diff.partsOnlyInBefore, [dropped.ref]);
  assert.match(describeDiff(diff), new RegExp(`改前有、改后没有的器件`, "u"));
});

test("一个引脚换网络能在引脚表与网络表两边同时报出", () => {
  const before = loadSnapshot();
  const net = before.nets.find((item) => item.pins.length >= 2);
  assert.ok(net !== undefined, "夹具里找不到两脚以上网络");
  const moved = net.pins[0];
  const dot = moved.lastIndexOf(".");
  const ref = moved.slice(0, dot);
  const pin = moved.slice(dot + 1);

  const after = {
    ...before,
    parts: before.parts.map((part) =>
      part.ref === ref ? { ...part, pins: part.pins.map((item) => (item.number === pin ? { ...item, net: "EDITED_NET" } : item)) } : part,
    ),
    nets: before.nets.map((item) => (item.name === net.name ? { ...item, pins: item.pins.filter((endpoint) => endpoint !== moved) } : item)),
  };

  const diff = diffSnapshots(before, after);
  assert.equal(diff.ok, false);
  const change = diff.pinNetChanges.find((item) => item.ref === ref && item.pin === pin);
  assert.ok(change !== undefined, "引脚归属变化没被报出");
  assert.equal(change.before, net.name);
  assert.equal(change.after, "EDITED_NET");

  const netChange = diff.netPinChanges.find((item) => item.net === net.name);
  assert.ok(netChange !== undefined, "网络端点变化没被报出");
  assert.deepEqual(netChange.onlyInBefore, [moved]);
});
