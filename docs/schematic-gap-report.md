# 原理图能力差距报告：参考图纸 / 规格 / dsh-ecad 现状

> 口径：本报告只做取证，不改 `src/`。行号取自 2026-12-06 最后一次阅读；阅读期间 `src/engine/schematic/emit.ts` 的行号发生过漂移（同一函数从 774 移到 844），说明工作区正被并发编辑，因此每条证据同时给**函数名**，行号仅作定位参考。

## 0. 结论摘要

1. **规格里"现在的问题"列（134/754 坐标不在格、26 个 global_label、68 器件挤一页、text=0、无框、Value 全隐藏）已经全部过时。** 今天的 dsh-ecad 已有：多页 + 根图纸 sheet 符号（`pages.ts:131` `buildRootSheet`）、子页 `hierarchical_label` + 根页 `global_label`（`pages.ts:282-294`）、块框（vendor `module-frame` 片段，框线 0.254 / 标题 1.8 / 说明 1.27）、1.27 栅格硬约束（`vendor/huaqiu-schematic-builder/frame-style.json:8`）、把 `03-验收检查.ps1` 八项代码化的闸门（`gate.ts:239-299`），以及比 ps1 更强的端点对账（`source-pipeline.ts:172-182`）。
2. **真正缺的是"说明文字的载体与粒度"，不是"有没有文字"。** 参考图纸每页 2 条 text（英文模块名 + 4–8 行中文功能/供电/应用场景）；我们每块只有**一句固定词典**（`emit.ts:226-235` 八条），且分页时 `description` 被强制置空（`emit.ts:933`、`emit.ts:966`），于是子页说明永远来自硬编码词表，不是设计意图。
3. **`blocks[].origin/size` 是"文档承诺、代码丢弃"的最明显一处。** `source.ts:236-237` 解析、`source.ts:354` 校验，但 `sourceToEmitModel`（`source.ts:423-427`）不往 `EmitBlock` 传，而 `EmitBlock`（`emit.ts:78-83`）根本没有这两个字段；布局一律由货架装箱重算（`emit.ts:314-336`）。规格要求"先规划、程序只事后校正"，此处正好相反。
4. **一处随包级隐患**：参考符号子集路径写死在作者机器上（`symbol-map.ts:32` → `D:/Admin/Desktop/ecad改进/参考/kicad-schematic-design/assets/drawing-patterns/reference-symbols.kicad_sym`），`assets/` 下没有符号文件。换机后静默退化为官方库/源图缓存，符号解析结果不再可复现。
5. 器件身份三档（catalog 用华秋料号 + `aliases[]` / generic 用 `libId+value`）**完全没有实现**：`SourcePart` 只有 `ref/libId/value/mpn/footprint/block/angle`（`source.ts:24-43`）。

---

## 1. 参考图纸拆解（A）

目录：`C:/Users/Admin/huaqiu/gen/基于STM32的便携式俄罗斯方块游戏掌机/export/`，共 10 个 `.kicad_sch`。

### 1.1 页清单

| # | 文件 | 大小 | 角色 | paper |
|---|---|---|---|---|
| 1 | `基于STM32的便携式俄罗斯方块游戏掌机.kicad_sch` | 50521 B | 根图纸，只有 9 个 `(sheet ...)` | A4（第 6 行） |
| 2 | `HT7533-3_LDO_Module.kicad_sch` | — | 模块页 | A4 |
| 3 | `STM32F411CEU6_MCU_Core_Board.kicad_sch` | — | 模块页 | A4 |
| 4 | `TP4056X-42-ESOP8_….kicad_sch` | — | 模块页 | A4 |
| 5 | `TPA2018D1_….kicad_sch` | — | 模块页 | A4 |
| 6–10 | `placeholder_…`（3.7V 锂电池 / SPI TFT LCD 显示屏模块 / SWD 调试下载接口 / 游戏按键输入模块 / 硬件电源开关） | 各 217 B | 占位空页 | A4 |

文件头：`(version 20241209)`、`(generator "eeschema")` 9.0；根页 `(lib_symbols)` 为空。

### 1.2 根页如何实例化模块

9 个 `(sheet ...)`，行号分别为 1035 / 1459 / 1586 / 1704 / 1822 / 1904 / 1977 / 2041 / 2105，结构一致：

```lisp
(sheet (at 30.48 26.67) (size 25.4 111.76)
  (stroke (width 0.1524) (type solid)) (fill (color 0 0 0 0)) (uuid …)
  (property "Sheetname" "STM32F411CEU6 MCU核心板模块" (at 30.48 26.67 0) (show_name no)
            (effects (font (size 2.032 2.032))))
  (property "Sheetfile" "STM32F411CEU6_MCU_Core_Board.kicad_sch" (at 30.48 139.192 0)
            (effects (font (size 1.778 1.778))))
  (pin "VCC" input (at 30.48 29.21 180) (effects (font (size 1.27 1.27)))))
```

要点：**框在左上角起、竖向拉长**（`size 25.4 × 111.76`，高宽比 4.4:1），端口从框左边外引；Sheetname 在框顶，Sheetfile 在框底；端口方向带语义（`input`，非一律 `bidirectional`）。

### 1.3 跨页网络机制

| 页 | `hierarchical_label` | `label` | `global_label` | `(text …)` |
|---|---|---|---|---|
| 根图纸 | 0 | 57 | 0 | 0 |
| STM32F411CEU6 | 59 | 4 | 0 | 2 |
| TPA2018D1 | 11 | 3 | 0 | 2 |
| TP4056X | 7 | — | 0 | 2 |
| HT7533-3 | 5 | — | 0 | 2 |

**全目录 0 个 `global_label`**：跨页只走 `hierarchical_label`（子页）+ `(sheet (pin …))`（根页），根页那 57 条 `label` 是贴在 sheet pin 引出线端上的普通网络标签，用来让同名的两个 sheet pin 在根图纸上真正接到同一根线。

### 1.4 每页说明文字

每个模块页恰好 2 条 `(text …)`：一条英文技术标题（`"HT7533-3_LDO Module"` at 137.16 21.336），一条**多行中文功能说明**。原文（`HT7533-3_LDO_Module.kicad_sch:1047`）：

> 模块电路功能：
> 该电路是基于HT7533-3的低压差线性稳压电路，最大压差55mV，
> 可将宽范围直流输入稳定转换为3.3V直流输出；…供电电压：
> VIN：30V；
> +3V3：固定输出。
> 应用场景：…

STM32 页第 6966 行的说明含"引脚功能: 2 组 SPI…4 路 ADC 模拟输入引脚；8 路通用 GPIO 引脚；供电电压: VCC 1.7V-3.6V…"。TP4056X（4476 行）、TPA2018D1（1423 行）同构。**根页 0 条 text**——层次总览只靠 sheet 框本身。

### 1.5 图框 / 标题栏 / 常量

- `title_block`：全目录 **0 命中**。图框由 KiCad 按 `(paper …)` 自动画，但标题栏内容（company/rev/date/comment）全空。
- 线宽：`wire` 的 `(stroke (width 0))` 即 KiCad 默认；sheet 边框显式 `0.1524`。
- 字号三档：1.27（引脚/标签）、1.778（Sheetfile）、2.032（Sheetname）。
- 坐标全部是 1.27 的整数倍（30.48=24×1.27、26.67=21×1.27、29.21=23×1.27、111.76=88×1.27）。

### 1.6 "清楚"是怎么来的

一页一模块（页名=模块名，Sheetfile 文件名=模块名）；根页只有框与连线、不放器件；页内有一段可直接读的中文说明；栅格与字号统一；端口名 = 页内层次标签名 = 网络名。

---

## 2. 规格要求（B，只列可执行的）

来源：`D:/Admin/Desktop/ecad改进/` 下的 `README.md`、`01-升级路线图.md`、`02-规则与数值.md`、`03-验收检查.ps1`、`04-双引擎方案.md`、`05-实施任务清单.md`，以及原始技能 `参考/kicad-schematic-design/`（`SKILL.md` + `references/*.md` 17 篇 + `assets/drawing-patterns/` 16 个 `.mjs`）。

| 类 | 规则 | 出处 |
|---|---|---|
| 数值 | 栅格 1.27；框线宽 0.254；框内标题 1.8；说明 1.27；inset 2.54；titleOffset 3.81；descriptionBottom 3.81；lineHeight 2.54；contentPadding 2.54；导线 0.1524 | `02-规则与数值.md`；落盘常量见 `vendor/huaqiu-schematic-builder/frame-style.json:1-11` |
| 栅格 | 越格必须抛错，不许"事后挪一点" | `README.md:24`（`SCHEMATIC_OFF_GRID`）、`01` 阶段 2 |
| 电气 | 电源朝上/GND 朝下用 `power:` 符号；**电源网络不许用 global_label**；悬空脚打 NC；上板器件必须有可解析本地封装 | `02`；`power-symbols.md` |
| 层次 | 根页只放 sheet 符号与连线、不放器件；子页用 `hierarchical_label`；端口名 = sheet pin 名 = 网络名；写盘前先列出未匹配端口名 | `02`；`hierarchy.md`、`kicad10-hierarchy.md` |
| 布局 | **不做自动装箱**：先规划 `origin/size`，程序只按 `reservedBounds` 事后校正；块间通道 ≥5 mm；单根引线 ≤40 mm；单页 30–40 器件（A3，一页一功能） | `README.md:24`；`module-layout.md`；`02` |
| 文字 | 每块一个短标题 + 一行说明（**不复写大段**）；只给完整功能分区加框 | `02` |
| 属性 | Reference 可见（符号上方 2.54 居中）、Value 可见用短值、MPN 自定义字段隐藏但必须存在、Footprint/Datasheet 隐藏但非空 | `02` |
| 交付 | 错连/漏连/极性错、格点错误、器件或文字越框 → 必须继续修；轻微不对称、留白差异可停；同一缺陷改两次不解决就换通道 | `layout-delivery.md` |
| 验收 | `03-验收检查.ps1` 八项（退出码 0/1/2） | 见下表 |

`03-验收检查.ps1`（124 行，`$GRID=1.27`、`$TOL=0.001`）八项：

| # | 判据 | 级别 |
|---|---|---|
| 1 | `Device:U_chip` 占位符号 = 0 | FAIL |
| 2 | 空 Value 器件 = 0 | FAIL |
| 3 | 不在 1.27 栅格的 symbol 原点 / wire 端点 = 0 | FAIL |
| 4 | 被隐藏的 Reference = 0 | FAIL |
| 5 | 被隐藏的 Value = 0 | FAIL |
| 6 | 电源网用 `global_label` = 0 | FAIL |
| 7 | 无 sheet 时"端口或网络标签 ≥1"，有 sheet 时 sheet 数 ≥2（目标 ≥5） | WARN/PASS |
| 8 | `(text …)` ≥1，目标 ≥功能块数 | WARN |

器件身份三档（`05-实施任务清单.md` §1，28–34 行）：catalog（IC/连接器/晶振/MOS）用**华秋料号**作解析键、厂商+MPN 写进属性；generic（电阻电容）用 `libId + value`。前提：料号允许 `aliases[]`；料号匹配只负责找候选，**引脚数与焊盘号必须另外核**（实测 `AMS1117-3.3` 有三条记录，两条封装字段写 SOT4 而描述是 SOT223）。

---

## 3. 现状（C）

### 3.1 链路

`ecad_sch_emit`（`src/tools/sch-emit.ts:140-141`）→ `runSourcePipeline`（`src/engine/schematic/source-pipeline.ts:117`）→ `sourceToEmitModel`（`source.ts:403`）→ `emitSchematic`（`emit.ts:477`）→ `gate.checkSchematicFile`（`source-pipeline.ts:168`）→ 回读端点对账（`source-pipeline.ts:172-182`）。工具参数只有 `projectDir/outDir/preferSubset/writeProject`（`sch-emit.ts:145-150`），**没有 `paper`/`pagination`/`maxPartsPerPage` 开关**——这些只能写进 source 文件。

### 3.2 多页与 sheet 符号

- 分页开关：`source.ts:441-443`，`parts >= 12 && blocks >= 2` 时**自动** `pagination: {}`；也可在 source 里显式给 `pagination`。小例子（<12 件）仍出一页。
- 页规划：`planPages`（`pages.ts:361-404`）——一块一页；超 `maxPartsPerPage` 在块内切 `_1/_2`；端口 = 跨多页且非电源网的网络（`pages.ts:397-402`）。
- 根图纸生成：`buildRootSheet`（`pages.ts:131-308`）：`(paper)` 158、`(title_block (title …))` 159-161、每页 `(text …)` 174-186（字号 2）、`(sheet)` 188-260（`stroke 0.1524` 197、Sheetname 1.27 215、Sheetfile 1.27 229、`(pin …)` 233-251、`(instances)` 253-259）、端口引线 269-281、`(global_label …)` 282-294、`(sheet_instances)` 300-304。
- 每页写出：`planPagedSheets`（`emit.ts:844`）+ `emitPaged`（`emit.ts:891`），子页文件名 `<projectName>_p<N>.kicad_sch`（`emit.ts` 内 `plan.file`）。
- 已有测试：`test/pages-units.test.mjs`（8108 B）、`test/emit-pages-units.test.mjs`（4026 B）、`test/gate-units.test.mjs`（7141 B）。
- 实绩记录：`docs/development-notes.md:162-176`（S266）——"8 页 + 根图纸，8 页 gate 全过、43 器件"，并记下三个坑：悬空 hierarchical_label 不并网、根页同名 sheet pin 不自动互连、电源网不进端口就只剩本页连通。

### 3.3 标签体系

- 子页跨页网络用 `hierarchical_label`（`emit.ts:630/800` 注释区，`region.hierarchicalLabel` 经 `upstream.ts:52`）。
- 根页每个端口脚拉 `ROOT_STUB = 3.81` 的线再挂 `global_label`（`pages.ts:67-68,269-294`）。
- 端口名清洗：`portLabel`/`portLabels` 表（`emit.ts` ≈905-917），`/` 换成 `_`（`pages.ts` `slugify`/`portLabelText`）。
- 端口方向恒 `bidirectional`（`emit.ts:968`）。

### 3.4 每页文字说明

- 块框**有**：`region()`（`vendor/huaqiu-schematic-builder/builder.js:581-600`，重叠抛错 586-587）→ `module-frame.kicad_sch.fragment:1-6` 渲染为 `rectangle`（0.254）+ 标题 `text`（1.8）+ 说明 `text`（1.27）。
- 说明内容**来自硬编码词典**：`BLOCK_DESCRIPTION` 只有 8 条（`emit.ts:226-235`，如 `主控与外设: "主控及其就近去耦，电源与复位引脚按网络名集中标注"`），选不到就用空串（`emit.ts:525`）。
- 分页时把说明**清空**：`emit.ts:933` `blocks: [{ name: plan.name, description: "", … }]`；`emit.ts:966` `description: ""` 传给 `buildRootSheet`。于是 `pages.ts:170` 的 `title = name + "：" + description` 永远退化成裸页名，根页那条 text 只是页名。
- `source.ts:57-66` 里 `SourceBlock.description` 被注释为"一行说明"，没有多行/多段载体。

### 3.5 标题栏 / 图框 / 纸张

- 根页：`(paper …)` + `(title_block (title …))`（`pages.ts:158-161`），无 company/rev/date/comment。
- 子页：`builder.js:603` `(paper …) (title_block (title …))`，同样只有标题。
- 纸张：`emit.ts:484` `paper = model.paper ?? options.paper ?? (parts>40 ? "A3" : "A4")`；根页沿用同一值（`emit.ts:970`）。`pages.ts:151` 另有 `"A2"` 缺省，但被上层显式传值覆盖。

### 3.6 栅格与线宽

- 常量集中在 vendor 模板：`frame-style.json:1-11`（`grid 1.27 / inset 2.54 / titleOffset 3.81 / descriptionBottom 3.81 / lineHeight 2.54 / wireWidth 0.1524 / contentPadding 2.54`）。
- 坐标统一经 `builder.snapGrid`（`emit.ts:487`）与 `pages.ts:88-90` 的 `snap()`。
- 闸门复检离格（`gate.ts:253`），且比 ps1 多查 label/global_label/hierarchical_label/junction（`gate.ts:16-18`）。

### 3.7 验收

- `gate.ts:237-300` 八项，id 与 ps1 一一对应：`generic-chip` 239 / `empty-value` 246 / `off-grid` 253 / `hidden-reference` 260 / `hidden-value` 267 / `power-label` 274 / `hierarchy-sheets` 281 / `text-blocks` 294。
- 两处刻意的口径差异写在 `gate.ts:11-18`：sheet 阈值取 `>=2`（`gate.ts:60`，detail 里标"目标 >=5"）；text 判据升级为"≥ 功能块数"（`gate.ts:231-235`，无层次页时取 1）。
- 比 ps1 强的部分：写出后回读做**端点对账**（`source-pipeline.ts:172-182`，缺失/多余逐条列出），且 gate 不过就写 error 诊断（`source-pipeline.ts:204-210`）。

### 3.8 符号与身份

- 三层符号来源：参考子集 → 本机 KiCad 官方库 → 源图 `lib_symbols` 缓存（`symbol-library.ts:4-10`，`source: "subset" | "kicad" | "embedded"` 29-33）。
- 子集路径**写死绝对路径**：`symbol-map.ts:32` `DEFAULT_SUBSET = "D:/Admin/Desktop/ecad改进/参考/kicad-schematic-design/assets/drawing-patterns/reference-symbols.kica…"`，可用 `ECAD_SYMBOL_SUBSET` 覆盖（`symbol-map.ts:78-81`）。
- 器件模型字段：`ref / libId / value / footprint / block / angle / mpn`（`source.ts:24-43`），无供应商料号、无 `aliases[]`。

### 3.9 已存在的测试（可作回归基线）

`pages-units` / `emit-pages-units` / `gate-units` / `source-emit-units`（11805 B）/ `source-pipeline-units`（6101 B）/ `symbol-map-units`（7692 B）/ `symbol-library-units`（7218 B）/ `schematic-units`（15340 B）。测试入口 `npm test` → `node test/run-units.mjs`（`package.json:31`）。

---

## 4. 差距矩阵

| 能力 | 参考标准 | 现状 | 缺什么 | 改动落点 | 优先级 |
|---|---|---|---|---|---|
| 多页 / 模块化 + sheet 符号 | 根页 9 个 `(sheet)`，一页一模块，Sheetname 2.032 / Sheetfile 1.778，端口带 input/output | **已实现**：`pages.ts:131-308` 生成根图纸；`emit.ts:844/891` 逐页写出；`source.ts:442` ≥12 件自动分页 | 根页每 sheet 一条 text（与参考相反）；Sheetname/Sheetfile 字号偏小；端口方向恒 bidirectional | `pages.ts:174-186,215,229`；`emit.ts:968` | P1 |
| 层次标签 vs 全局标签 | 子页 59/11/7/5 个 hierarchical_label；全目录 0 个 global_label | **已实现**：子页 `hierarchical_label` + 根页 `global_label` 接回同网（`pages.ts:262-294`，S266 实测修掉"8 页 25 处拆网"） | 电源网在无电源符号库时**退化成端口 + global_label**（`emit.ts:871-874`），违背"电源网不许 global_label" | `emit.ts:871-874`；`power-symbols.md` 未搬 | P1 |
| 每页文字说明 | 每模块页 2 条 text：英文模块名 + 4–8 行中文功能说明；根页 0 条 | 部分：框内 title 1.8 + **一句固定词典**（`emit.ts:226-235`）；分页时 description 被清空（`emit.ts:933,966`） | 多行/分段说明的模型字段与渲染；说明不得来自硬编码词表；根页 text 应可关 | `emit.ts:78-83,226-235,525,933,966`；`pages.ts:174-186`；`source.ts:423-427` | **P0** |
| 标题栏 / 图框 / 纸张 | A4×10；图框由 paper 画；title_block 内容为空（作者也没填） | 部分：`(paper)` + `(title_block (title))`（`pages.ts:158-161`、`builder.js:603`） | company/rev/date/comment 四要素无写入点；根页与子页 paper 由两处代码分别决定 | `pages.ts:158-161`；`builder.js:603`（需扩展 builder options 或模板） | P1 |
| 栅格与线宽常量 | 全 1.27 整数倍；sheet 框 0.1524；wire 默认 0 | **已实现且有硬约束**：`frame-style.json:1-11` + `snapGrid`（`emit.ts:487`）+ 闸门离格复检（`gate.ts:253`） | 无（常量齐全，含 0.254 框线 / 1.8 标题 / 1.27 说明） | — | P2 |
| 模块分区布局 | 先规划 `origin/size`，程序只事后按 `reservedBounds` 校正；通道 ≥5 mm | 部分：货架装箱按 cell 推尺寸（`emit.ts:314-336`）；**source 的 `blocks[].origin/size` 被解析（`source.ts:236-237,354`）却丢弃（`source.ts:423-427`、`EmitBlock` 无该字段 `emit.ts:78-83`） | 规划坐标进不了写出器；`docs/source-project.md:60` 的"给了就按它排"与代码不符 | `source.ts:423-427`；`emit.ts:78-83,259-306,314-336` | **P0** |
| 器件身份三档 | catalog 用华秋料号 + `aliases[]`；generic 用 `libId+value`；MPN/封装为隐藏属性 | **未实现**：`source.ts:24-43` 只有 `mpn`（当 Value 兜底用，`source.ts:405`） | 料号字段、别名、双档解析、引脚数/焊盘号复核 | `source.ts:24-43,403-427`；`symbol-map.ts` | **P0** |
| 验收检查脚本 | `03-验收检查.ps1` 八项，退出码 0/1/2 | **已实现并增强**：`gate.ts:239-299` 八项同名判据 + 端点对账（`source-pipeline.ts:172-182`） | 无"器件/文字越框"判据（`layout-delivery.md` 的必须继续修项）；WARN/PASS 分层被压成布尔；无 ERC 后验 | `gate.ts:237-300` | P1 |
| 画法库 | `assets/drawing-patterns/` 16 个画法单元（ldo-three-pin / usb-c-device / swd-header / pullup-button / reset-rc / dcdc-buck …）+ 渲染 png | **未搬**：`assets/` 只有 `device/*/chips.json` + `manifest.json` | 16 个画法无对应实现，布局只能靠货架装箱 | `assets/`；`emit.ts:314` | P1 |
| 符号子集随包 | 引用本机 `KICAD_SYMBOL_DIR`，不复刻符号库 | 危险：`symbol-map.ts:32` 指向作者机器绝对路径，`assets/` 无符号文件，仅 `ECAD_SYMBOL_SUBSET` 可覆盖 | 随包符号或强制环境变量；否则换机后解析结果不可复现 | `symbol-map.ts:32,78-81` | **P0** |
| 文档与实现一致 | 规格/文档写的就是代码做的 | `docs/source-project.md:45-62` 未记录 `blocks[].description`、`pagination` 语义；`:61` 写 `powerNets`"先别写" | 文档补三处；或删掉未实现的 `origin/size` 承诺 | `docs/source-project.md:45-62` | P1 |

---

## 5. 哪些 skill 内容还没搬进插件

技能根目录：`D:/Admin/Desktop/ecad改进/参考/kicad-schematic-design/`。

### 5.1 `references/*.md`（17 篇）

| 文档 | 大小 | 状态 | 说明 |
|---|---|---|---|
| `drawing-patterns.md` | 9529 | **未搬** | 16 个画法单元的规格与取舍，插件里没有任何对应物 |
| `module-layout.md` | 6163 | **部分** | 只剩货架装箱；"先规划 origin/size、只事后校正"没有落地（`emit.ts:314-336`） |
| `layout-delivery.md` | 4710 | **部分** | 8 条判据进了 `gate.ts`；"越框/压线必须继续修""改两次不解决就换通道"未编码 |
| `power-symbols.md` | 6647 | **未搬** | 电源符号库与自动摆位无实现；`powerNets` 文档写"先别写"（`source-project.md:61`） |
| `component-pcb.md` | 2636 | **未搬** | 料号→符号→封装的归属规则 |
| `module-footprints.md` | 4675 | **未搬** | 模块级封装映射（`importModule` 的 `footprintMappingPath` 只是 vendor 里的一条通路，无上游流程） |
| `module-selection.md` | 5157 | **未搬** | 选型与替代规则 |
| `module-analysis.md` | 4900 | **未搬** | 现有图模块识别 |
| `troubleshooting.md` | 4160 | **未搬** | 故障码/症状对照表 |
| `programming.md` | 14067 | **部分** | 约束式写出、越格抛错的思路已进 `frame-style.json` + `builder` grid check；RPC/在线建页那段未搬（本插件是离线写文件） |
| `editing.md` | 7741 | **部分** | `draw.ts`/`edit.ts` 有 wire/label/clone/move，但"改完回读比对"的闭环只在 pipeline 层 |
| `hierarchy.md` | 2031 | **已搬** | `pages.ts` + `emit.ts:844-975` |
| `kicad10-hierarchy.md` | 1844 | **已搬** | 同上（`(instances)`/`(sheet_instances)` 写法在 `pages.ts:253-304`） |
| `flat-project.md` | 1800 | **未搬** | 平铺工程的组织法 |
| `flat-reuse.md` | 3350 | **未搬** | 复用既有平铺图 |
| `mixed-design.md` | 3105 | **未搬** | 平铺 + 层次混用 |
| `modular-scripts.md` | 3598 | **未搬** | 模块脚本化流程 |

### 5.2 `assets/drawing-patterns/`（16 个 `.mjs` + 24 张 png + 符号库）

全部**未随包**：`crystal-load`、`dcdc-boost`、`dcdc-buck`、`decoupling-bank`、`i2c-pullups`、`label-alignment`、`ldo-fixed-on`、`ldo-three-pin`、`led-power-indicator`、`mcu-external-crystal`、`mcu-minimum`、`mosfet-low-side`、`pullup-button`、`reset-rc`、`swd-header`、`usb-c-device`（外加 `geometry.mjs`/`render.mjs`/`generate*.mjs` 工具与 `reference-symbols.kicad_sym` 55410 B、`reference-symbols.md`、`LICENSE.kicad-symbols.md`）。`label-alignment.mjs` 只有 553 B，却是 `02`"同侧多信号成组等长引出"的唯一实现参考。

### 5.3 已经搬进插件的（明确排除，避免重复劳动）

`SKILL.md` 的三条原则里"整齐来自约束"（`frame-style.json` + `builder` 的 grid check）与"层次页"已落；`templates/frame-style.json`、`module-frame.kicad_sch.fragment`、`project.kicad_pro` 已在 `vendor/huaqiu-schematic-builder/`（含 `PROVENANCE.md` 指纹表、`LICENSE` 1093 B）；vendor `builder.js` 暴露 `region/frame/attachPinLabels/planPowerPlacements` 全套 API（`upstream.ts:38-107`）。

---

## 6. 建议的落地顺序

### P0（本周，每项都能用现有测试文件断言）

1. **说明文字载体（补 P0 缺口 2）**
   改 `emit.ts:78-83` 的 `EmitBlock` 增加 `notes?: readonly string[]`（多行），`source.ts:57-66` 的 `SourceBlock` 同步；`emit.ts:933,966` 不再传空串；`pages.ts:174-186` 增加 `emitPageNotes?: boolean`，缺省 **不** 在根页写 text。
   验收：新增 `test/emit-pages-units.mjs` 断言——给定 3 行 `notes` 的功能块，子页文件里该块框下出现 3 条 `(text …)`；根页 `(text` 计数 = 0；`gate.ts:294` 的 `text-blocks` 仍 PASS。

2. **`origin/size` 接通（补 P0 缺口 "布局意图"）**
   `emit.ts:78-83` `EmitBlock` 加 `origin?/size?`，`source.ts:423-427` 透传（字段已在 `source.ts:236-237` 解析），`emit.ts:259-306` `groupBlocks` 用它当初始 `origin/size`，`emit.ts:314-336` `packBlocks` 只处理未给坐标的块与越界告警。
   验收：`test/source-emit-units.mjs` 加两条——给 `origin: [200, 40]` 的块，写出后该块矩形起点 = 200/40（±1.27）；不给坐标的块仍按货架装箱且不重叠（`builder.js:586` 不抛错）。

3. **符号子集随包（消除换机漂移）**
   `symbol-map.ts:32` 的 `DEFAULT_SUBSET` 改为包内相对路径（如 `assets/symbols/reference-symbols.kicad_sym`），并把该文件纳入 `package.json` 的 `files`（已有 `assets` 条目，`package.json:17`）；`ECAD_SYMBOL_SUBSET` 保留为覆盖。
   验收：`ECAD_SYMBOL_SUBSET` 置空、把 `D:/Admin/Desktop/ecad改进` 临时改名后跑 `node test/symbol-map-units.test.mjs`，解析仍走 `subset` 且 `source === "subset"`。

4. **器件身份三档（catalog/generic）**
   `source.ts:24-43` 的 `SourcePart` 加 `supplierCode?` 与 `aliases?: string[]`；`symbol-map` 的解析键按"有料号走料号、否则 `libId+value`"分档；属性写出侧补 `MPN` 隐藏字段（`hide yes` 但非空，`draw.ts:415-423` 已有隐藏属性的写法可照）。
   验收：新测试 `test/source-identity-units.mjs`——两条 catalog 件同一料号不同 `mpn` 能解析到同一符号；把料号改成 `aliases` 里的旧号，解析结果不变（不触发重排）。

### P1

5. **根页说明与字号对齐参考**：`pages.ts:174-186`（根页 text 改可选）、`pages.ts:215,229`（Sheetname 2.032 / Sheetfile 1.778）。验收：`test/pages-units.test.mjs` 断言字号串与 text 开关。
6. **电源符号接通**：`emit.ts:871-874` 的 `powerPorts` 兜底改为"有 `powerNets` 就必走符号"，无符号库时给 error 诊断而不是静默退化。验收：`test/emit-pages-units.mjs` 断言 powerNet 不出现在 `(pin "GND"` 与根页 `(global_label "GND"` 里。
7. **越框判据进闸门**：`gate.ts:237-300` 增加第 9 项"器件/文字越出块框或图纸"，坐标来源 = `module-frame` 的矩形 + `(symbol (at …))`。验收：`test/gate-units.test.mjs` 造一份故意越框的图纸，必须 FAIL。
8. **标题栏四要素**：`pages.ts:158-161` 写 `company/rev/date`，子页需扩展 `builder.js:603` 的 options（注意：这是改 vendor，必须同步 `upstream.ts:16-19` 的指纹表与 `PROVENANCE.md`）。
9. **画法库最小可用集**：先搬 `ldo-three-pin`、`reset-rc`、`pullup-button`、`swd-header` 四个（覆盖参考工程 4 个模块页的画法），落 `assets/drawing-patterns/` + 一个 `emit` 侧的 `pattern` 提示。

### P2

10. 端口方向语义（`emit.ts:968` 恒 bidirectional → 按网络角色）。
11. `docs/source-project.md:45-62` 补 `blocks[].description/notes`、`pagination`、`paper` 缺省，并修正 `powerNets` 的"先别写"。
12. `source.ts:442` 的 12 件阈值与 `02`"单页 30–40 器件"对齐（或写进文档承认这是教学用阈值）。

> 风险提示（沿用 `01-升级路线图.md` 的教训）：最大风险不是缺能力，而是"顺手在 postprocess 里给成品打补丁"。上面每一项都应落在 `src/engine/schematic/` 的模型或写出层，不要新增"写完再改文本"的补丁步骤。
