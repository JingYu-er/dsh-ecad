# dsh-ecad 的 tscircuit 依赖审计

> 取证方式：`ops_grep`（大小写不敏感）在 `dsh-ecad/` 下逐个扫 9 个模式，排除 `node_modules`、`lib/`、`dist/`。
> 仓库级命中（文件数/命中数）：`tscircuit` 49/274、`circuit-json` 5/9、`circuit\.json` 23/72、`circuit\.tsx` 17/54、`postprocess` 0/0、`hide yes` 10/839、`F\.Fab` 3/91、`GND zone` 0/0、`schematic-edits` 6/6 —— 合计 **1345 处命中、113 个文件次**（同一文件可命中多个模式）。

## 状态（S283，2026-12）

**本文第 2–4 节是 S240 的取证清单，用来界定「旧路冻结范围」与将来彻底删除时的路线图；它与现在的默认路线已经不是一回事。**

- 默认路线（路线 A）：`hardware/schematic/source.project.json`（手写模型）→ 本仓库自己写出 `.kicad_sch`（`ecad_sch_emit` / `scripts/emit-from-source.mjs`）→ KiCad 从网表建 `.kicad_pcb`（`ecad_design`）。**这条路上不需要 tscircuit**：`package.json` 没有 dependencies，`npm run build` / `npm test` 都不调用它。
- 旧路（路线 B）：`*.circuit.tsx` → `tsci build` → `circuit/dist/<工程>/kicad/`。只有工程里存在 `circuit.tsx`、或显式 `DSH_ECAD_PCB_SOURCE=tscircuit` 时才走；共享运行时在 `~/.dsh-ecad/ecad-runtime`，P4 起插件不再代装。
- 残留规模（2026-12 复核）：`src/` 下 45 个文件、155 处 `tscircuit` 字样（本文写作时是 49/274）；绝大多数在 `tsci.ts` / `runtime.ts` 与旧路文案里，作为路线 B 的实现保留。
- 已落地的衔接改动：`design.ts` 的 source 前置分支与 `designRequiresRuntime`（无 `.kicad_sch` 但有手写模型时不要求 tscircuit 运行时）、`autobuild.ts` 的脏判定认 `source.project.json`、`ecad_init` 在 source 模式只建目录不写 tscircuit `package.json`、`ecad_build` 在手写模型工程上直接拒绝并指向 `ecad_sch_emit` / `ecad_design`、新工具 `ecad_sch_emit`。
- 验收：`node test/run-units.mjs` 464 条全绿（含 `source-emit-units` 7 / `source-pipeline-units` 3 / `pcb-source-units` 9）；CLI 夹具 5 器件、`kicad-cli` 导出网表端点集合与源完全一致；CI 绿。
## 1. 一句话结论

**（S240 时的状态；现状见上方「状态」块）原理图与 PCB 的 `.kicad_sch`/`.kicad_pcb` 当时完全由 tscircuit 生成**（`tsci build` → `hardware/circuit/dist/<工程>/kicad/`），dsh-ecad 只在生成之后做四件文本级后处理：封装名归一化、把封装落成工程库并回写 `.kicad_pcb`、重放 `schematic-edits.json` 里的手工连线/标名写回 `.kicad_sch`、写 `.kicad_dru`；除此之外还有一条“手绘层”链路（`hardware/schematic/*.kicad_sch`）由 dsh-ecad 自己拼文本，但它需要从构建图 `seed` 一份底图。用户口径里的“三段注入”（给 Value/Reference 加 `hide yes`、删 `F.Fab "REF**"`、手写 GND zone/global_label）**在 dsh-ecad 源码里只有半段落地**：`hide yes` 只用于手绘层克隆实例的 Footprint/Datasheet 字段，删除 `F.Fab "REF**"` 的代码全仓不存在，GND 铺铜只在 PCB 侧写、且遇到 tscircuit 的“无网络编号”板会被拒。

## 2. 命中清单

“属于”列：原理图 / PCB / 两者 / 文档。“脱离 tscircuit 时要不要动”：删＝该行代码随 tscircuit 一起消失；改＝逻辑要重写；留＝与生产者无关，可原样保留。

| 文件:行 | 属于 | 具体作用 | 脱离 tscircuit 时要不要动 |
|---|---|---|---|
| src/tools/ecad.ts:6 | 文档 | 注释：`ecad_build 跑 tsci build：tsx → circuit.json + svg + 真 KiCad 工程` | 改 |
| src/tools/ecad.ts:10 | 文档 | 注释：`.kicad_sch / .kicad_pcb 由 tscircuit 生成，本层不直接改它们` | 改 |
| src/tools/ecad.ts:217 | 文档 | 工具描述：用 KiCad 自带 bun 跑 tscircuit build | 改 |
| src/tools/ecad.ts:265 | 两者 | 构建后打印 `circuit.json：<path>` | 改 |
| src/tools/ecad.ts:1084 | 文档 | `entry` 参数说明：缺省取第一个 `*.circuit.tsx` | 改 |
| src/engine/ecad/tsci.ts:195 | 两者 | CLI 定位 `join(circuitDir,"node_modules","tscircuit","cli.mjs")` | 删 |
| src/engine/ecad/tsci.ts:230 | 两者 | build 收尾 `normalizeKicadProject()` 归一化封装名 | 改（新产物也要归一化） |
| src/engine/ecad/tsci.ts:246 | PCB | `materializeBoardLibraries()` 把板上封装落成工程库并写回 `.kicad_pcb` | 留（自产板同样缺库表条目） |
| src/engine/ecad/tsci.ts:257-276 | 原理图 | 重放 `schematic-edits.json`：对每个生成的 `.kicad_sch` 调 `applySchEdits()` 并写回 | 删（自己写图就不需要“重放”这一层） |
| src/engine/ecad/tsci.ts:285 | PCB | `writeDru()` 把嘉立创工艺写进 `.kicad_dru` | 留 |
| src/engine/ecad/runtime.ts:20 | 两者 | `RUNTIME_PACKAGES = ["tscircuit","typescript"]`，运行时自动装依赖 | 删 |
| src/engine/ecad/runtime.ts:59 | 两者 | 探测 `node_modules/tscircuit/cli.mjs` | 删 |
| src/engine/ecad/runtime.ts:249 | 两者 | 让 circuit 工程具备 tscircuit 依赖 | 删 |
| src/engine/ecad/toolchain.ts:4 | 文档 | 注释：电路由 tscircuit 生成、需要 bun | 改 |
| src/engine/ecad/autobuild.ts:99 | 两者 | 监听/识别 `*.circuit.tsx`、`*.circuit.ts` 入口 | 改 |
| src/engine/ecad/autobuild.ts:187 | 两者 | 自动构建调 `cli.mjs` | 删 |
| src/engine/ecad/tsci.ts:311-315 | 两者 | 列 `circuit/` 下 `*.circuit.tsx` 入口候选 | 改 |
| src/engine/ecad/design.ts:76 | 两者 | `readdirSync(circuitDir).filter(name.endsWith(".circuit.tsx"))` 选入口 | 改 |
| src/engine/schematic/draw.ts:4 | 原理图 | 注释：手绘层不写生成目录，因为 tscircuit 每次 `ecad_build` 都重写 | 改 |
| src/engine/schematic/draw.ts:118 | 原理图 | 手绘层写**普通** `(label "…")`（不是 global_label） | 留 |
| src/engine/schematic/draw.ts:409-423 | 原理图 | clone/place 生成 symbol 实例的 Reference/Value/Footprint/Datasheet 四个 property；**Footprint 与 Datasheet** 带 `(hide yes)`（:419、:423） | 留（自写图仍需要） |
| src/engine/schematic/edit.ts:4 | 原理图 | 注释：`tscircuit 是原理图与 PCB 的唯一写者，每次 ecad_build 都会重写` | 改 |
| src/engine/schematic/edit.ts:61 | 原理图 | `editStorePath()` = `circuit/schematic-edits.json` | 删（改成直接写 `.kicad_sch`） |
| src/engine/schematic/edit.ts:142 | 原理图 | 重放 `label` 指令时写 `(label "…")` | 改 |
| src/engine/schematic/gate.ts:53 | 原理图 | `POWER_LABEL`：电源网络名用普通 global_label 画就是错 | 留（成为自产图的验收项） |
| src/engine/schematic/gate.ts:273-276 | 原理图 | 体检项“电源网络用了普通 global_label”，目标 0 个 | 留 |
| src/engine/schematic/kicad-sch.ts:52 | 原理图 | `SchLabelKind = "label" | "global_label" | "hierarchical_label"` | 留 |
| src/engine/schematic/kicad-sch.ts:211 | 原理图 | 遍历三种 label 聚合网络 | 留 |
| src/engine/schematic/model.ts:124 | 原理图 | 注释：tscuit 导出原理图不写 Value，只剩封装线索 | 改（自产图有 Value，可删兜底） |
| src/engine/schematic/model.ts:186 | 原理图 | 从封装名反推型号（`U_chip_qfp48` 之类） | 改 |
| src/engine/schematic/review.ts:123 | 原理图 | Value 为空时回落 `.ioc` 型号 | 改 |
| src/engine/ecad/checks.ts:61 | 原理图 | 注释：tscircuit 只放符号与全局标签、不画导线 | 改 |
| src/engine/ecad/checks.ts:224 | 原理图 | 同上，规则不可信的前提说明 | 改 |
| src/engine/ecad/checks.ts:262-264 | 原理图 | `/(generator\s+circuit-json-to-kicad)/` 判“这是 tscircuit 导出的图”，返回 `circuit-json-to-kicad` | 删 |
| src/engine/ecad/checks.ts:270 | 原理图 | 该 generator 下跳过“未连接/无导线”类规则 | 改 |
| src/engine/schematic/upstream.ts:7 | 原理图 | `VENDORED_BUILDER` = `vendor/huaqiu-schematic-builder/builder.js` | 删或接线 |
| src/engine/schematic/upstream.ts:31-32 | 原理图 | `hideReference? / hideValue?` 选项（华秋 builder 的入参） | 留/接线 |
| src/engine/schematic/upstream.ts:113 | 原理图 | `loadUpstreamBuilder()` —— **全仓无调用者**（第二个原理图生产器是死代码） | 删 |
| src/tools/sch-edit.ts:4 | 文档 | 注释：不直接改 `.kicad_sch`，那是 tscircuit 的产物 | 改 |
| src/tools/sch-edit.ts:65 | 文档 | 工具描述：指令存 `circuit/schematic-edits.json`，每次 build 收尾重放 | 改 |
| src/engine/ecad/pcb/krt.ts:50 | PCB | 层名不带引号（tscircuit 导出格式） | 改 |
| src/engine/ecad/pcb/krt.ts:102 | PCB | 注释：tscircuit 板只有 `(net "GND")` 内联写法，没有顶层 `(net <id> "GND")` 声明 | 改 |
| src/engine/ecad/pcb/layout-check.ts:198-199 | PCB | 三种 net 写法都认：`(net "GND")`、`(net 13)`、`(net 13 "GND")`（tscircuit 给第三种） | 留/简化 |
| src/engine/ecad/pcb/route.ts:137-181 | PCB | `appendGroundZone()`：往 `.kicad_pcb` 尾部插一块 GND `(zone …)`（:156-176 是手写 zone 文本） | 留（自产板有 net 号后更好用） |
| src/engine/ecad/pcb/route.ts:148-152 | PCB | 找不到 `(net <数字> "GND")` 时拒绝写铺铜：`网络表里只有网络名、没有编号（tscircuit 导出的格式）` | 改 |
| src/engine/ecad/pcb/power.ts:163 | PCB | 注释：网络名形如 `.C1 > .pin1 to net.V3V3` | 改 |
| src/engine/ecad/pcb/power.ts:237 | PCB | 没有 circuit.json 就不知道电源网络挂了哪些元件 | 改 |
| src/engine/ecad/pcb/hand-sync.ts:8 | PCB | 只赋板上已存在的同名网络，tscircuit 的 `.R1 > .pin2` 一律不赋 | 留 |
| src/engine/ecad/pcb/rules.ts:5 | PCB | tscircuit 默认 0.09 mm 线宽，嘉立创要 0.2 mm | 留 |
| src/engine/ecad/pcb/dfm.ts:338 | PCB | DFM 修法：去 tscircuit 源码里设 `width`/`height` | 改 |
| src/engine/ecad/pcb/libs.ts:2-6 | PCB | `tscircuit:chip` 这类库名没有库表条目 → DRC 报 `lib_footprint_issues` | 改 |
| src/engine/ecad/normalize.ts:5 | 两者 | 库名只存在 `circuit.json` 的 `cad_component.model_step_url` | 改 |
| src/engine/ecad/normalize.ts:34 | 两者 | 从 `model_step_url` 还原位号→真库名 | 改 |
| src/engine/ecad/jlcpcb.ts:5 | PCB | `circuit.json` 不留立创编号，出处只在 `.circuit.tsx` | 改 |
| src/engine/ecad/jlcpcb.ts:9 | PCB | 从 `.circuit.tsx` 读“哪个位号用了哪个立创编号” | 改 |
| src/engine/ecad/padprecheck.ts:40 | PCB | 从 `.circuit.tsx` 收集 `footprint="kicad:Lib/Name"` | 改 |
| src/engine/ecad/gen/footprint.ts:72 | PCB | 生成封装写 `(fp_text reference "REF**" … (layer "F.SilkS"))` | 留 |
| src/engine/ecad/gen/footprint.ts:74 | PCB | 生成封装写 `(fp_text value … (layer "F.Fab"))` | 留 |
| src/engine/ecad/easyeda.ts:86 | PCB | 立创层号映射 `"13": "F.Fab"` | 留 |
| src/engine/ecad/easyeda.ts:356 | PCB | 立创封装转 KiCad 时写 `(property "Reference" "REF**" …)` | 留 |
| src/engine/ecad/easyeda.ts:363 | PCB | 同上写 `(layer "F.Fab")` | 留 |
| src/engine/ecad/bom.ts:4 | 两者 | BOM 数据源：`circuit.json` 的 `source_component`（位号/值/立创编号候选） | 改 |
| src/engine/ecad/bom.ts:115 | 两者 | 按“主选编号+值+封装”分组 | 改 |
| src/engine/ecad/bom.ts:223 | 两者 | 读工程 `circuit.json` 出 BOM | 改 |
| src/engine/ecad/brief.ts:86 | 文档 | 设计说明里的 BOM 摘要取自 `circuit.json` | 改 |
| src/engine/ecad/fabrication.ts:270-271 | 两者 | 制造文件前从 `circuit.json` 取 BOM 候选 | 改 |
| src/engine/ecad/pcb/netlist.ts:2 | PCB | 注释：从 `circuit.json` 读 PCB 模型 | 改 |
| src/engine/ecad/pcb/netlist.ts:5 | PCB | 信息分散在 `source_component`/`pcb_component`/`pcb_courtyard_rect` | 改 |
| src/engine/ecad/pcb/netlist.ts:98 | PCB | 读文本得放置与布线共用模型 | 改 |
| src/engine/ecad/pcb/netlist.ts:190 | PCB | 无元件时提示“先写 `*.circuit.tsx` 再构建” | 改 |
| src/engine/ecad/pcb/placement.ts:34 | PCB | 板宽被 `circuit.json` 覆盖 | 改 |
| src/engine/ecad/netgate.ts:177 | 两者 | 没有 `.kicad_sch` 时让用户“看 `circuit.json` 的网表” | 改 |
| src/engine/ecad/netgate.ts:283 | 原理图 | 只在手绘层的元件：`sch_import` 吸收回 `circuit.tsx` | 改 |
| src/engine/ecad/import.ts:329 | 两者 | 与上次构建的 `circuit.json` 比对差异 | 改 |
| src/engine/web-api.ts:881 | 两者 | BOM 面板：读 `circuit.json` 分组 | 改 |
| src/engine/web-api.ts:891 | 两者 | 无 `circuit.json` 时的提示文案 | 改 |
| src/engine/web-api.ts:903 | 两者 | `join(dirname(latest.kicadDir),"circuit.json")` | 改 |
| src/engine/web-api.ts:1350 | 两者 | 同上，另一处读 `circuit.json` | 改 |
| src/tools/pcb.ts:4 | PCB | 注释：读 `circuit.json` 算落位 | 改 |
| src/tools/pcb.ts:227 | PCB | 工具描述：按 `circuit.json` 网表与元件尺寸算落位 | 改 |
| src/tools/pcb.ts:272 | PCB | 没有 `circuit.json` 直接报错 | 改 |
| src/tools/pcb.ts:1025 | 两者 | BOM 工具读 `circuit.json` | 改 |
| src/tools/pcb.ts:1612 | PCB | 另一处读 `circuit.json` | 改 |
| src/tools/import-circuit.ts:138 | 两者 | `join(dirname(boardFile),"..","circuit.json")` | 改 |
| src/tools/sch-edit.ts:65 | 文档 | 见上（schematic-edits 存储） | 改 |
| src/engine/ecad/tsci.ts:257 | 原理图 | 见上（重放） | 删 |

## 3. 重点回答

### a. 现在的原理图是怎么来的

1. **入口**：`hardware/circuit/*.circuit.tsx`（tscircuit 源码，唯一写者见 `src/engine/ecad/package.ts:85`；入口发现见 `src/engine/ecad/tsci.ts:311-315`、`design.ts:76`、`autobuild.ts:99`）。
2. **构建**：`ecad_build` → `tsci build`，CLI 在 `circuit/node_modules/tscircuit/cli.mjs`（`src/engine/ecad/tsci.ts:195`；运行时会自动补 `tscircuit` 依赖，`runtime.ts:20/:249`）。
3. **产物路径**：`hardware/circuit/dist/<工程>/kicad/*.kicad_sch` 与 `*.kicad_pcb`（`src/engine/schematic/draw.ts:4` 原文：“tscircuit 每次 `ecad_build` 都重写 `hardware/circuit/dist/<工程>/kicad/*.kicad_sch`”）。
4. **之后谁改它**：全是 `src/engine/ecad/tsci.ts` 构建收尾段——
   - `:230` `normalizeKicadProject()`（封装名归一化，可能复制官方封装）；
   - `:246` `materializeBoardLibraries()` 写回 `.kicad_pcb`；
   - `:257-276` 读 `circuit/schematic-edits.json`，对每个 `.kicad_sch` 调 `applySchEdits()` 后 `writeFileSync`（注释明写“不重放，下一次构建就会把编辑抹掉”）；
   - `:285` `writeDru()` 写 `.kicad_dru`。
5. **另一条链路（手绘层）**：`hardware/schematic/*.kicad_sch` 由 `src/engine/schematic/draw.ts` 直接改文本（只做连线/标名/克隆/挪元件），可从构建图 `seed` 一份底图（`draw.ts:463-468`）；构建从不触碰这个目录。这也是为什么“不直接改 `.kicad_sch`”的注释只针对生成目录（`src/tools/sch-edit.ts:4`、`src/engine/schematic/edit.ts:4`）。

### b. 三段注入分别在哪（实测结论：只有半段落地）

（1）**给 Value/Reference 加 `hide yes`** —— 源码里只有 `src/engine/schematic/draw.ts:419` 与 `:423` 两处 `(effects (font (size 1.27 1.27)) (hide yes))`，但隐藏的是 **Footprint 与 Datasheet** 两个 property（:417 与 :421 的键名），**不是 Value/Reference**；这两行只作用于手绘层 clone/place 出来的 symbol 实例（`instanceText()`），与 tscircuit 产物无关。“能隐藏 Value/Reference”的能力只存在于未被任何代码调用的 `src/engine/schematic/upstream.ts:31-32`（`hideReference?`/`hideValue?`）与 `vendor/huaqiu-schematic-builder/builder.js:718`（`hide ? " (hide yes)" : ""`）。
　→ **结论：对 tscircuit 生成的 `.kicad_sch` 做“加 hide yes”的注入代码不存在。**

（2）**删 `F.Fab "REF**"`** —— 全仓 `F.Fab` 只有 3 处（`src/engine/ecad/easyeda.ts:86`、`:363`、`src/engine/ecad/gen/footprint.ts:74`），全部是**写**（生成封装），没有一处是删；`REF**` 也只有两处写出（`easyeda.ts:356`、`gen/footprint.ts:72`，且后者落在 `F.SilkS`）。构建收尾段（`tsci.ts`）对 `.kicad_pcb` 只做 `materializeBoardLibraries()` 与 `vendorJlcpcbFootprints()`，没有按图层删文本的代码。
　→ **结论：删 `F.Fab "REF**"` 这一步在 dsh-ecad 里没有实现。**

（3）**手写 GND zone / global_label** —— 手写 `(zone …)` 只发生在 **PCB** 侧：`src/engine/ecad/pcb/route.ts:137` `appendGroundZone()`，zone 文本在 `:156-176`（net/net_name/layer/hatch/connect_pads/min_thickness/fill/polygon）；而它遇到 tscircuit 板会直接放弃，理由写在 `:148-152`：“网络表里只有网络名、没有编号（tscircuit 导出的格式），暂时无法写入铺铜区；GND 先用加粗走线连接”。原理图侧 **没有任何生产 global_label 的代码**：`global_label` 只出现在解析与体检里（`src/engine/schematic/kicad-sch.ts:52`、`:211`、`gate.ts:175`、`:180`），而且 `gate.ts:53/:273-276` 把“电源网络用普通 global_label”判为**问题**（目标 0 个，应该用电源符号）；`label` 指令写的是普通 `(label "…")`（`draw.ts:118`、`edit.ts:142`）。
　→ **结论：原理图无手写 global_label；GND zone 是 PCB 侧为了绕开 tscircuit 缺 net 编号的补救，且常被拒。**

### c. 若改成自己写 `.kicad_sch`，哪些下游只认 `circuit.json`

| 下游 | 读 `circuit.json` 的位置 | 依赖的字段/结构 |
|---|---|---|
| BOM 与成本 | `src/engine/ecad/bom.ts:4/:115/:223`、`src/tools/pcb.ts:1025`、`src/engine/web-api.ts:881/:903`、`fabrication.ts:270-271`、`brief.ts:86` | `source_component`：位号、值、`footprint`、立创编号候选；按“主选编号+值+封装”分组 |
| 元件放置 | `src/engine/ecad/pcb/netlist.ts:2/:5/:98`、`pcb/placement.ts:34`、`src/tools/pcb.ts:4/:227/:272` | `source_component` + `pcb_component`（位置/旋转）+ `pcb_courtyard_rect`（尺寸）；缺板框时按元件估算（`netlist.ts:195`） |
| 布线/电源树 | `pcb/power.ts:163/:237`、`pcb/krt.ts:50/:102`、`src/tools/pcb.ts:578` | tscircuit 自动网名（`.C1 > .pin1 to net.V3V3`）与“只有焊盘内联 net、无顶层 net 声明”的板面格式 |
| 网表对账 | `src/engine/ecad/netgate.ts:177`（无 `.kicad_sch` 时的退路）、`:283` | `circuit.json` 的网表，用于和 PCB 连通性对账 |
| 面板/查看器 | `src/engine/web-api.ts:881/:891/:903/:1350` | 同上 BOM 分组；无文件时给“先构建一次电路”的提示 |
| 库名还原 | `src/engine/ecad/normalize.ts:5/:34` | `cad_component.model_step_url`（库名唯一出处） |
| 立创编号出处 | `src/engine/ecad/jlcpcb.ts:5/:9`、`padprecheck.ts:40` | `circuit.json` 不留立创编号 → 只能回读 `.circuit.tsx` |
| 导入/差异 | `src/engine/ecad/import.ts:329`、`src/tools/import-circuit.ts:138` | 与上次构建的 `circuit.json` 做元件/网络差异 |

→ 自己写 `.kicad_sch` 只会替掉“原理图”这一路；**PCB 放置、布线、DRC/DFM、BOM、面板仍以 `circuit.json` 为唯一事实源**。若同时想摆脱 `circuit.json`，至少要给上述 8 个消费者提供等价网表（`source_component`/`pcb_component`/`pcb_courtyard_rect`/net 名）或改成读 `.kicad_sch` 的 `symbol`+`label`。

## 4. 最小删除清单

> 执行状态（S262）：`runtime.ts` 的依赖安装段与 `RUNTIME_PACKAGES` 已删、`design.ts` 缺运行时时提前返回、`AUTO_INSTALL` 失效；`tsci.ts` 的 CLI 定位与 `schematic-edits` 重放**保留**（旧路仍可自带运行时使用），`autobuild` 的监听收窄与 `circuit.json` 8 个消费者**未动**。

分组口径：**阶段 0** = 先拔掉 tscircuit 的构建入口与运行时依赖（不改变现有产物形态）；**T7** = 改成自己写 `.kicad_sch` 后，随旧链路一起失效的后处理与下游兜底。

### 阶段 0（拔依赖）

- `src/engine/ecad/tsci.ts:195`：删掉 `circuit/node_modules/tscircuit/cli.mjs` 的 CLI 定位，改为调用本仓库自己的图生成入口。
- `src/engine/ecad/tsci.ts:230`：`normalizeKicadProject()` 保留但改为对新产物调用（它与 tscircuit 解耦）。
- `src/engine/ecad/tsci.ts:257-276`：整段 `schematic-edits` 重放删掉——自己写图时编辑直接落盘，不需要“每次构建后重放”。
- `src/engine/ecad/runtime.ts:20`：从 `RUNTIME_PACKAGES` 移除 `tscircuit`（只留 `typescript`）。
- `src/engine/ecad/runtime.ts:59`：删掉 `tscircuit/cli.mjs` 的存在性探测。
- `src/engine/ecad/runtime.ts:249`：删掉“让 circuit 工程具备 tscircuit 依赖”的注入。
- `src/engine/ecad/autobuild.ts:187`：删掉自动构建对 `cli.mjs` 的调用。
- `src/engine/ecad/autobuild.ts:99`：`*.circuit.tsx`/`*.circuit.ts` 的监听范围收窄为自产源（否则每次保存都触发空构建）。
- `src/engine/schematic/upstream.ts:7/:113`：`VENDORED_BUILDER` 与 `loadUpstreamBuilder()` 无调用者，连同 `vendor/huaqiu-schematic-builder/` 一起删。
- `src/tools/ecad.ts:6/:10/:217`：改工具描述（“跑 tscircuit build”“由 tscircuit 生成”）。
- `src/tools/sch-edit.ts:4/:65`、`src/engine/schematic/edit.ts:4/:61`：改注释与存储路径说明，`schematic-edits.json` 随重放一起退休。

### T7（自己写 `.kicad_sch` 后要改的后处理与下游）

- `src/engine/ecad/checks.ts:262-264`：删掉 `generator circuit-json-to-kicad` 的识别分支。
- `src/engine/ecad/checks.ts:61/:224/:270`：删掉“tscircuit 图不画导线所以未连接规则不可信”的豁免。
- `src/engine/schematic/model.ts:124/:186`：删掉“不写 Value、从封装名反推型号”的兜底，直接读自己写的 `Value`。
- `src/engine/schematic/review.ts:123`：删掉 Value 为空回落 `.ioc` 型号的分支。
- `src/engine/schematic/draw.ts:4`：改注释（手绘层不再是“绕开 tscircuit 重写”的手段，可与生成图合并）。
- `src/engine/schematic/draw.ts:409-423`：`instanceText()` 从“克隆时现拼 property”改为直接复用生成器的 symbol 模板（含 Value/Reference 的 hide 策略）。
- `src/engine/schematic/draw.ts:118`、`edit.ts:142`：`label` 指令按 `gate.ts:53` 的判据区分电源网（写电源符号而非普通 label）。
- `src/engine/ecad/pcb/route.ts:148-152`：删掉“只有网络名没有编号就拒绝写铺铜”的分支——自产板写全 `(net <id> "GND")` 后铺铜可以直接生成。
- `src/engine/ecad/pcb/krt.ts:50/:102`：删掉为 tscircuit 板做的层名无引号兼容与“无顶层 net 声明”特判。
- `src/engine/ecad/pcb/power.ts:163/:237`：网名解析从 `.C1 > .pin1 to net.V3V3` 改为自产网表格式。
- `src/engine/ecad/pcb/layout-check.ts:198-199`：三种 net 写法收敛为自产的一种。
- `src/engine/ecad/pcb/dfm.ts:338`：修法文案从“去 tscircuit 改 width/height”改为本仓库的封装生成器参数。
- `src/engine/ecad/pcb/libs.ts:2-6`：删掉 `tscircuit:chip` 库名特判。
- `src/engine/ecad/normalize.ts:5/:34`：库名来源从 `cad_component.model_step_url` 改为自产产物的库字段。
- `src/engine/ecad/jlcpcb.ts:5/:9`、`padprecheck.ts:40`：立创编号从 `.circuit.tsx` 回读改为写进自产网表。
- `src/engine/ecad/bom.ts:4/:115/:223`、`brief.ts:86`、`fabrication.ts:270-271`、`src/tools/pcb.ts:1025`、`src/engine/web-api.ts:881/:891/:903/:1350`：BOM 数据源从 `circuit.json` 换成自产网表。
- `src/engine/ecad/pcb/netlist.ts:2/:5/:98/:190`、`pcb/placement.ts:34`、`src/tools/pcb.ts:4/:227/:272`：放置模型从 `circuit.json`（`source_component`/`pcb_component`/`pcb_courtyard_rect`）换成自产网表。
- `src/engine/ecad/netgate.ts:177/:283`：对账基线从 `circuit.json` 网表改为自产网表；`:283` 的 `sch_import` 路径一并删。
- `src/engine/ecad/import.ts:329`、`src/tools/import-circuit.ts:138`：差异比对基线换掉。

---

**统计**：本文件覆盖 9 个模式共 **1345 处命中 / 113 文件次**；其中 `postprocess` 与 `GND zone` 两个字面量在仓库里 **0 命中**（“铺铜”在代码里写作 `zone`，“后处理”在代码里没有这个词，实际动作都在 `tsci.ts` 收尾段）。
