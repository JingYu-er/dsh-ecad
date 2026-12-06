# kicad-schematic-design 参考文档（随包）

这套文档来自参考实现 `kicad-schematic-design` skill 的 `references/`，按原文整篇拷贝（正文未改写，只在首行加了一行来源注释），用于离线检索"画原理图这一步该怎么做"。

**为什么整篇搬**：这 19 个条目在搬入前**都不在本仓库**（`docs/` 与 `docs/reference/` 里都没有同名文件，任务描述里说的"已搬的 8 篇"在本仓库并不存在）。为了让下面的索引表每一行都能点开、不出现死链，6 篇带代码/模板的正文与 `kicad10-hierarchy-template/` 一并补齐，而不是留成"未搬"。

> 用法：按问题查第 1 列，再点第 2 列读原文；第 3 列是本插件里**真正能跑**的落点（工具名取自 `ecad_sch_*` / `ecad_pcb_*` / `ecad_part_*` 系列）。写「未实现」的行表示这层能力当前只能靠人读原文 + 手工画，插件没有对应工具。

## 索引：references 19 个条目

| 篇名 | 一句话讲什么 | 本插件对应落点 |
| --- | --- | --- |
| [drawing-patterns.md](drawing-patterns.md) | 局部电路画法：去耦、上下拉、LDO/DCDC、复位、晶振、USB 等常见小电路怎么连、符号怎么摆、标签放哪一侧 | **部分**：`ecad_sch_emit` 按功能块分组排版；"按模式生成局部电路"的模式库本身**未实现**（配套生成器与参考图见 `assets/reference/drawing-patterns/`） |
| [power-symbols.md](power-symbols.md) | 电源符号交付：VCC/GND 用 power symbol 还是 global_label，跨页电源网怎么保证连上 | `ecad_sch_emit`（`stats.powerSymbols` 统计 + 8 条判据）；`ecad_sch_edit` 只做 label/connect，不生成电源符号 |
| [component-pcb.md](component-pcb.md) | 器件与封装交付：符号、封装、3D 模型三者如何对齐，别让 3D 预览空着 | `ecad_symbol_footprint` 造符号/封装；`ecad_part_import` 收封装；`ecad_pcb_3d` 列缺 3D 模型与候选修法 |
| [module-footprints.md](module-footprints.md) | 复用模块的封装本地化：把别人的封装收进工程并登记库表，避免换机器就丢 | `ecad_part_import`（复制 `.kicad_mod` + 登记 fp-lib-table/sym-lib-table）、`ecad_libs` 抽内嵌库 |
| [module-selection.md](module-selection.md) | 模块搜索与适用性判断：按参数/封装/库存挑模块，别只看型号 | `ecad_part_search`（立创搜索，封装过滤，命中/未给封装/不符分档） |
| [module-analysis.md](module-analysis.md) | 模块网表与器件清单：把模块当黑盒，先读网表再决定怎么并 | `ecad_sch_read`（`includeComponents`/`includeNets` 出元件与网络明细）、`ecad_bom` |
| [troubleshooting.md](troubleshooting.md) | 生成和预览错误处理：常见失败原因与判读顺序 | `ecad_sch_emit` 的 `diagnostics`/`skips`、`ecad_check`（ERC/DRC 汇总） |
| [flat-project.md](flat-project.md) | 平铺工程文件处理：单页 `.kicad_sch` 的结构与手工层落点 | `ecad_sch_draw`（`name` 指定手绘层，`seed=true` 从构建产物拷底图）、`ecad_sch_sync` |
| [flat-reuse.md](flat-reuse.md) | 单模块复用与多模块平铺整合：同一模块多份实例怎么摆不打架 | **未实现**：没有"把模块并进现有平铺图"的工具，只能加进 `source.project.json` 后 `ecad_sch_emit` 整图重画 |
| [mixed-design.md](mixed-design.md) | 复用单页模块并新增脚本电路：模块原样复用 + 新电路用脚本生成 | **部分**：`ecad_sch_emit` 从手写模型整图写出；"模块原样并入"**未实现**（配套样例见 `assets/reference/mixed-design/`） |
| [modular-scripts.md](modular-scripts.md) | 按功能框拆分生成脚本：一块电路一个脚本，位置与命名怎么约定 | **部分**：`ecad_sch_emit` 按 `blocks` 分组排版；无 per-block 脚本机制（样例见 `assets/reference/modular-design/`） |
| [hierarchy.md](hierarchy.md) | 层次工程生成：sheet pin、子页、同页跨页连接语义 | `ecad_sch_read` 解析层次子页；`ecad_sch_redraw` 目前输出单页（层次→单页是有意为之，对账时忽略 `sheet` 字段） |
| [editing.md](editing.md) | 结构化编辑调用：改图该用哪几个原语、顺序怎么排 | `ecad_sch_draw`（wire/label/clone/move/remove/place）、`ecad_sch_edit`（connect/label 指令存盘并在构建时重放） |
| [layout-delivery.md](layout-delivery.md) | 布局修复与交付停止条件：什么算"能交了"，什么必须停下来问 | `ecad_sch_check`/`ecad_sch_review` 的总判据与 `decisions` 清单；`ecad_pcb_place` 落位 |
| [programming.md](programming.md) | JavaScript 设计脚本接口：设计即代码的 API 契约 | **未实现**：插件没有 JS 设计脚本 API，等价入口是手写 `hardware/schematic/source.project.json` + `ecad_sch_emit` |
| [kicad10-hierarchy.md](kicad10-hierarchy.md) | KiCad 10 层次工程参考：文件格式与最小结构 | `ecad_sch_read`（文件版本 20260306 解析） |
| [module-layout.md](module-layout.md) | 平铺原理图的模块外框与说明：模块在图上怎么"围起来"并写用途 | **未实现**：`ecad_sch_emit` 只有功能块分组，不画外框与说明文字 |
| [drawing-patterns/](drawing-patterns) | 模式库资产：生成脚本 + 参考图 + 参考符号库（见下节） | 资产落在 `assets/reference/drawing-patterns/`，插件不读它 |
| [kicad10-hierarchy-template/](kicad10-hierarchy-template) | KiCad 10 层次工程最小模板：`.kicad_pro` + 根页 + 子页 + `.kicad_sym` + `sym-lib-table` | 可直接复制当起点；与 `ecad_sch_read` 的层次解析对照用 |

## assets 清单

全部按源相对路径落在 `assets/reference/` 下，**png 未压缩未改动**，`.kicad_sym` 未裁剪。合计 **52 个文件、1,045,388 字节（约 1.0 MB）**。

| 目录 | 文件数 | 内容 | 变更风险 |
| --- | --- | --- | --- |
| `assets/reference/drawing-patterns/` | 45 | 22 个 `.mjs` 生成器（`generate.mjs`/`geometry.mjs`/`render.mjs` + 19 个模式：`ldo-three-pin`、`ldo-fixed-on`、`dcdc-buck`、`dcdc-boost`、`dcdc-geometry`、`decoupling-bank`、`i2c-pullups`、`pullup-button`、`reset-rc`、`crystal-load`、`mcu-minimum`、`mcu-external-crystal`、`swd-header`、`usb-c-device`、`led-power-indicator`、`mosfet-low-side`、`label-alignment`、`generate-systems`、`generate-supplement`）、20 张参考 `.png`、`reference-symbols.kicad_sym`（55,410 B）、`reference-symbols.md`（3,793 B）、`LICENSE.kicad-symbols.md`（2,101 B） | 只增不改；符号库来自 KiCad 官方库，许可随 `LICENSE` 附上 |
| `assets/reference/mixed-design/` | 2 | `design.mjs`（2,294 B）、`modules/load.mjs`（604 B） | 样例脚本，不参与插件运行 |
| `assets/reference/modular-design/` | 4 | `design.mjs`（1,954 B）、`modules/input.mjs`（597 B）、`modules/output.mjs`（619 B）、`shared/parts.mjs`（266 B） | 同上 |
| `assets/reference/runtime.mjs` | 1 | 样例脚本共用的运行时常量/工具（1,504 B） | 同上 |

注意：`drawing-patterns/` 在源 skill 里同时是 `references/drawing-patterns/`（目录）与 `references/drawing-patterns.md`（正文），索引表两行是同一主题的"正文 + 资产"，不是重复搬运。

## 与仓库其它文档的分工

- 想知道**插件怎么读图、怎么重画**：[`docs/schematic-pipeline.md`](../../schematic-pipeline.md)（T1–T6 链路、模块分工、验收口径）。
- 想知道**手写模型长什么样**：[`docs/source-project.md`](../../source-project.md)。
- 想知道**代码怎么读**：[`docs/reading-guide.md`](../../reading-guide.md)。
- 这里这批文档是**外部参考实现的做法**，与插件实现不一致时以插件代码与测试为准，差异请记到 `docs/development-notes.md`。
