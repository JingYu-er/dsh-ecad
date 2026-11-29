/**
 * 模块框图布局的离线单测（S247）。
 *
 * 为什么要有它：布局以前长在 client.js 的渲染函数里，问题只能靠「盯着看」发现——
 * 看图的人说乱，没人能指出哪两条线压在一起。搬成纯函数之后，这里用几何断言钉住三件事：
 *   · 框之间不许重叠（重叠 = 读不出边界）
 *   · 线的两端必须落在某个框的边上（不然线是凭空起头的）
 *   · 线的每一段（含圆角）不许穿过任何框（穿框 = 看不清谁连谁）
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { layoutDiagram } from "../lib/engine/schematic/layout.js";

function block(id, label, kind, refs) {
  return { id, label, kind, refs: refs ?? ["R1"] };
}

function link(from, to, label) {
  return { from, to, label: label ?? from + "→" + to, nets: [label ?? "N1"] };
}

/**
 * 路径采样：M 起点、L 直线、Q 二次贝塞尔（roundedPath 发出的 Q 带「控制点 + 终点」四个数）。
 * 每个直线段/曲线段各插 24 个点，用来判断有没有钻进框里。
 */
function samplePath(d) {
  const re = /([MLQ])\s*([-0-9.]+)\s+([-0-9.]+)(?:\s+([-0-9.]+)\s+([-0-9.]+))?/gu;
  const points = [];
  let current = { x: 0, y: 0 };
  let match = re.exec(d);
  while (match !== null) {
    const op = match[1];
    const a = { x: Number(match[2]), y: Number(match[3]) };
    if (op === "M") {
      current = a;
      points.push(current);
    } else if (op === "L") {
      for (let step = 0; step <= 24; step += 1) {
        points.push({ x: current.x + ((a.x - current.x) * step) / 24, y: current.y + ((a.y - current.y) * step) / 24 });
      }
      current = a;
    } else {
      const control = a;
      const end = { x: Number(match[4]), y: Number(match[5]) };
      for (let step = 0; step <= 24; step += 1) {
        const t = step / 24;
        const u = 1 - t;
        points.push({
          x: u * u * current.x + 2 * u * t * control.x + t * t * end.x,
          y: u * u * current.y + 2 * u * t * control.y + t * t * end.y,
        });
      }
      current = end;
    }
    match = re.exec(d);
  }
  return points;
}

/** 竖段的 x（折线里两次出现的那个 x），用来判断走线通道有没有重合。 */
function corridorOf(d) {
  // 第二个点就是第一折之后落脚的通道 x（起点/终点也会重复出现，不能拿「重复的 x」当通道）。
  const points = [...d.matchAll(/[ML]\s*(-?[0-9.]+)\s+(-?[0-9.]+)/gu)].map((item) => Number(item[1]));
  return points.length >= 2 ? points[1] : null;
}

function overlapArea(one, other) {
  const width = Math.min(one.x + one.w, other.x + other.w) - Math.max(one.x, other.x);
  const height = Math.min(one.y + one.h, other.y + other.h) - Math.max(one.y, other.y);
  if (width <= 0.01 || height <= 0.01) return 0;
  return width * height;
}

function onBorder(point, box, tolerance) {
  const insideX = point.x >= box.x - tolerance && point.x <= box.x + box.w + tolerance;
  const insideY = point.y >= box.y - tolerance && point.y <= box.y + box.h + tolerance;
  if (!insideX || !insideY) return false;
  return (
    Math.abs(point.x - box.x) <= tolerance ||
    Math.abs(point.x - (box.x + box.w)) <= tolerance ||
    Math.abs(point.y - box.y) <= tolerance ||
    Math.abs(point.y - (box.y + box.h)) <= tolerance
  );
}

function insideBox(point, box, tolerance) {
  return (
    point.x > box.x + tolerance &&
    point.x < box.x + box.w - tolerance &&
    point.y > box.y + tolerance &&
    point.y < box.y + box.h - tolerance
  );
}

function assertClean(layout) {
  for (let i = 0; i < layout.boxes.length; i += 1) {
    for (let j = i + 1; j < layout.boxes.length; j += 1) {
      assert.equal(overlapArea(layout.boxes[i], layout.boxes[j]), 0, "框重叠：" + layout.boxes[i].block.id + " / " + layout.boxes[j].block.id);
    }
  }
  for (const path of layout.paths) {
    for (const port of path.ports) {
      assert.ok(layout.boxes.some((box) => onBorder(port, box, 0.5)), "端口不在框边上：" + path.key);
    }
    for (const point of samplePath(path.d)) {
      for (const box of layout.boxes) {
        assert.ok(!insideBox(point, box, 1), "线穿过框：" + path.key + " 在 " + box.block.id + "（" + point.x.toFixed(1) + "," + point.y.toFixed(1) + "）");
      }
    }
    assert.ok(path.lx > 0 && path.lx < layout.width, "标签横向越界：" + path.key + " lx=" + path.lx.toFixed(1));
    assert.ok(path.ly > 0 && path.ly < layout.height, "标签纵向越界：" + path.key);
  }
}

test("星形：主控 + 8 个外设排成两列，连线不交叉、不压字", () => {
  const blocks = [block("mcu", "主控", "mcu")];
  for (let index = 0; index < 8; index += 1) blocks.push(block("p" + String(index), "外设" + String(index), "other", ["U" + String(index)]));
  const links = blocks.slice(1).map((item) => link("mcu", item.id));
  const layout = layoutDiagram({ blocks, links, powerNets: [] });
  assert.equal(layout.columns, 2);
  assert.equal(layout.paths.length, 8);
  assertClean(layout);
  const mcuBox = layout.boxes.find((box) => box.block.id === "mcu");
  const peripheralLeft = Math.min(...layout.boxes.filter((box) => box.block.id !== "mcu").map((box) => box.x));
  for (const path of layout.paths) {
    assert.equal(path.ports[0].x, mcuBox.x + mcuBox.w, "主控一侧应连在右边缘");
    assert.equal(path.ports[1].x, peripheralLeft, "外设一侧应连在左边缘");
  }
});

test("链：从主控起四层逐级往右，x 单调不回退", () => {
  // 不带主控时根的选取是「度数最高」，链条中间的块会被当成中心、两端折到同一列；
  // 真实原理图总有主控，这里显式给 mcu 当根，考的就是「逐级往右」。
  const blocks = ["mcu", "a", "b", "c"].map((id) => block(id, "模块" + id, id === "mcu" ? "mcu" : "other"));
  const links = [link("mcu", "a"), link("a", "b"), link("b", "c")];
  const layout = layoutDiagram({ blocks, links, powerNets: [] });
  assert.equal(layout.columns, 4);
  const xs = layout.boxes.map((box) => box.x);
  assert.deepEqual([...xs].sort((one, other) => one - other), xs);
  assertClean(layout);
});

test("反向边（外设写成 from）：从图形下方绕回，不横穿中间列", () => {
  // 左外侧看起来「最外面」，但横着的那一段必须跨过中间列，框就在那儿——只能从下方（或上方）绕。
  const blocks = [block("mcu", "主控", "mcu"), block("a", "外设A", "other"), block("b", "外设B", "other")];
  const links = [link("a", "mcu"), link("a", "b")];
  const layout = layoutDiagram({ blocks, links, powerNets: [] });
  assertClean(layout);
  const bottom = Math.max(...layout.boxes.map((box) => box.y + box.h));
  const back = layout.paths.find((path) => path.key.startsWith("a|mcu"));
  assert.ok(back !== undefined, "反向边没有生成");
  for (const point of samplePath(back.d)) assert.ok(point.y >= bottom - 0.01, "反向边没有走到框下方");
  assert.ok(back.ports.every((port) => Math.abs(port.y - (layout.boxes.find((box) => Math.abs(box.y + box.h - port.y) < 0.01)?.y + 62)) < 0.01), "反向边两端应落在框的底边");
});

test("同列两条边各自占通道，竖段不重合", () => {
  // 两个外设都挂在主控上 → 同在第 1 列；它们之间来回两条边都走该列右外侧，各自占一条通道。
  const blocks = [block("mcu", "主控", "mcu"), block("a", "外设A", "other"), block("b", "外设B", "other")];
  const links = [link("mcu", "a"), link("mcu", "b"), link("a", "b"), link("b", "a")];
  const layout = layoutDiagram({ blocks, links, powerNets: [] });
  assertClean(layout);
  const pair = layout.paths.filter((path) => path.key.startsWith("a|b") || path.key.startsWith("b|a"));
  assert.equal(pair.length, 2);
  const corridors = pair.map((path) => corridorOf(path.d));
  assert.notEqual(corridors[0], corridors[1], "同列两条边压在同一条通道上");
});

test("孤立模块单独一列，不会被塞进主控列", () => {
  const blocks = [block("mcu", "主控", "mcu"), block("a", "外设A", "other"), block("z", "只挂电源", "passive")];
  const layout = layoutDiagram({ blocks, links: [link("mcu", "a")], powerNets: [] });
  assert.equal(layout.columns, 3);
  assertClean(layout);
  const z = layout.boxes.find((box) => box.block.id === "z");
  const a = layout.boxes.find((box) => box.block.id === "a");
  assert.ok(z.x > a.x, "孤立模块应排在最后一列");
});

test("空图与缺图都返回可渲染的空画布，不抛错", () => {
  for (const input of [undefined, null, { blocks: [], links: [] }]) {
    const layout = layoutDiagram(input);
    assert.equal(layout.boxes.length, 0);
    assert.equal(layout.paths.length, 0);
    assert.ok(layout.width >= 360);
    assert.ok(layout.height >= 240);
  }
});

test("确定性：同一张图两次布局完全一致", () => {
  const blocks = [block("mcu", "主控", "mcu"), block("a", "外设A", "other"), block("b", "外设B", "keys")];
  const links = [link("mcu", "a"), link("mcu", "b"), link("a", "b")];
  assert.deepEqual(layoutDiagram({ blocks, links, powerNets: [] }), layoutDiagram({ blocks, links, powerNets: [] }));
});

test("连线 key 唯一：同一对框的两条边不会互相覆盖", () => {
  const blocks = [block("mcu", "主控", "mcu"), block("a", "外设A", "other")];
  const links = [link("mcu", "a", "I2C"), link("mcu", "a", "SPI")];
  const layout = layoutDiagram({ blocks, links, powerNets: [] });
  assert.equal(new Set(layout.paths.map((path) => path.key)).size, 2);
  assertClean(layout);
});
