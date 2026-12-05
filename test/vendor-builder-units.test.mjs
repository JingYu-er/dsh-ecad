import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, test } from "node:test";
import { hostKicadSkip } from "./fixtures/kicad-host.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const VENDOR = join(HERE, "..", "vendor", "huaqiu-schematic-builder");
const ENTRY = pathToFileURL(join(VENDOR, "builder.js")).href;
const TEMPLATES = "C:/Users/Admin/.dsh/hq/builtin-plugins/0.3.21_2ade96db37318a70/dsh-tool-kicad-schematic-gen/skills/kicad-schematic-design/templates";
const DEVICE_LIB = "D:/app/KiCad/10.0/share/kicad/symbols/Device.kicad_sym";

const PLAN_TEXT = `# 分压取样模块设计说明

## 需求

把 5V 输入分压取样后送入 ADC，输入范围 4.5V 到 5.5V，取样点 0.45V 到 0.55V。

## 器件

R1 10k 作上臂，R2 1k 作下臂，取样网络命名 VIN_SENSE，只在模块内部使用。

## 电路

R1 上端接 VIN、下端接 VIN_SENSE；R2 上端接 VIN_SENSE、下端接 GND。

## 校核

分压电流约 0.45mA 到 0.55mA，取样点阻抗 909 欧，满足 ADC 输入阻抗要求。
`;

describe("vendor：华秋 builder 锁定副本", () => {
  test("文件指纹与 PROVENANCE 一致", () => {
    const expected = {
      "builder.js": "f6974f1d8e65d27dbf7c4e8024cc554ed9a071b556703f88137879579ed93fc8",
      "grid-check-BgWU7a8j.js": "01b733f37f936b58fce285d508ecfaad80977c522209b2c2323672e12ca6f108",
    };
    for (const [name, sha] of Object.entries(expected)) {
      const actual = createHash("sha256").update(readFileSync(join(VENDOR, name))).digest("hex");
      assert.equal(actual, sha, `${name} 被改过：指纹不等于 PROVENANCE 记录`);
    }
    const provenance = readFileSync(join(VENDOR, "PROVENANCE.md"), "utf8");
    for (const sha of Object.values(expected)) assert.ok(provenance.includes(sha), "PROVENANCE 缺指纹");
    assert.ok(readFileSync(join(VENDOR, "LICENSE"), "utf8").startsWith("MIT License"), "LICENSE 必须是 MIT 全文");
  });

  test("导出面覆盖 dsh-ecad 依赖的成员", async () => {
    const builder = await import(ENTRY);
    for (const name of ["Schematic", "snapGrid", "gridPoint", "SCHEMATIC_GRID_MM", "resolveKiCadPaths"]) {
      assert.ok(name in builder, `缺少导出 ${name}`);
    }
    assert.equal(typeof builder.Schematic, "function");
    assert.equal(builder.SCHEMATIC_GRID_MM, 1.27);
    assert.equal(builder.snapGrid(10), 10.16);
    assert.deepEqual(builder.gridPoint([1, 2]), [1.27, 2.54]);
  });

  test("没有设计说明文档就拒绝生成", hostKicadSkip("本机没有 KiCad 符号库（CI 跳过）", [TEMPLATES, DEVICE_LIB]), async () => {
    const { Schematic } = await import(ENTRY);
    assert.throws(
      () => new Schematic({ projectName: "vendor-smoke", templateDir: TEMPLATES, paper: "A4", title: "无计划" }),
      /DESIGN_PLAN_REQUIRED/u,
      "未给 designPlan 时必须报 DESIGN_PLAN_REQUIRED",
    );
  });

  test("给了设计说明文档能生成合法的 kicad_sch", hostKicadSkip("本机没有 KiCad 符号库（CI 跳过）", [TEMPLATES, DEVICE_LIB]), async () => {
    const { Schematic, snapGrid } = await import(ENTRY);
    const work = mkdtempSync(join(tmpdir(), "dsh-ecad-vendor-"));
    try {
      const planPath = join(work, "plan.md");
      writeFileSync(planPath, PLAN_TEXT);
      const sha256 = createHash("sha256").update(readFileSync(planPath)).digest("hex");
      const schematic = new Schematic({ projectName: "vendor-smoke", templateDir: TEMPLATES, paper: "A4", title: "分压取样", designPlan: { path: planPath, sha256 } });
      const region = schematic.region({ name: "POWER", description: "5V 输入与分压取样", origin: [30, 30], size: [70, 40] });
      const grid = snapGrid(10);
      const r1 = region.addSymbol({ libraryPath: DEVICE_LIB, libId: "Device:R", reference: "R1", at: [grid, grid], value: "10k" });
      const r2 = region.addSymbol({ libraryPath: DEVICE_LIB, libId: "Device:R", reference: "R2", at: [grid + 25.4, grid], value: "1k" });
      region.label("VIN", region.pin("R1", "1"));
      schematic.frame({ name: "POWER", description: "5V 输入与分压取样", autoBounds: true, objectUuids: [r1, r2] });
      const out = schematic.render();
      assert.ok(out.schematic.startsWith("(kicad_sch "), "输出必须是 kicad_sch");
      assert.ok(out.schematic.includes('"Device:R"'), "符号定义必须内嵌");
      assert.ok(out.schematic.includes('"R1"') && out.schematic.includes('"R2"'), "位号必须写出");
      assert.ok(out.resolvedFrames.length >= 1, "至少一块功能框");
      assert.ok(out.project.includes('"meta"'), "配套 project 文本必须带 meta");
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
