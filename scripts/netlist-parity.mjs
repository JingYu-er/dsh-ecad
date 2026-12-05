/**
 * 比对两份 kicad-cli 导出的网络表（.net）在**电连接**上是否等价。
 *
 * 为什么单独有这个脚本：kicad-cli 是唯一的第三方裁判（我们自己的读图端和我们的 emit
 * 是同一方），但它的 .net 里每个引脚带网名、带层次图路径，直接 diff 两份文本会因为
 * 「网名换了写法」「层次页文件名叫法不同」报出一屏无关差异，而真正的错误（两个网被短在
 * 一起）反而只体现成若干行网名变化。判据换成引脚分区——「哪些脚连在一起」——就只回答
 * 一个问题：这张重画的图在电上能不能替代原图。
 *
 * 分区比对的实现在 lib/engine/schematic/netlist.js 的 partitionDiff，与
 * diffSnapshots 共用同一套代码，不重复造；emit-d-nfc.mjs 也 import 这里的
 * readKicadNetlist 来做端到端复核，所以读取逻辑只能有一份。
 *
 * 用法（kicad-cli 导出必须由调用方在 shell 里先跑，node 里 spawn 会被沙箱挡掉）：
 *   kicad-cli sch export netlist -o a.net <源图>.kicad_sch
 *   kicad-cli sch export netlist -o b.net <重画图>.kicad_sch
 *   node scripts/netlist-parity.mjs a.net b.net [--json] [--allow-mismatch]
 *
 * 退出码：0=分区等价；1=不等价；2=用法或解析错误。--allow-mismatch 只用于"先看结论"。
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { partitionDiff } from "../lib/engine/schematic/netlist.js";

/**
 * 极简 s-expression 解析：.net 是纯 s-expr，只用到列表、双引号字符串与原子。
 * 不引依赖也不复用读图端的解析器——那边认的是 .kicad_sch 的版本化结构，
 * 而 .net 是另一个格式，混用会让"解析失败"这种底层问题难以定位。
 */
function parseSexpr(text) {
  let index = 0;
  const skip = () => {
    while (index < text.length && /\s/u.test(text[index])) index += 1;
  };
  const read = () => {
    skip();
    if (text[index] === "(") {
      index += 1;
      const list = [];
      for (;;) {
        skip();
        if (index >= text.length) throw new Error("括号未闭合");
        if (text[index] === ")") {
          index += 1;
          return list;
        }
        list.push(read());
      }
    }
    if (text[index] === '"') {
      index += 1;
      let value = "";
      for (;;) {
        if (index >= text.length) throw new Error("字符串未闭合");
        if (text[index] === "\\") {
          value += text[index + 1];
          index += 2;
          continue;
        }
        if (text[index] === '"') {
          index += 1;
          return value;
        }
        value += text[index];
        index += 1;
      }
    }
    let atom = "";
    while (index < text.length && !/[\s()]/u.test(text[index])) {
      atom += text[index];
      index += 1;
    }
    return atom;
  };
  return read();
}

const field = (node, name) => {
  if (!Array.isArray(node)) return undefined;
  const hit = node.find((item) => Array.isArray(item) && item[0] === name);
  return hit === undefined ? undefined : hit[1];
};

/** 把一份 .net 解析成 [{name, pins:[ref.pin]}]；端点语法与 netlist.js 的 pinEndpoint 一致。 */
export function readKicadNetlist(file) {
  const tree = parseSexpr(readFileSync(file, "utf8"));
  if (!Array.isArray(tree)) throw new Error("顶层不是 s-expr");
  const netsNode = tree.find((item) => Array.isArray(item) && item[0] === "nets");
  if (netsNode === undefined) throw new Error("找不到 (nets ...) 段");
  const nets = [];
  for (const node of netsNode.slice(1)) {
    if (!Array.isArray(node) || node[0] !== "net") continue;
    const name = field(node, "name") ?? "";
    const pins = [];
    for (const child of node) {
      if (!Array.isArray(child) || child[0] !== "node") continue;
      const ref = field(child, "ref");
      const pin = field(child, "pin");
      if (typeof ref !== "string" || typeof pin !== "string") continue;
      pins.push(`${ref}.${pin}`);
    }
    nets.push({ name, pins });
  }
  return nets;
}

function main(args) {
  const flags = new Set(args.filter((item) => item.startsWith("--")));
  const files = args.filter((item) => !item.startsWith("--"));
  if (files.length !== 2) {
    console.error("用法：node scripts/netlist-parity.mjs <a.net> <b.net> [--json] [--allow-mismatch]");
    return 2;
  }

  let left;
  let right;
  try {
    left = readKicadNetlist(files[0]);
    right = readKicadNetlist(files[1]);
  } catch (error) {
    console.error("解析网表失败：" + (error instanceof Error ? error.message : String(error)));
    return 2;
  }

  const diff = partitionDiff(left, right);
  const pinsOf = (nets) => new Set(nets.flatMap((net) => net.pins));
  const leftPins = pinsOf(left);
  const rightPins = pinsOf(right);

  const result = {
    ok: diff.ok,
    files: files.map((file) => path.basename(file)),
    nets: [left.length, right.length],
    pins: [leftPins.size, rightPins.size],
    pinsOnlyInBefore: diff.pinsOnlyInBefore,
    pinsOnlyInAfter: diff.pinsOnlyInAfter,
    changes: diff.changes,
    summary: diff.summary,
  };

  if (flags.has("--json")) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    const lines = [];
    lines.push("网表分区比对（忽略网名与层次页前缀）");
    lines.push(`  改前：${files[0]}  网 ${String(left.length)} / 引脚 ${String(leftPins.size)}`);
    lines.push(`  改后：${files[1]}  网 ${String(right.length)} / 引脚 ${String(rightPins.size)}`);
    lines.push(`  结论：${diff.ok ? "等价" : "不等价"}（${diff.summary}）`);
    for (const change of diff.changes) {
      const before = change.before.map((group) => `[${group.join(", ")}]`).join(" + ");
      const after = change.after.map((group) => `[${group.join(", ")}]`).join(" + ");
      const label = { merged: "并网", split: "拆网", mixed: "又并又拆", moved: "脚位变动" }[change.kind] ?? change.kind;
      lines.push(`  - ${label}：改前 ${before} → 改后 ${after}`);
    }
    if (diff.pinsOnlyInBefore.length > 0) lines.push(`  - 只在改前出现的引脚：${diff.pinsOnlyInBefore.join(", ")}`);
    if (diff.pinsOnlyInAfter.length > 0) lines.push(`  - 只在改后出现的引脚：${diff.pinsOnlyInAfter.join(", ")}`);
    if (diff.ok) lines.push("  （分区相同即电等价：网名、层次页名字、电源符号编号不同都不影响）");
    console.log(lines.join("\n"));
  }

  if (diff.ok || flags.has("--allow-mismatch")) return 0;
  return 1;
}

// 被 import 时（emit-d-nfc 复用 readKicadNetlist）不要执行 CLI 逻辑。
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exit(main(process.argv.slice(2)));
}
