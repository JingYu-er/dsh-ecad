/**
 * 分页原理图「说明文字摆位」的单测（S286 之后的调整）。
 *
 * 判据落在写出的 .kicad_sch 文本上：块框里的中文说明必须贴在**框内左上角、标题下方**逐行向下，
 * 而不是像改动前那样从框底向上堆。所有 y 坐标仍是 1.27 栅格、行距沿用 vendor 的 lineHeight（2.54）。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { emitSchematic } from "../lib/engine/schematic/emit.js";
import { NOTE_FRAME_ROOM, NOTE_LINE_HEIGHT, NOTE_TITLE_OFFSET } from "../lib/engine/schematic/frame-metrics.js";
import { readSourceProject, sourceToEmitModel } from "../lib/engine/schematic/source.js";

/** vendor 的排版尺度是唯一出处：下面的期望值从它读，不在测试里再抄一份数字。 */
const FRAME_STYLE = JSON.parse(
  readFileSync(new URL("../vendor/huaqiu-schematic-builder/frame-style.json", import.meta.url), "utf8"),
);

const SYMBOL_DIR = fileURLToPath(new URL("./fixtures/symbols", import.meta.url));
process.env.KICAD_SYMBOL_DIR = SYMBOL_DIR;
process.env.ECAD_SYMBOL_SUBSET = join(SYMBOL_DIR, "no-such-subset.kicad_sym");

const BLOCK = "主控与外设";
const LINE_HEIGHT = 2.54;
const GRID = 1.27;
const TITLE_OFFSET = 3.81;
/** 三行、每行都不超过「两列宽框（86.36mm）能放下的字数」，避免 vendor 侧再折行。 */
const NOTE_LINES = ["LDO 把 5V 稳到 3.3V", "每对电源脚旁一颗 100nF 去耦电容", "晶振与负载电容紧贴时钟脚"];
const NOTE = NOTE_LINES.join("\n");

function project() {
  return {
    schema: 1,
    projectName: "notes-layout",
    title: "说明文字摆位样张",
    parts: [
      { ref: "U1", libId: "power:LDO", value: "LDO", block: BLOCK },
      { ref: "C1", libId: "Device:C", value: "1uF", block: BLOCK },
      { ref: "C2", libId: "Device:C", value: "100nF", block: BLOCK },
      { ref: "R1", libId: "Device:R", value: "10k", block: BLOCK },
    ],
    nets: [
      { name: "VCC", pins: ["U1.1", "C1.1"] },
      { name: "+3V3", pins: ["U1.2", "C2.1", "R1.1"] },
      { name: "GND", pins: ["U1.3", "C1.2", "C2.2", "R1.2"] },
    ],
    blocks: [{ name: BLOCK, description: NOTE }],
  };
}

function makeProject() {
  const root = mkdtempSync(join(tmpdir(), "ecad-notes-layout-"));
  const projectDir = join(root, "proj");
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(join(projectDir, "source.project.json"), JSON.stringify(project(), null, 2), "utf8");
  return { root, projectDir, outDir: join(root, "out") };
}

const TEXT_RE = /\(text ("(?:[^"\\]|\\.)*") \(exclude_from_sim no\) \(at (-?[\d.]+) (-?[\d.]+) 0\)/gu;
const RECT_RE = /\(rectangle \(start (-?[\d.]+) (-?[\d.]+)\) \(end (-?[\d.]+) (-?[\d.]+)\)/gu;

/** 从一页 .kicad_sch 文本里取出「标题文字」「说明文字」以及它们所在的功能框。 */
function readFrame(text) {
  const texts = [...text.matchAll(TEXT_RE)].map((match) => {
    const tail = text.slice(match.index, match.index + 260);
    return {
      value: JSON.parse(match[1]),
      x: Number(match[2]),
      y: Number(match[3]),
      size: /size ([\d.]+) [\d.]+/u.exec(tail)?.[1] ?? "",
      at: match.index,
    };
  });
  // 块标题 2.5mm（与华秋的模块名同量级），说明 1.27mm。
  const title = texts.find((item) => item.size === "2.5");
  const note = texts.find((item) => item.size === "1.27");
  assert.ok(title, "这页没有标题文字");
  assert.ok(note, "这页没有说明文字");
  assert.ok(title.at < note.at, "说明应排在标题之后");
  const rects = [...text.slice(0, title.at).matchAll(RECT_RE)];
  assert.ok(rects.length > 0, "标题前没有功能框矩形");
  const last = rects[rects.length - 1];
  return {
    title,
    note,
    frame: { x1: Number(last[1]), y1: Number(last[2]), x2: Number(last[3]), y2: Number(last[4]) },
  };
}

async function emitOnce() {
  const fixture = makeProject();
  try {
    const read = readSourceProject(fixture.projectDir);
    assert.equal(read.diagnostics.length, 0, JSON.stringify(read.diagnostics));
    const model = sourceToEmitModel(read.project);
    const emitted = await emitSchematic(model, {
      outDir: fixture.outDir,
      symbolCacheDir: join(fixture.outDir, "symbols"),
    });
    const text = readFileSync(join(fixture.outDir, model.projectName + ".kicad_sch"), "utf8");
    return { frame: readFrame(text), warnings: emitted.warnings };
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
}

const near = (left, right) => Math.abs(left - right) < 1e-6;
const onGrid = (value) => near(value / GRID, Math.round(value / GRID));

test("说明首行落在框顶 + 3.81 + 行高处，不再从框底起排", async () => {
  const { frame } = await emitOnce();
  assert.ok(near(frame.title.y, frame.frame.y1 + TITLE_OFFSET), "标题仍在框顶 + 3.81");
  assert.ok(near(frame.note.x, frame.frame.x1 + 2.54), "说明与标题左对齐（框顶 + inset）");
  assert.ok(near(frame.note.x, frame.title.x), "说明与标题同一个 x");
  assert.ok(near(frame.note.y, frame.title.y + LINE_HEIGHT), "说明首行应在标题下面一行");
  assert.ok(frame.note.y > frame.title.y, "说明必须低于标题");
  assert.ok(near(frame.note.y, frame.frame.y1 + 3.81 + LINE_HEIGHT), "首行 = 框顶 + 3.81 + 2.54");
});

test("多行说明逐行向下、行距 2.54、全部落在 1.27 栅格上", async () => {
  const { frame } = await emitOnce();
  const lines = frame.note.value.split("\n");
  assert.ok(lines.length >= 2, "这条说明应折成多行：" + frame.note.value);
  let previous = null;
  for (let index = 0; index < lines.length; index += 1) {
    const y = frame.note.y + index * LINE_HEIGHT;
    assert.ok(onGrid(y), "第 " + String(index + 1) + " 行不在 1.27 栅格上：" + String(y));
    if (previous !== null) assert.ok(near(y - previous, LINE_HEIGHT), "行距应为 2.54：" + String(y - previous));
    previous = y;
  }
  assert.ok(near(frame.note.y, Math.round(frame.note.y / GRID) * GRID));
});

test("说明末行不越出框底，且不再出现旧框底公式的坐标", async () => {
  const { frame } = await emitOnce();
  const lines = frame.note.value.split("\n");
  const lastY = frame.note.y + (lines.length - 1) * LINE_HEIGHT;
  assert.ok(lastY < frame.frame.y2, "说明末行压出框底：" + String(lastY) + " >= " + String(frame.frame.y2));
  // 旧公式：首行 = y2 - descriptionBottom(3.81) - (lines-1)*lineHeight（末行落在 y2 - 3.81）
  const oldFirstY = frame.frame.y2 - 3.81 - (lines.length - 1) * LINE_HEIGHT;
  assert.ok(Math.abs(frame.note.y - oldFirstY) > 0.01, "说明仍在用旧框底公式：" + String(frame.note.y));
  assert.ok(Math.abs(lastY - (frame.frame.y2 - 3.81)) > 0.01, "说明末行仍贴框底 3.81");
});

test("排版常量取自 vendor frame-style.json，而不是代码里另写一份", () => {
  assert.equal(NOTE_TITLE_OFFSET, FRAME_STYLE.titleOffset, "标题偏移应等于 vendor 的 titleOffset");
  assert.equal(NOTE_LINE_HEIGHT, FRAME_STYLE.lineHeight, "行高应等于 vendor 的 lineHeight");
  assert.equal(NOTE_FRAME_ROOM, FRAME_STYLE.titleOffset * 2, "说明区留白应等于两倍标题偏移（7.62）");
});
