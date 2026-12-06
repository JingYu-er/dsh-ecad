// 工具链路守卫：注册面、命名、描述与「不与固件插件撞名」四件事一次查完。
//
// 起不到进程：stub ctx 只收 register 结果，随后逐条检查工具定义。
// 运行：node test/tool-contract-units.test.mjs（需先 npm run build）

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";

/** 当前对外承诺的工具清单（新增/删除都会在这里显形）。 */
const GOLDEN = [
  "ecad_ds_fetch",
  "ecad_ds_list",
  "ecad_ds_lookup",
  "ecad_layout_fix",
  "ecad_part_search",
  "ecad_pdf_read",
  "ecad_sch_check",
  "ecad_sch_pins",
  "ecad_sch_read",
  "ecad_sch_redraw",
  "ecad_sch_review",
  "ecad_sch_to_ioc",
  "ecad_bom",
  "ecad_brief",
  "ecad_check",
  "ecad_design",
  "ecad_export",
  "ecad_init",
  "ecad_libs",
  "ecad_package",
  "ecad_step",
  "ecad_emc",
  "ecad_impedance",
  "ecad_mech",
  "ecad_netgate",
  "ecad_part_import",
  "ecad_pcb_3d",
  "ecad_pcb_autoroute",
  "ecad_pcb_gerber",
  "ecad_pcb_ipc",
  "ecad_pcb_layout",
  "ecad_pcb_links",
  "ecad_pcb_routing",
  "ecad_pcb_layers",
  "ecad_pcb_reference",
  "ecad_pcb_bus",
  "ecad_pcb_escape",
  "ecad_pcb_silk",
  "ecad_pcb_candidates",
  "ecad_pcb_widen",
  "ecad_pcb_ortho",
  "ecad_pcb_diff",
  "ecad_verify",
  "ecad_pcb_place",
  "ecad_pcb_render",
  "ecad_pcb_route",
  "ecad_pcb_swap",
  "ecad_power",
  "ecad_sch_draw",
  "ecad_sch_edit",
  "ecad_sch_emit",
  "ecad_sch_sync",
  "ecad_stackup",
  "ecad_symbol_footprint",
];

async function collectTools() {
  const mod = await import(pathToFileURL(join(process.cwd(), "lib", "index.js")).href);
  const tools = [];
  const noop = () => {};
  const base = {
    tools: {
      register(definition) {
        tools.push(definition);
        return noop;
      },
    },
    inject: (_deps, fn) => {
      try {
        fn(base);
      } catch {
        /* 与工具注册无关的失败不影响这份清单 */
      }
    },
    on: noop,
    emit: noop,
    effect: noop,
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    subprocess: { spawn: noop, resolveExecutable: async () => "" },
    jobs: { start: () => "job" },
  };
  const ctx = new Proxy(base, { get: (target, key) => (key in target ? target[key] : undefined) });
  mod.apply(ctx);
  return tools;
}

test("工具链路：注册 54 个，名字、描述、参数与输出齐备", async () => {
  const tools = await collectTools();
  const names = tools.map((item) => String(item.name));
  assert.deepEqual([...names].sort(), [...GOLDEN].sort(), "工具清单与约定的 54 个不一致");
  assert.equal(new Set(names).size, names.length, "工具名有重复");
  for (const def of tools) {
    assert.equal(typeof def.description, "string", def.name + " 缺 description");
    assert.ok(def.description.length >= 8, def.name + " 的 description 太短");
    assert.ok(def.parameters !== undefined, def.name + " 缺 parameters");
    assert.equal(def.parameters.type, "object", def.name + " 的 parameters 必须是 object");
    assert.ok(def.output !== undefined, def.name + " 缺 output");
    assert.ok(def.output.schema !== undefined, def.name + " 缺 output.schema");
    assert.equal(typeof def.execute, "function", def.name + " 缺 execute");
  }
});

test("工具链路：54 处可并发标记与超时都给了明确值", async () => {
  const tools = await collectTools();
  const noTimeout = tools.filter((def) => typeof def.timeoutMs !== "number" || def.timeoutMs <= 0).map((def) => def.name);
  assert.deepEqual(noTimeout, [], "这些工具没给 timeoutMs：\n" + noTimeout.join("\n"));
  const safe = tools.filter((def) => def.isConcurrencySafe === undefined).map((def) => def.name);
  assert.deepEqual(safe, [], "这些工具没声明 isConcurrencySafe：\n" + safe.join("\n"));
});

test("工具链路：与固件插件 dsh-stm32 不撞名", async (t) => {
  const siblings = join(process.cwd(), "..", "dsh-stm32", "src", "tools");
  if (!existsSync(siblings)) {
    t.skip("同级目录没有 dsh-stm32 仓库，跳过撞名检查");
    return;
  }
  const theirs = new Set();
  for (const file of readdirSync(siblings)) {
    if (!file.endsWith(".ts")) continue;
    const text = readFileSync(join(siblings, file), "utf8");
    for (const matched of text.matchAll(/_TOOL = "([a-z0-9_]+)"/gu)) {
      if (matched[1] !== undefined) theirs.add(matched[1]);
    }
  }
  assert.ok(theirs.size > 20, "没能从 dsh-stm32 里读出工具名（实际 " + String(theirs.size) + " 个）");
  const tools = await collectTools();
  const shared = tools.map((item) => String(item.name)).filter((name) => theirs.has(name));
  assert.deepEqual(shared, [], "这些工具名与 dsh-stm32 重复，两个插件同时装会撞注册表：\n" + shared.join("\n"));
});
