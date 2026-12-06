/**
 * S290 P0 的两道闸：成品板挑选（排除中间板）与检查报告保鲜（超时不复用旧报告）。
 *
 * 为什么专门测：这两处出错都不会抛异常——只会安静地检查错板子、或把上一轮的
 * ERC/DRC 当成这一轮的结果，恰恰最容易被当成「通过」。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { clearStaleReport, freshReportText } from "../lib/engine/ecad/checks.js";
import { isWorkingArtifact, pickBoardFile, pickProjectFile } from "../lib/engine/ecad/pcb-file.js";

const dirs = [];
function tempDir() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "dsh-ecad-guard-"));
  dirs.push(dir);
  return dir;
}
function touch(dir, name, text = "x") {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, name), text, "utf8");
}

test("isWorkingArtifact 认得出中间板与备份", () => {
  for (const name of [
    "PCB.norm.kicad_pcb",
    "PCB.auto.kicad_pcb",
    "PCB.own.kicad_pcb",
    "PCB-backup.kicad_pcb",
    "PCB_backup.kicad_pcb",
    ".PCB.kicad_pcb",
    "PCB.kicad_pcb.bak",
  ]) {
    assert.equal(isWorkingArtifact(name), true, name + " 应当被排除");
  }
  assert.equal(isWorkingArtifact("PCB.kicad_pcb"), false);
});

test("pickBoardFile 跳过中间板与备份，优先同名的 .kicad_pro", () => {
  const dir = tempDir();
  touch(dir, "aaa.kicad_pcb"); // 名字排序第一，但不是这个工程的板
  touch(dir, "board.norm.kicad_pcb");
  touch(dir, "board.auto.kicad_pcb");
  touch(dir, "board.own.kicad_pcb");
  touch(dir, "board-backup.kicad_pcb");
  touch(dir, "board.kicad_pcb");
  touch(dir, "board.kicad_pro", "{}");
  assert.equal(pickBoardFile(dir), path.join(dir, "board.kicad_pcb"));
  assert.equal(pickProjectFile(dir), path.join(dir, "board.kicad_pro"));
});

test("pickBoardFile 无同名工程时按名字排序取第一；只剩中间板时返回空串", () => {
  const dir = tempDir();
  touch(dir, "zzz.kicad_pcb");
  touch(dir, "mmm.kicad_pcb");
  assert.equal(pickBoardFile(dir), path.join(dir, "mmm.kicad_pcb"));

  const onlyWorking = tempDir();
  touch(onlyWorking, "board.norm.kicad_pcb");
  touch(onlyWorking, "board.kicad_pcb.bak");
  assert.equal(pickBoardFile(onlyWorking), "");
  assert.equal(pickBoardFile(path.join(onlyWorking, "missing")), "");
});

test("checks：删旧报告 + 超时/缺失都不返回上一轮内容", () => {
  const dir = tempDir();
  const reportPath = path.join(dir, "erc.json");
  const old = JSON.stringify({ sheets: [{ violations: [{ type: "stale", severity: "error" }] }] });
  touch(dir, "erc.json", old);

  // 超时：旧报告还在文件系统里，也必须当作「没有报告」。
  assert.equal(freshReportText(reportPath, true), "");
  // 未超时时旧报告可读；runReport 会在跑 kicad-cli 之前调 clearStaleReport 把它删掉。
  assert.equal(freshReportText(reportPath, false), old);
  clearStaleReport(reportPath);
  assert.equal(freshReportText(reportPath, false), "");
  assert.equal(freshReportText(reportPath, true), "");

  // 空白报告（写出了文件但没内容）同样不算结果。
  touch(dir, "drc.json", "  \n");
  assert.equal(freshReportText(path.join(dir, "drc.json"), false), "");
});

test.after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
