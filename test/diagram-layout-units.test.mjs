import assert from "node:assert/strict";
import { test, describe } from "node:test";
import { layoutDiagram } from "../lib/engine/schematic/layout.js";

const block = (id, label, kind = "other", refs = ["U1"]) => ({ id, label, kind, refs });
const link = (from, to, label = "") => ({ from, to, label, nets: [] });

/** 把 SVG 路径拆成密集折线：直段按 24 步采样，二次贝塞尔按 t 采样。 */
function samplePath(d) {
  const tokens = d.match(/[MLHVQ][^MLHVQ]*/gu) ?? [];
  const points = [];
  let current = { x: 0, y: 0 };
  const num = (text) => (text.match(/-?\d+(?:\.\d+)?/gu) ?? []).map(Number);
  for (const token of tokens) {
    const command = token[0];
    const values = num(token.slice(1));
    if (command === "M" || command === "L") {
      for (let index = 0; index + 1 < values.length; index += 2) {
        const next = { x: values[index], y: values[index + 1] };
        if (command === "L" || points.length > 0) {
          for (let step = 1; step <= 24; step += 1) {
            points.push({ x: current.x + ((next.x - current.x) * step) / 24, y: current.y + ((next.y - current.y) * step) / 24 });
          }
        }
        current = next;
        points.push({ ...next });
      }
    } else if (command === "H") {
      const next = { x: values[0], y: current.y };
      for (let step = 1; step <= 24; step += 1) points.push({ x: current.x + ((next.x - current.x) * step) / 24, y: current.y });
      current = next;
    } else if (command === "V") {
      const next = { x: current.x, y: values[0] };
      for (let step = 1; step <= 24; step += 1) points.push({ x: current.x, y: current.y + ((next.y - current.y) * step) / 24 });
      current = next;
    } else if (command === "Q") {
      const control = { x: values[0], y: values[1] };
      const end = { x: values[2], y: values[3] };
      for (let step = 1; step <= 24; step += 1) {
        const t = step / 24;
        points.push({
          x: (1 - t) ** 2 * current.x + 2 * (1 - t) * t * control.x + t * t * end.x,
          y: (1 - t) ** 2 * current.y + 2 * (1 - t) * t * control.y + t * t * end.y,
        });
      }
      current = end;
    }
  }
  return points;
}

const inside = (point, box, pad = 1.5) =>
  point.x > box.x + pad && point.x < box.x + box.w - pad && point.y > box.y + pad && point.y < box.y + box.h - pad;

const overlap = (one, other) =>
  one.x < other.x + other.w && other.x < one.x + one.w && one.y < other.y + other.h && other.y < one.y + one.h;

const onBorder = (point, box) => {
  const near = (value, target) => Math.abs(value - target) < 1.5;
  const withinX = point.x > box.x - 1.5 && point.x < box.x + box.w + 1.5;
  const withinY = point.y > box.y - 1.5 && point.y < box.y + box.h + 1.5;
  return (withinY && (near(point.x, box.x) || near(point.x, box.x + box.w))) || (withinX && (near(point.y, box.y) || near(point.y, box.y + box.h)));
};

function assertClean(layout, blocks) {
  const boxes = layout.boxes;
  for (let index = 0; index < boxes.length; index += 1) {
    assert.ok(boxes[index].x >= 0 && boxes[index].y >= 0, "框要落在画布内: " + boxes[index].block.id);
    assert.ok(boxes[index].x + boxes[index].w <= layout.width + 1, "框不能超出画布右边界: " + boxes[index].block.id);
    assert.ok(boxes[index].y + boxes[index].h <= layout.height + 1, "框不能超出画布下边界: " + boxes[index].block.id);
    for (let other = index + 1; other < boxes.length; other += 1) {
      assert.ok(!overlap(boxes[index], boxes[other]), "框重叠: " + boxes[index].block.id + " / " + boxes[other].block.id);
    }
  }
  const byId = new Map(blocks.map((item) => [item.id, item]));
  for (const path of layout.paths) {
    const points = samplePath(path.d);
    const fromId = path.key.split("|")[0];
    const toId = path.key.split("|")[1].split("#")[0];
    const fromBox = boxes.find((box) => box.block.id === fromId);
    const toBox = boxes.find((box) => box.block.id === toId);
    assert.ok(fromBox !== undefined && toBox !== undefined, "连线的两端必须是已摆放的框: " + path.key);
    assert.ok(onBorder(points[0], fromBox), "起点要落在出发框边上: " + path.key);
    assert.ok(onBorder(points[points.length - 1], toBox), "终点要落在到达框边上: " + path.key);
    for (const point of points) {
      for (const box of boxes) {
        assert.ok(!inside(point, box), "线穿过了框 " + box.block.id + ": " + path.key);
      }
    }
    // 标签要落在间隙里：给文字 6.5 px/字、14 px 高的估值，不许压到任何框。
    const labelBox = {
      x: path.lx - ([...path.label].length * 6.5 + 8) / 2,
      y: path.ly - 13,
      w: [...path.label].length * 6.5 + 8,
      h: 16,
    };
    for (const box of boxes) {
      assert.ok(!overlap(labelBox, box), "标签压在框上: " + path.key + " → " + box.block.id);
    }
    assert.ok(path.lx >= 0 && path.lx <= layout.width && path.ly >= 0 && path.ly <= layout.height, "标签跑出画布: " + path.key);
  }
  assert.equal(byId.size, blocks.length);
}

describe("中心辐射布局（hub）", () => {
  const blocks = [
    block("mcu", "主控 STM32F103C8T6", "mcu"),
    block("usart", "调试串口"),
    block("sensor", "光照传感"),
    block("nfc", "NFC 天线与标签"),
    block("adc", "分压采样"),
    block("power", "供电", "power"),
    block("key", "按键", "keys"),
    block("led", "指示灯"),
    block("debug", "调试接口"),
  ];
  const links = [
    link("mcu", "usart", "USART1"),
    link("mcu", "sensor", "I2C1"),
    link("mcu", "adc", "ADC1"),
    link("mcu", "key", "GPIO"),
    link("mcu", "led", "GPIO"),
    link("nfc", "mcu", "SPI1"),
    link("power", "mcu", "3V3"),
    link("mcu", "debug", "SWD"),
    link("sensor", "nfc", "中断"),
  ];

  test("星形拓扑走中心辐射：主控居中，外设左右两列", () => {
    const layout = layoutDiagram({ blocks, links, powerNets: [] });
    assert.equal(layout.kind, "hub");
    assert.equal(layout.boxes.length, 9);
    const hub = layout.boxes.find((box) => box.block.id === "mcu");
    assert.ok(hub !== undefined);
    const left = layout.boxes.filter((box) => box.x < hub.x);
    const right = layout.boxes.filter((box) => box.x > hub.x);
    assert.equal(left.length, 4);
    assert.equal(right.length, 4);
    // 画布应当是「宽图」，不是一根竖条：9 块全排一列时会到 760 高。
    assert.ok(layout.width > layout.height, "画布应比高更宽: " + layout.width + "x" + layout.height);
  });

  test("中心辐射：框不重叠、端口在框边、线不穿框、标签不压框", () => {
    const layout = layoutDiagram({ blocks, links, powerNets: [] });
    assertClean(layout, blocks);
  });

  test("同一列的外设之间走内间隙，不穿同列更靠下的框", () => {
    const layout = layoutDiagram({ blocks, links, powerNets: [] });
    const peerEdge = layout.paths.find((path) => path.key.startsWith("sensor|nfc"));
    assert.ok(peerEdge !== undefined);
    const hub = layout.boxes.find((box) => box.block.id === "mcu");
    const leftBoxes = layout.boxes.filter((box) => box.x < hub.x);
    const columnRight = Math.max(...leftBoxes.map((box) => box.x + box.w));
    const points = samplePath(peerEdge.d);
    for (const point of points.slice(1, -1)) {
      assert.ok(point.x >= columnRight - 0.5, "外设之间的边应走在列右边的内间隙里: " + point.x);
      assert.ok(point.x < hub.x, "内间隙的通道不能压到主控框: " + point.x);
    }
  });

  test("跨列的外设之间走图形下方", () => {
    const layout = layoutDiagram({ blocks, links: [...links, link("sensor", "led", "状态")], powerNets: [] });
    const crossEdge = layout.paths.find((path) => path.key.startsWith("sensor|led"));
    assert.ok(crossEdge !== undefined);
    const bottom = Math.max(...layout.boxes.map((box) => box.y + box.h));
    const points = samplePath(crossEdge.d);
    assert.ok(Math.max(...points.map((point) => point.y)) >= bottom, "跨列的边要从内容下方绕过去");
    for (const point of points) assert.ok(!layout.boxes.some((box) => point.x > box.x + 1.5 && point.x < box.x + box.w - 1.5 && point.y > box.y + 1.5 && point.y < box.y + box.h - 1.5), "跨列的边不能穿框");
  });

  test("两个外设：左右各一列", () => {
    const layout = layoutDiagram({ blocks: [block("mcu", "主控", "mcu"), block("a", "串口"), block("b", "按键")], links: [link("mcu", "a"), link("mcu", "b")], powerNets: [] });
    assert.equal(layout.kind, "hub");
    const hub = layout.boxes.find((box) => box.block.id === "mcu");
    assert.equal(layout.boxes.filter((box) => box.x < hub.x).length, 1);
    assert.equal(layout.boxes.filter((box) => box.x > hub.x).length, 1);
  });
});

describe("分层布局（链式，主控不占多数时回退）", () => {
  test("链式依赖保持从左到右的层级", () => {
    const blocks = [block("mcu", "主控", "mcu"), block("a", "传感器"), block("b", "芯片"), block("c", "指示灯")];
    const links = [link("mcu", "a"), link("a", "b"), link("b", "c")];
    const layout = layoutDiagram({ blocks, links, powerNets: [] });
    assert.equal(layout.kind, "layered");
    const xOf = (id) => layout.boxes.find((box) => box.block.id === id).x;
    assert.ok(xOf("mcu") < xOf("a"));
    assert.ok(xOf("a") < xOf("b"));
    assert.ok(xOf("b") < xOf("c"));
    assertClean(layout, blocks);
  });
});

describe("边界与确定性", () => {
  test("空图返回空画布，不抛错", () => {
    const layout = layoutDiagram({ blocks: [], links: [], powerNets: [] });
    assert.equal(layout.kind, "empty");
    assert.deepEqual(layout.boxes, []);
    assert.deepEqual(layout.paths, []);
    assert.ok(layout.width > 0 && layout.height > 0);
  });

  test("同一张图两次布局结果完全一致", () => {
    const blocks = [block("mcu", "主控", "mcu"), block("a", "串口"), block("b", "按键")];
    const links = [link("mcu", "a", "USART1"), link("mcu", "b", "GPIO")];
    assert.deepEqual(layoutDiagram({ blocks, links, powerNets: [] }), layoutDiagram({ blocks, links, powerNets: [] }));
  });

  test("同一对框的多条边各有独立的 key", () => {
    const blocks = [block("mcu", "主控", "mcu"), block("a", "串口")];
    const links = [link("mcu", "a", "TX"), link("mcu", "a", "RX")];
    const layout = layoutDiagram({ blocks, links, powerNets: [] });
    assert.equal(new Set(layout.paths.map((path) => path.key)).size, layout.paths.length);
  });
});
