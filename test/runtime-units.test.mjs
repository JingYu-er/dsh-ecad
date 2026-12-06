import assert from "node:assert/strict";
import test from "node:test";

import * as runtime from "../lib/engine/ecad/runtime.js";

// S290：tscircuit 运行时整条移除，runtime.js 只留一句给人看的结论。
// 旧导出必须真的消失——留着空壳会让调用方以为还能检测/安装。
const LEGACY_EXPORTS = [
  "ecadRuntimeDir",
  "ensureEcadRuntime",
  "ecadRuntimeStatus",
  "linkRuntimeIntoProject",
  "readRuntimeMeta",
  "runtimeInstallMode",
  "runtimeReady",
];

test("运行时已移除：只导出 ECAD_RUNTIME_RETIRED 这句结论", () => {
  assert.deepEqual(Object.keys(runtime).sort(), ["ECAD_RUNTIME_RETIRED"]);
  assert.equal(typeof runtime.ECAD_RUNTIME_RETIRED, "string");
  assert.match(runtime.ECAD_RUNTIME_RETIRED, /tscircuit/u);
  assert.match(runtime.ECAD_RUNTIME_RETIRED, /已移除|不再需要/u);
});

test("运行时已移除：旧的检测/安装导出确实不存在", () => {
  for (const name of LEGACY_EXPORTS) {
    assert.equal(Object.hasOwn(runtime, name), false, "旧导出应删除：" + name);
    assert.equal(runtime[name], undefined, "旧导出应删除：" + name);
  }
});
