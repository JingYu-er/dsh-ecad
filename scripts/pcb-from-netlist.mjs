#!/usr/bin/env node
// 从 kicad-cli 网表生成一块「能打开、网络已赋、板框已有」的 .kicad_pcb（不布线）。
//
// 为什么拆两段：解析与布局是纯函数（可单测、不碰文件），落板必须走 pcbnew；Node 里
// spawn 子进程在沙箱下可能 EPERM，这时如实报「沙箱限制」并给出可手工执行的命令，
// 而不是把环境限制伪装成建板失败。
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseKicadNetlist, planBoard } from "../lib/engine/ecad/pcb/board-plan.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const PY_SCRIPT = join(HERE, "pcbnew-build.py");

function usage(code) {
  const text = [
    "用法: node scripts/pcb-from-netlist.mjs --net <file> --out <dir> [选项]",
    "",
    "  --net <file>         kicad-cli 导出的网表（.net）",
    "  --out <dir>          输出目录（写 plan.json 与 <网表名>.kicad_pcb）",
    "  --python <path>      KiCad 自带 python（缺省 DSH_KICAD_PYTHON 或 python）",
    "  --embedded <board>   旧板文件，库缺封装时按位号克隆（可多次）",
    "  --keep-plan          保留中间产物 plan.json",
  ].join("\n");
  (code === 0 ? console.log(text) : console.error(text));
  process.exit(code);
}

function parseArgs(argv) {
  const args = { net: "", out: "", python: process.env.DSH_KICAD_PYTHON || "python", embedded: [], keepPlan: false };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = () => {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw new Error("参数 " + flag + " 缺少取值");
      i += 1;
      return value;
    };
    if (flag === "--net") args.net = next();
    else if (flag === "--out") args.out = next();
    else if (flag === "--python") args.python = next();
    else if (flag === "--embedded") args.embedded.push(next());
    else if (flag === "--keep-plan") args.keepPlan = true;
    else if (flag === "-h" || flag === "--help") usage(0);
    else throw new Error("未知参数：" + flag);
  }
  return args;
}

function fail(message, code = 1) {
  console.error("[pcb-from-netlist] " + message);
  process.exit(code);
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
  if (!args.net || !args.out) usage(1);
  if (!existsSync(args.net)) fail("网表不存在：" + args.net);
  if (!existsSync(PY_SCRIPT)) fail("缺少 pcbnew-build.py：" + PY_SCRIPT);

  // 网表 -> 纯函数 plan
  const text = readFileSync(args.net, "utf8");
  const netlist = parseKicadNetlist(text);
  const plan = planBoard(netlist, { project: basename(args.net).replace(/\.net$/i, "") });

  const outDir = resolve(args.out);
  mkdirSync(outDir, { recursive: true });
  const planPath = join(outDir, "plan.json");
  const boardPath = join(outDir, path_stem(args.net) + ".kicad_pcb");
  writeFileSync(planPath, JSON.stringify(plan, null, 2) + "\n", "utf8");

  const spawnArgs = [PY_SCRIPT, planPath, boardPath];
  for (const board of args.embedded) spawnArgs.push("--embedded", board);

  const result = spawnSync(args.python, spawnArgs, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

  if (result.error) {
    const code = result.error.code;
    if (code === "EPERM" || code === "EACCES") {
      // 沙箱不让 Node 起子进程：把可手工执行的命令原样交出去，退出码 3 与建板失败区分开。
      const manual = [quote(args.python), quote(PY_SCRIPT), quote(planPath), quote(boardPath)];
      for (const board of args.embedded) manual.push("--embedded", quote(board));
      console.error("沙箱限制：当前环境禁止 Node 直接 spawn 子进程（" + code + "），这不代表建板失败。");
      console.error("请在 bash 里手工执行：");
      console.error("  " + manual.join(" "));
      console.error("plan.json 已写出：" + planPath);
      process.exit(3);
    }
    fail("无法启动 python（" + args.python + "）：" + result.error.message);
  }

  if (result.status !== 0) {
    const stderr = (result.stderr || "").trim();
    const stdout = (result.stdout || "").trim();
    fail(
      "pcbnew-build.py 退出码 " + result.status + (stderr ? "\n" + stderr : "") + (stdout ? "\n" + stdout : ""),
    );
  }

  // python 把结构化结果打成单行 PCB_REPORT {json}，其余是人读日志（stderr）。
  const line = (result.stdout || "")
    .split(/\r?\n/)
    .find((row) => row.startsWith("PCB_REPORT "));
  if (!line) fail("pcbnew-build.py 没有输出 PCB_REPORT，无法确认结果");
  let report;
  try {
    report = JSON.parse(line.slice("PCB_REPORT ".length));
  } catch (error) {
    fail("PCB_REPORT 不是合法 JSON：" + (error instanceof Error ? error.message : String(error)));
  }

  if (!args.keepPlan) {
    try {
      unlinkSync(planPath);
    } catch {
      // 删不掉不影响结果，plan 留在输出目录里也无害
    }
  }

  console.log("板文件：" + report.out);
  console.log(
    "器件：" +
      report.placed +
      "（库 " +
      report.placedFromLibrary +
      " / embedded " +
      report.placedFromEmbedded +
      "），网络 " +
      report.nets +
      "，赋网焊盘 " +
      report.padsAssigned,
  );
  if (report.skipped.length) {
    console.log("跳过 " + report.skipped.length + " 件：");
    for (const item of report.skipped) console.log("  - " + item.ref + "：" + item.reason);
  }
  if (report.padsWithoutNet.length) {
    console.log("无网络焊盘（封装有、网表没有）：" + report.padsWithoutNet.join(", "));
  }
  return report;
}

function path_stem(file) {
  return basename(file).replace(/\.[^.]+$/, "");
}

function quote(value) {
  return /[\s"]/.test(value) ? '"' + value.replace(/"/g, '\\"') + '"' : value;
}

main();
