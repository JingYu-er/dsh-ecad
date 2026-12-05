/**
 * emit.ts 纯函数单测：不落盘、不加载 builder、不读真实工程。
 *
 * 断言的着力点：
 *   · 端点只有「位号.引脚号」一种写法，坏写法返回 null 而不是猜
 *   · 位号按数值段排序（R2 在 R10 前），前缀与尾部仍按码点
 *   · 设计计划是 builder 的硬门：标题层级、>200 字、块内列器件、网络列引脚数
 *   · uuid 稳定化可重复、跨文本共用一张表，不同内容不会被抹成同一个值
 *   · 模型自检只报结构错误，不替人补网表（悬空位号留给布局阶段）
 *   · 版图常数与图纸尺寸是模块私有常量，用源码静态断言锁住 1.27 mm 栅格与横放尺寸
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildDesignPlan,
  compareRef,
  splitEndpoint,
  stableUuids,
  validateModel,
} from "../lib/engine/schematic/emit.js";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const EMIT_SOURCE = path.join(TEST_DIR, "..", "src", "engine", "schematic", "emit.ts");

function part(ref, libId, extra = {}) {
  return { ref, libId, ...extra };
}

function net(name, pins) {
  return { name, pins };
}

function demoModel(overrides = {}) {
  return {
    projectName: "demo",
    title: "Demo Board",
    parts: [
      part("U1", "MCU_ST_STM32F1:STM32F103C8Tx"),
      part("R1", "Device:R", { value: "10k" }),
      part("R2", "Device:R", { value: "1k" }),
      part("C1", "Device:C", { value: "100nF" }),
      part("Y1", "Device:Crystal"),
      part("SW1", "Switch:SW_Push"),
      part("D1", "Device:LED"),
      part("J1", "Connector:Conn_01x04"),
    ],
    nets: [
      net("GND", ["U1.1", "C1.1", "R1.1"]),
      net("3V3", ["U1.2", "R1.2"]),
      net("LED", ["U1.3", "D1.1"]),
    ],
    blocks: [{ name: "主控与外设", description: "主控与就近去耦", parts: ["U1", "C1"] }],
    ...overrides,
  };
}

function designBlockSection(plan) {
  return plan.slice(plan.indexOf("## 功能块"), plan.indexOf("## 网络"));
}

test("splitEndpoint：按最后一个点拆位号与引脚号", () => {
  assert.deepEqual(splitEndpoint("R1.2"), { ref: "R1", pin: "2" });
  assert.deepEqual(splitEndpoint("U1.A10"), { ref: "U1", pin: "A10" });
  // BGA 引脚号本身可能带点，所以只能从右侧第一个点切
  assert.deepEqual(splitEndpoint("U1.A1.2"), { ref: "U1.A1", pin: "2" });
  assert.deepEqual(splitEndpoint("J1.1.2.3"), { ref: "J1.1.2", pin: "3" });
});

test("splitEndpoint：无点、点结尾、点开头都判为坏端点", () => {
  for (const bad of ["R1", "R1.", ".2", "", "."]) {
    assert.equal(splitEndpoint(bad), null, `应判为坏端点：${JSON.stringify(bad)}`);
  }
});

test("compareRef：位号数值段按数值比较，R2 在 R10 前", () => {
  assert.ok(compareRef("R2", "R10") < 0);
  assert.ok(compareRef("R10", "R2") > 0);
  assert.equal(compareRef("R10", "R10"), 0);
  // 前缀不同先比前缀码点
  assert.ok(compareRef("R1", "U1") < 0);
  assert.ok(compareRef("U1", "R1") > 0);
});

test("compareRef：数字相等时比尾部，无数字段排在有数字之后", () => {
  assert.ok(compareRef("R1A", "R1B") < 0);
  // 没有数字段算 NaN，按实现排在所有带数字的位号之后
  assert.ok(compareRef("R", "R1") > 0);
  assert.ok(compareRef("R1", "R") < 0);
  // 大小写不同按码点（大写在前）
  assert.ok(compareRef("R1", "r1") < 0);
});

test("compareRef：不符合 前缀+数字 的位号退化为整串码点比较", () => {
  assert.ok(compareRef("1R", "2R") < 0);
  // 一个匹配、一个不匹配时也走整串码点，不做数值拆分
  assert.ok(compareRef("1R", "R1") < 0);
});

test("compareRef：整表排序得到人读的自然序", () => {
  const refs = ["R10", "U2", "R2", "U1", "R1", "C10", "C2"];
  assert.deepEqual([...refs].sort(compareRef), ["C2", "C10", "R1", "R2", "R10", "U1", "U2"]);
});

test("buildDesignPlan：标题层级、长度与三段结构满足 builder 硬门", () => {
  const model = demoModel();
  const plan = buildDesignPlan(model);
  assert.ok(plan.startsWith("# "), "首行必须是一级标题");
  assert.match(plan, /^# demo 原理图设计计划$/mu);
  for (const heading of ["## 项目", "## 功能块", "## 网络"]) {
    assert.ok(plan.includes(heading), `缺少小节：${heading}`);
  }
  assert.ok(plan.trim().length > 200, `设计计划过短：${plan.trim().length}`);
  assert.ok(plan.endsWith("\n"), "行拼接后应以换行收尾");
  // 纯函数：同一模型两次结果一致，且不改动模型里的器件顺序
  assert.equal(buildDesignPlan(model), plan);
  assert.deepEqual(model.parts.map((item) => item.ref), ["U1", "R1", "R2", "C1", "Y1", "SW1", "D1", "J1"]);
});

test("buildDesignPlan：功能块一节按块列器件，声明块优先于前缀推断", () => {
  const plan = buildDesignPlan(demoModel());
  const section = designBlockSection(plan);
  assert.ok(section.includes("### 主控与外设"));
  // C1 按前缀本属无源，但被块 parts 声明，必须与 U1 同框，并按位号自然序
  assert.ok(section.includes("- 器件：C1、U1"), "声明块内器件按位号自然序");
  assert.ok(section.includes("### 无源与去耦"));
  assert.ok(section.includes("- 器件：R1、R2"), "未被声明的 R1/R2 按前缀归块");
  assert.ok(section.includes("主控与就近去耦"), "块说明来自模型");
  // 这行只统计 model.blocks 的声明块，推断出来的块不计入
  assert.ok(plan.includes("- 功能块数：1"));
});

test("buildDesignPlan：未声明块时按前缀推断并用内置说明，网络列引脚数", () => {
  const plan = buildDesignPlan(demoModel({ blocks: [] }));
  const section = designBlockSection(plan);
  assert.ok(section.includes("### 时钟"), "Y1 应归入时钟");
  assert.ok(section.includes("### 接口与连接"), "J1 应归入接口");
  assert.ok(section.includes("### 按键"), "SW1 应归入按键");
  assert.ok(section.includes("### 指示与保护"), "D1 应归入指示");
  assert.ok(plan.includes("- 功能块数：0"));
  assert.ok(plan.includes("- GND：3 个引脚"));
  assert.ok(plan.includes("- 3V3：2 个引脚"));
});

test("buildDesignPlan：空说明的声明块回落到占位文案", () => {
  const plan = buildDesignPlan(demoModel({
    blocks: [{ name: "自定义块", description: "", parts: ["U1"] }],
  }));
  const section = designBlockSection(plan);
  assert.ok(section.includes("### 自定义块"));
  assert.ok(section.includes("（未写说明）"));
});

const UUID_A = "11111111-1111-4111-8111-111111111111";
const UUID_B = "22222222-2222-4222-8222-222222222222";
const STABLE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

test("stableUuids：同一输入与种子两次得到同一结果，跨文本共用一张表", () => {
  const first = stableUuids([`u ${UUID_A}`, `${UUID_A} v`], "proj");
  const second = stableUuids([`u ${UUID_A}`, `${UUID_A} v`], "proj");
  assert.deepEqual(first, second);

  const stable = first[0].split(" ")[1];
  assert.equal(stable, first[1].split(" ")[0], "同一原始 uuid 在不同文本里必须换成同一个值");
  assert.match(stable, STABLE_UUID_RE);
  assert.notEqual(stable, UUID_A);
});

test("stableUuids：不同 uuid 不会被抹成同一个值", () => {
  const [text] = stableUuids([`${UUID_A} ${UUID_B}`], "proj");
  const [left, right] = text.split(" ");
  assert.notEqual(left, right);
  assert.match(left, STABLE_UUID_RE);
  assert.match(right, STABLE_UUID_RE);
});

test("stableUuids：换种子换映射；顺序敏感是设计选择", () => {
  assert.notEqual(stableUuids([UUID_A], "one")[0], stableUuids([UUID_A], "two")[0]);

  // 先出现的 uuid 拿 seed:0，后出现的拿 seed:1；顺序一换映射跟着换
  const [x] = stableUuids([`${UUID_A} ${UUID_B}`], "s");
  const [y] = stableUuids([`${UUID_B} ${UUID_A}`], "s");
  assert.notEqual(x.split(" ")[0], y.split(" ")[1]);
  assert.notEqual(x.split(" ")[1], y.split(" ")[0]);
});

test("stableUuids：非 uuid 文本原样保留，空输入返回空数组", () => {
  const plain = "wire 0xdeadbeef not-a-uuid\n";
  assert.deepEqual(stableUuids([plain], "s"), [plain]);
  assert.deepEqual(stableUuids([], "s"), []);

  const mixed = `head ${UUID_A} tail`;
  const stable = stableUuids([mixed], "s")[0];
  assert.ok(stable.startsWith("head ") && stable.endsWith(" tail"), "uuid 以外的字节不能被改动");
  // 大写 uuid 同样识别，输出统一为小写稳定值
  assert.match(stableUuids([UUID_A.toUpperCase()], "s")[0], STABLE_UUID_RE);
});

test("validateModel：合法模型没有问题", () => {
  assert.deepEqual(validateModel(demoModel()), []);
});

test("validateModel：重复位号与空位号各报一条", () => {
  const problems = validateModel(demoModel({
    parts: [part("R1", "Device:R"), part("R1", "Device:R"), part(" ", "Device:R")],
    nets: [],
    blocks: [],
  }));
  assert.ok(problems.includes("位号重复：R1"));
  assert.ok(problems.some((item) => item.includes("位号为空")));
});

test("validateModel：libId 必须是 Lib:Name", () => {
  const problems = validateModel(demoModel({
    parts: [part("R1", "Device")],
    nets: [],
    blocks: [],
  }));
  assert.ok(problems.some((item) => item.includes("R1 的 libId 不是 Lib:Name 形式：Device")));
});

test("validateModel：块声明指向不存在的位号", () => {
  const problems = validateModel(demoModel({
    blocks: [{ name: "电源", description: "", parts: ["U9"] }],
  }));
  assert.ok(problems.includes("块「电源」声明了不存在的器件：U9"));
});

test("validateModel：网络名为空与端点写法坏了", () => {
  const problems = validateModel(demoModel({
    nets: [
      net("", ["U1.1"]),
      net("GND", ["U1.1", "R1", "R1.", ".2", ""]),
    ],
    blocks: [],
  }));
  assert.ok(problems.includes("有网络名为空"));
  for (const bad of ["R1", "R1.", ".2", ""]) {
    assert.ok(problems.includes(`网络 GND 的端点写法坏了：${bad}`), `应报坏端点：${JSON.stringify(bad)}`);
  }
  // 写法正确的端点不能误报
  assert.ok(!problems.some((item) => item.includes("U1.1")));
});

test("validateModel：只查端点语法，不查位号是否存在", () => {
  const problems = validateModel(demoModel({
    nets: [net("GND", ["R99.1"])],
    blocks: [],
  }));
  assert.deepEqual(problems, [], "悬空位号留给布局阶段，自检只保写法");
});

test("版图常数都是 1.27 mm 的整数倍，图纸尺寸横放", () => {
  // 这些常量模块私有、公共 API 观察不到，只能静态断言，防止有人手改成非栅格值
  const source = readFileSync(EMIT_SOURCE, "utf8");
  const constants = {
    GRID_MM: 1.27,
    CELL_W: 38.1,
    CELL_H: 25.4,
    MARGIN: 7.62,
    HEADER: 7.62,
    BLOCK_GAP: 12.7,
    COLUMN_GAP: 19.05,
    LABEL_LEN: 5.08,
    MIN_PITCH: 2.54,
  };
  for (const [name, expected] of Object.entries(constants)) {
    const match = new RegExp(`const ${name} = ([\\d.]+);`, "u").exec(source);
    assert.ok(match, `源码里找不到 ${name}`);
    const value = Number(match[1]);
    assert.equal(value, expected, `${name} 值变了`);
    const units = value / 1.27;
    assert.ok(Math.abs(units - Math.round(units)) < 1e-9, `${name} 不是 1.27 的整数倍`);
  }

  const papers = {
    A4: [297, 210],
    A3: [420, 297],
    A2: [594, 420],
    A1: [841, 594],
    A0: [1189, 841],
  };
  for (const [name, [width, height]] of Object.entries(papers)) {
    const match = new RegExp(`${name}: \\[(\\d+), (\\d+)\\]`, "u").exec(source);
    assert.ok(match, `源码里找不到 ${name} 图纸尺寸`);
    assert.deepEqual([Number(match[1]), Number(match[2])], [width, height]);
    assert.ok(width > height, `${name} 必须横放`);
  }
});
