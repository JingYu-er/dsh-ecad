/**
 * 一次性探针：确认 vendored builder 的坐标语义（region 内 at 是局部还是绝对）、
 * attachPinLabels 的落点，以及产出的 .kicad_sch 能否被 kicad-cli 接受。
 *
 * 不进测试，只回答三个问题；结论写进 docs/emit-spike.md（或开发笔记）。
 */

import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

import { Schematic, attachPinLabels, snapGrid } from "../vendor/huaqiu-schematic-builder/builder.js";

const TEMPLATES = "C:/Users/Admin/.dsh/hq/builtin-plugins/0.3.21_2ade96db37318a70/dsh-tool-kicad-schematic-gen/skills/kicad-schematic-design/templates";
const DEVICE_LIB = "D:/app/KiCad/10.0/share/kicad/symbols/Device.kicad_sym";
const OUT = "tmp/emit-spike";

const PLAN = `# 坐标语义探针图纸

## 需求

只回答一个工程问题：region 的 origin 是 (100,100)，器件 at 给 (10.16,10.16)，
若产物里符号落在 (110.16,110.16) 说明 at 是局部坐标；落在 (10.16,10.16) 说明是绝对坐标。
这个结论决定后续整页排版怎么算坐标，不能靠猜。

## 器件

R1 与 R2 为 10k 与 1k 的分压电阻，C1 为 100nF 的去耦电容，全部取自 KiCad 官方 Device 库。
三只器件都放在同一块功能框内，用途是量出符号原点与框原点之间的换算关系。

## 电路

R1 上端接输入 VIN，中点接取样网络 VIN_SENSE，R2 下端接地；C1 并在 VIN 与地之间做去耦。
本探针不追求电气完整，只看坐标与文字落点。

## 预算

分压电流约 0.45mA 到 0.55mA，取样点阻抗约 909 欧，满足 ADC 输入阻抗要求；
去耦电容 100nF 覆盖 1MHz 以上的电源噪声，不影响直流工作点。
`;
mkdirSync(OUT, { recursive: true });
const planPath = join(OUT, "plan.md");
writeFileSync(planPath, PLAN);
const sha256 = createHash("sha256").update(PLAN).digest("hex");

const schematic = new Schematic({ projectName: "emit-spike", templateDir: TEMPLATES, paper: "A4", title: "坐标语义探针", designPlan: { path: planPath, sha256 } });
const region = schematic.region({ name: "PROBE", description: "坐标语义", origin: [100, 100], size: [80, 50] });
const at = snapGrid(10); // 10.16
const r1 = region.addSymbol({ libraryPath: DEVICE_LIB, libId: "Device:R", reference: "R1", at: [at, at], value: "10k" });
const r2 = region.addSymbol({ libraryPath: DEVICE_LIB, libId: "Device:R", reference: "R2", at: [at + 25.4, at], value: "1k" });
const c1 = region.addSymbol({ libraryPath: DEVICE_LIB, libId: "Device:C", reference: "C1", at: [at, at + 25.4], value: "100nF" });

const fan = attachPinLabels(region, {
  reference: "R1",
  pins: [{ pin: "1", net: "VIN" }, { pin: "2", net: "VIN_SENSE" }],
  direction: "right",
  length: 7.62,
  minPitch: 2.54,
});

schematic.frame({ name: "PROBE", description: "坐标语义", autoBounds: true, objectUuids: [r1, r2, c1] });
const out = schematic.render();
writeFileSync(join(OUT, "probe.kicad_sch"), out.schematic);

const ats = [...out.schematic.matchAll(/\(symbol[\s\S]{0,400}?\(at ([0-9.]+) ([0-9.]+)/gu)].map((m) => `${m[1]},${m[2]}`);
const labelLines = out.schematic.split("\n").filter((line) => line.includes("(label ") || line.trim().startsWith("(at "));
const report = {
  bytes: out.schematic.length,
  symbolAts: ats.slice(0, 6),
  fanItems: fan.items.map((item) => ({ pin: item.pin, at: item.at, end: item.end })),
  fanWarnings: fan.warnings,
  frames: out.resolvedFrames.length,
  labelSamples: labelLines.slice(0, 12),
};
console.log(JSON.stringify(report, null, 2));

// 让 kicad-cli 真读一遍：能导出 SVG 就说明文件结构合法。
try {
  execFileSync("D:/app/KiCad/10.0/bin/kicad-cli.exe", ["sch", "export", "svg", "--output", OUT, join(OUT, "probe.kicad_sch")], { stdio: "pipe" });
  console.log("KICAD_CLI_OK");
} catch (error) {
  console.log("KICAD_CLI_FAIL " + String(error.stderr ?? error).slice(0, 800));
}
