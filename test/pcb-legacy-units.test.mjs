import { test } from "node:test";
import assert from "node:assert/strict";
import { registerPcbTools } from "../lib/tools/pcb.js";
import { NO_SOURCE_ERROR, planFromSources } from "../lib/engine/ecad/pcb/place-source.js";

// 只收集工具定义、不执行：真执行要 KiCad python，单测不拉起外部进程。
function registerAll() {
  const tools = new Map();
  registerPcbTools({
    tools: {
      register: (definition) => {
        tools.set(definition.name, definition);
        return () => {};
      },
    },
    get: () => undefined,
  });
  return tools;
}

function propsOf(definition) {
  return definition.parameters.properties;
}

// 电源那三段是输出结构：参数表里从来没有它们，别在参数里找。
function outputPropsOf(definition) {
  return definition.output?.schema?.properties ?? {};
}

// P2 清理删掉了四个死函数（buildRouteScript/parseRouteOutput/applyOrthogonalize/readOrthogonalize），
// 但 ecad_pcb_route 本身必须保留：KRT 缺失时它是唯一兜底，所以这里先钉住它还在、还能用。
test("ecad_pcb_route 仍然注册，且不再接受 singleLayer", () => {
  const route = registerAll().get("ecad_pcb_route");
  assert.ok(route !== undefined, "ecad_pcb_route 是保留工具，不能因为清理被删");
  const props = propsOf(route);
  assert.equal(Object.hasOwn(props, "singleLayer"), false, "singleLayer 一直是死参数（schema 从未暴露），P2 已彻底删除");
  assert.ok(Object.hasOwn(props, "nets"), "布哪些网依然可选");
  assert.ok(Object.hasOwn(props, "apply"), "默认只预览、apply 才写盘的行为要保留");
});

// place 的事实源顺序：原理图网表优先，circuit.json 只有显式 legacyCircuit 才作为旧路读取。
test("ecad_pcb_place 声明 legacyCircuit，描述写明网表优先", () => {
  const place = registerAll().get("ecad_pcb_place");
  assert.ok(place !== undefined);
  const props = propsOf(place);
  assert.equal(props.legacyCircuit?.type, "boolean", "旧路开关必须是显式布尔参数，不能默认打开");
  assert.match(props.legacyCircuit.description, /circuit\.json/u);
  assert.match(place.description, /网表/u);
  assert.match(place.description, /legacyCircuit/u);
  assert.equal(Object.hasOwn(props, "singleLayer"), false);
});

// 电源只剩 power.ts 的预算：coarse 的三段输出字段必须从 schema 消失，避免又混进一份粗算。
test("ecad_power 不再输出 coarse 的 thin/vias/powerFindings", () => {
  const power = registerAll().get("ecad_power");
  assert.ok(power !== undefined);
  assert.ok(power.output?.schema !== undefined, "ecad_power 必须声明输出结构");
  const props = outputPropsOf(power);
  for (const key of ["thin", "vias", "powerFindings"]) {
    assert.equal(Object.hasOwn(props, key), false, "coarse 字段已删除：" + key);
  }
  assert.ok(Object.hasOwn(props, "rails"));
});

// 源优先级在引擎层的契约：都空就报人话错误；只有传了 circuit 文本才落到旧路。
test("place 源优先级：无源报错，circuit 文本才走旧路", () => {
  const empty = planFromSources({ circuitJsonText: "", netlistText: "", board: null });
  assert.equal(empty.ok, false);
  assert.equal(empty.error, NO_SOURCE_ERROR);

  const legacy = planFromSources({ circuitJsonText: "{}", netlistText: "", board: null });
  assert.equal(legacy.source, "circuit", "只有 pcb.ts 在 legacyCircuit 时才传 circuitJsonText，这里确认旧路仍然可用");
});
