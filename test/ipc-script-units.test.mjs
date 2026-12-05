import assert from "node:assert/strict";
import test from "node:test";

import { PCB_IPC_SCRIPT } from "../lib/engine/ecad/pcb/ipc-script.js";

test("IPC 脚本先取版本，再取文档", () => {
  const versionAt = PCB_IPC_SCRIPT.indexOf("def kicad_version");
  const boardAt = PCB_IPC_SCRIPT.indexOf("board = kicad.get_board()");
  assert.ok(versionAt > 0, "应定义 kicad_version");
  assert.ok(boardAt > versionAt, "取版本必须排在取板之前，否则失败时说不出连上的是哪一版");
});

test("no handler 要归类成「服务在、文档接口不可用」，不能只回一句 INTERNAL", () => {
  assert.ok(PCB_IPC_SCRIPT.includes("def no_board"), "应有 no_board 分类函数");
  assert.ok(PCB_IPC_SCRIPT.includes('if "no handler" in lowered'), "应单独识别 no handler");
  assert.ok(PCB_IPC_SCRIPT.includes("kind=\"FAILED_PRECONDITION\""), "应报 FAILED_PRECONDITION 而不是 INTERNAL");
  assert.ok(PCB_IPC_SCRIPT.includes("KiCad IPC 可达（版本 "), "错误文案要带上版本");
  assert.ok(PCB_IPC_SCRIPT.includes("改用文件级工具"), "要给出可用的替代路径");
  assert.ok(PCB_IPC_SCRIPT.includes("实际不提供该命令"), "要写清实测：板子开着也报，不是「板子没开」");
});

test("get_board 失败不会让整支脚本 traceback 退出", () => {
  const mainAt = PCB_IPC_SCRIPT.indexOf("def main():");
  const tail = PCB_IPC_SCRIPT.slice(mainAt);
  assert.ok(tail.includes("return no_board(kicad, version, exc)"), "main 里应把取板失败交给 no_board");
  assert.ok(tail.includes("raise SystemExit") === false, "不应直接退出");
});
