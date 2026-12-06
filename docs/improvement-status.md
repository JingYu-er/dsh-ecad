# 原理图 / PCB 改进计划状态（截至 S293）

这份文档回答一件事：`01-六阶段` 与 `T0–T7` 里，哪些已经落地并有验收证据，哪些还没做、缺的是什么。结论只引用仓库里能复跑的命令与数字，不写「应该可以」。

## 已落地（有可复跑证据）

| 项 | 落点 | 验收 |
| --- | --- | --- |
| 工具清单与 README 双向一致 | `test/schema-subset-units.test.mjs`：从 `README.md` 抽 `stm32_*` / `ecad_*` 名字与注册集合互校，不再写死数量 | `node test/schema-subset-units.test.mjs` 2 条；补上漏写的 `ecad_pcb_ortho` / `ecad_pcb_widen`（中英双份） |
| T1 网表模型 | `src/engine/schematic/netlist.ts`：`SnapshotPart/SnapshotNet`、`snapshotOf`、`diffSnapshots`、`partitionDiff`（忽略网名，按二部图连通簇比电连接） | `node test/netlist-units.test.mjs` 10 条；`scripts/netlist-baseline.mjs` 生成夹具基线 |
| T2 D_NFC 逐引脚对账 | `test/fixtures/kicad-10-d-nfc/`（原理图 3 页 + 网表基线）；`scripts/netlist-parity.mjs` 自带 s-expr 解析 | kicad-cli 导出的源图/重画图网表：两侧 33 网 / 123 引脚、分区等价（命令见 `docs/schematic-pipeline.md`） |
| T3 唯一写入口 | `src/engine/schematic/emit.ts`（vendored 华秋 builder）；`redraw.ts` 归块与空 Value 兜底；工具 `ecad_sch_redraw` | 夹具 D_NFC：43 器件、跳过 1（J1 机械符号无 unit）、6 功能块、123 标签、`deterministic: true`、8 条判据全过；`node test/emit-units.test.mjs` 21 条、`redraw-units` 4 条、`sch-redraw-tool` 2 条。S262 复跑：网表引脚归属差异 0 条、网络无增删、分区等价；器件侧只剩 `sheet` 路径（单页重画必然）与跳过的 J1。**S264 第三方裁判复核**：`kicad-cli sch export netlist` 分别导源图与重画图，`node scripts/netlist-parity.mjs src.net new.net` → `ok: true`、两侧各 33 网 / 123 引脚、`changes: []` |
| T6 一致性闸门 | `src/engine/schematic/gate.ts`（03 脚本 8 条判据，扫文本时跳过 `lib_symbols`）；接进 `ecad_sch_check` 的 findings 与 errors | `node test/gate-units.test.mjs` 15 条；夹具单页图纸如实报 `hierarchy-sheets 1`、`text-blocks 0` |
| 符号定位 | `symbol-map.ts`（参考子集 → 官方 `<Lib>.kicad_sym`，按 `(symbol "Name"` 带右引号匹配）与 `symbol-library.ts`（层次图内嵌符号抽取） | `symbol-map-units` 10 条、`symbol-library-units` 8 条 |
| 分页 / 根图纸 | `pages.ts`：`planPages`、`buildRootSheet`（sheet pin 各拉引线 + `global_label`）、`isPowerNet` | `pages-units` 9 条 |
| 分页写进 emit | `emit.ts`：`planPagedSheets` / `emitPaged`（`model.pagination.maxPartsPerPage`）；每页一份子图 + 一份根图纸，端口走层次标签，电源网在无电源符号库时也当端口 | `node test/emit-pages-units.test.mjs` 5 条；`node scripts/emit-paged.mjs --keep` 出 8 页、每页 gate 全过；kicad-cli 导源图与分页图网表，`scripts/netlist-parity.mjs` 判 **33 网 / 123 引脚分区等价** |
| T7 可行性审计 | `docs/pcb-detach-audit.md`：四处硬依赖（构建总线、运行时、读 circuit.json、封装名归一化）、P1–P4 四阶段 | 逐文件行号证据 |
| T7 P2 实验 | `src/engine/ecad/pcb/board-plan.ts`、`scripts/pcbnew-build.py`、`scripts/pcb-from-netlist.mjs` | D_NFC：43/43 落位（库 37 + 旧板内嵌 6）、33 网、126 焊盘赋网、0 跳过；`node test/board-plan-units.test.mjs` 6 条；`kicad-cli pcb drc` 与 `pcb render` 可打开。见 `docs/pcb-from-netlist.md` |
| T4/T5 在线内核 | `docs/hqsch-probe.md` | 判定**只能静态实现**：DSH 插件集无 dsh-hqsch、HQSCH 未运行、9800/9876/9878 无监听 |
| T7 P3/P4 | `design.ts` 的 `choosePcbSource`/`netlistAcceptance`、`runtime.ts`（不再代装） | 默认 auto：有图走网表、失败或缺件回退；旧路缺运行时提前给结论。`netlist-board-units` 8 条、`runtime-units` 2 条、`autobuild-source-units` 2 条 |
| 消费面脱离 circuit.json（S267） | `pcb/place-source.ts`：摆放先看 `circuit.json`，没有就用原理图导出的网表折成 `PlacePlan`；`netgate.ts` 加 `dataSource`（schematic / hand / none）；`brief.ts`、`fabrication.ts` 的 BOM 回退原理图；`web-api.ts` 面板 BOM 双来源 | `place-source` 8 条、`netgate-schematic` 4 条、`web-api-source` 3 条；全量套件与 tsc 全绿 |
| BOM 脱离 circuit.json | `bom.ts` 的 `buildBomFromParts`；`ecad_bom` 在 `readBom` 失败时改读原理图 | `node test/bom-units.test.mjs` 4 条；缺立创编号的行如实计数并在备注里写来源 |
| 拆 tools/pcb.ts（S291） | `src/tools/pcb/` 六个 part（place / render / checks / power / docs / edit）+ `names.ts` + `shared.ts`；`src/tools/pcb.ts` 只剩 53 行聚合器 | `node test/run-units.mjs` **521 条全绿**；`npx tsc --noEmit` 0；工具名 / 描述 / schema 未变（`tool-contract-units` 的 54 条 GOLDEN 未改） |
| 子页按模块命名 + 中间产物归位（S293） | `schematic/block-names.ts` / `page-files.ts`；`source.ts` 的 `blocks[].primary`；`schematic-set.ts` 改参照式清理（读根图 `Sheetfile` 做差集）；`ecad/workdir.ts` 把候选板 / 布线中间步 / `.bak` 归到 `.work/` 并写成品 README；`ecad_design` 收尾自动整理，新增 `ecad_clean`（默认 dry-run） | `node test/run-units.mjs` **536 条全绿**；`npx tsc --noEmit` 0；`node scripts/pack-size.mjs` 1076.7 KB / 289 文件 |
| 七个模块共用一个板级模型（S292） | `src/engine/ecad/pcb/board-model.ts` 一份 `parseSexpr` 读板；`scene.ts` 改为投影；`diff` / `emc-deep` / `links` / `reference` / `silk` 五个私有解析器全部改调；顺带修正焊盘绝对角与丝印旋转 | `node test/run-units.mjs` **521 条全绿**；三块板七入口快照逐数组比对（tracks/vias/zones/outline/refs/bbox/notes 全同，只剩两处 bug 修正）；`npx tsc --noEmit` 0 |

| 工具统一 `ecad_` 前缀（S276） | 43 个 `stm32_*` 改名，`stm32_ecad_*` 折成 `ecad_*`；codemod 改 38 文件 400 处，`lib/` 由 `npm run build` 重生成 | `node test/run-units.mjs` 356 条；`src` 无 `_TOOL = "stm32_`；README 与注册集合仍双向一致 |
| 工具契约与规则落位（S278） | `tools/ecad.ts` 补 `points`/`unconnected`；`tools/pcb.ts` 补 netgate 的 `hand`、8 处 `output.render` 改两参数、autoroute 规则目录改成板子所在目录并补兄弟 `.kicad_pro` | `node test/run-units.mjs` 356 条全绿；snake-console 实测 krt `openNets=0`，DRC 494→57（0 unconnected） |
| source 直出原理图（S280） | `src/engine/schematic/source.ts`（模型 + 22 条自检 + `sourceToEmitModel`）、`source-pipeline.ts`（gate + 端点对账）、`ecad/pcb/source-board.ts`（模型 → 摆放输入）、`tools/sch-emit.ts`（`ecad_sch_emit`）、`design.ts` 的 source 前置分支与 `designRequiresRuntime`、`ecad_init` 的 source 口径 | `node test/run-units.mjs` 375 条全绿；新增 `source-emit-units` 7 / `source-pipeline-units` 3 / `pcb-source-units` 9；夹具 5 器件 6 网出图后 kicad-cli 网表端点集合与源完全相等；CLI 重跑逐字节一致 |
| 出图用例自带符号夹具（S281） | `test/fixtures/symbols/` 自带 `Device.kicad_sym`（R/C）与 `Connector_Generic.kicad_sym`（Conn_01x04），`source-pipeline-units` 把 `KICAD_SYMBOL_DIR` 指过去、`ECAD_SYMBOL_SUBSET` 指空 | `env -u KICAD_SYMBOL_DIR -u ECAD_SYMBOL_SUBSET node test/source-pipeline-units.test.mjs` 3 条全过（模拟无 KiCad 的 CI）；全量 464 条全绿（撤下 6 个依赖本机 KiCad 的套件后） |
| 测试登记表补齐（S281） | `test/run-units.mjs` 的 `suites` 补登 20 个原理图引擎套件（原先 36/56），`parseCounts` 支持 `pass N / fail M` 反向格式 | `node test/run-units.mjs` → **TOTAL pass=464 fail=0**（原 375 只是登记过的部分；`emit-units` / `emit-pages-units` / `sch-redraw-tool` / `symbol-map-units` / `symbol-library-units` / `vendor-builder-units` 依赖本机 KiCad 库，已撤回待自带夹具） |
| 英文 README 对齐（S282） | `README_EN.md` 重写为与 `README.md` 同一事实：路线 A（`source.project.json` → `ecad_sch_emit` → `ecad_design`）与旧路 B 并列表；工具数 54 → 56（补 `ecad_sch_emit`）；依赖表/配置表/目录树把 tscircuit 标成 legacy | `grep -c 'ecad_'` 两侧同为 56 个名字且 `zh − en = ∅`；`grep -n tscircuit README_EN.md` 每处都是 legacy / optional / shared runtime 语义 |
| 旧路审计对齐（S283） | `docs/tscircuit-audit.md` 顶部加「状态（S283）」块：默认路线不需要 tscircuit、旧路 B 的触发条件、`src/` 残留 45 文件/155 处、衔接改动清单；原「完全由 tscircuit 生成」的结论加时点限定 | `grep -rl tscircuit src \| wc -l` = 45、`grep -rho tscircuit src \| wc -l` = 155；文档内三处旧结论均可读到「S240 时」限定 |
| 事件流认新前缀（S277） | `tool-events.ts` 的 `TOOL_EVENT_PREFIXES`（`ecad_` 与 `stm32_`） | `node test/event-bus-units.test.mjs` 16 条 |
| IPC `no handler` 文案按实测改写（S277） | `ipc-script.ts` 的 `no_board()`：板子开着也报同一句 → 写清「这一版不提供」，不写推断 | `node test/ipc-script-units.test.mjs` 3 条（多一条断言） |
| KiCad 依赖套件用 skip 守卫回归汇总（S284） | `test/fixtures/kicad-host.mjs` 的 `hostKicadSkip`（`ECAD_TEST_NO_KICAD=1` 或本机缺库/缺符号时 skip）；6 个套件重新登记进 `test/run-units.mjs` | `node test/run-units.mjs` → **TOTAL pass=514 fail=0**；`ECAD_TEST_NO_KICAD=1` → 499 pass / 0 fail / skipped 15（sch-redraw 2、symbol-map 8、symbol-library 3、vendor-builder 2） |
| 手写模型补电源标志与未连接标记（S285） | `source.ts` 的 `powerFlags` 与单脚 `noConnect`（`source.power_flag.unknown` / `source.net.no_connect_multi`）；`emit.ts` 的「电源标志」块（只第一页、查 Power output 含 `extends` 继承、端口网挂层次标签）；`design.ts` 的 `netlistAcceptance(handwritten)` 缺件 reject 不回落；`emit-from-source.mjs` 的 `--force` 只删自身产物 | `node test/run-units.mjs` → **TOTAL pass=518 fail=0**（新增 `source-flags-units` 4 条）；demo 图 `kicad-cli sch erc` 41 条（10 error）→ **18 条 0 error**；`source.project.json` 不再被 `--force` 删掉 |
| 分页每页说明文字来自设计意图（S286） | `emit.ts` 的 `englishBlockName` / `wrapBlockNotes` / `EmitPagePlan.notes`：说明取 `blocks[].description`（缺省才用词表），标题左上、说明折 2–6 行落框内，分页不再把 description 置空，框高按行数预留 `noteRoom` | `node test/run-units.mjs` → **TOTAL pass=522 fail=0**（新增 `source-pages-notes` 4 条：每页恰好 2 条 text、词表句不再出现、缺 description 回落、折行边界）；demo 6 页每页 2 条 text，`kicad-cli sch erc` 仍 **0 error / 18 warning** |
| 参考符号子集随包（S287） | `assets/reference-symbols.kicad_sym`（55,410 B）；`symbol-map.ts` 的 `subsetSymbolFile()` 顺序 = env → 随包 → 旧路径；`package.json` files 加 `docs/references` | `node test/symbol-bundled-units.test.mjs` 3 条；`pack-size` 1076.3 KB / 277 文件 / 护栏通过；`pack-smoke` 全过 |
| skill 文档进仓库（S287） | `docs/references/kicad-schematic/`（17 篇 + 分层模板 + README 19 行索引，6 处如实标「未实现」）；`assets/reference/` 模式生成脚本（png 参考图因打包护栏不随包） | README 每行第 3 列指向具体工具；`npm pack` 清单含 `docs/references/README.md` |
| 建板目录整套搬分页图（S288） | `src/engine/ecad/schematic-set.ts` 的 `pickRootSchematic` / `copySchematicSet`；`design.ts` 的 `schOf`/`findSourceSchematic` 与 `tsci.ts` 最近产物扫描统一走它 | `test/pagination-copy-units.test.mjs` 5 条；全量 537 pass；demo `hardware/kicad/` 8 个文件、`kicad-cli sch erc` 0 error / 13 warning |
| 块框落位 + 器件身份 + 词边界折行（S289） | `EmitBlock.origin/size`、`BlockPlan.fixed`、`packBlocks` 碰撞绕行；`SourcePart/EmitPart` 的 `aliases`/`supplierCode` 与 `buildDesignPlan` 的「器件身份」节；`wrapBlockNotes` 不拆 ASCII 词 | `test/source-identity-units.test.mjs` 4 条；全量 537 pass；demo p2 说明 `NRST/BOOT0` 完整 |
| 双实现审计落地（S290） | 新建 `pcb-file.ts`（7 处随手挑文件收敛）、`workspace.ts`；删 tscircuit 构建（`ecad_build`/`tsci.ts`/`import.ts`/`import-circuit.ts`，工具 56→54）；`checks.ts` 旧报告与超时不再沿用；`emit-from-source.mjs` 改薄壳调 `runSourcePipeline`；`frame-metrics.ts`、`sliceSymbolRecord`、`verifyVendored`；`nets.ts` 引脚不再投影到线身 | `npx tsc --noEmit` 0；全量 **521 pass / 0 fail**；demo 6 页重出：验收 8/8、端点对账 93/93、`kicad-cli sch erc` 18 warning / 0 error |

## P3 的四个进门条件：四条已满足（S256）

P2 第一版的板是「摆好 + 赋网 + 板框」，93 unconnected、35 clearance、8 shorting，确实不能替换 tscircuit。S254 把「可制造性」拆成可量化的三条并逐条验证（数字与命令见 `docs/pcb-from-netlist.md`）：

| 条件 | 状态 | 证据 |
| --- | --- | --- |
| 1. 放置考虑封装外形 | 已满足 | `pcbnew-build.py --repack`：copper_edge 30→0、silk_overlap 3→0；shorting 8→4，且源板本身 7 条（t5/t6 封装内部重叠），剩余是封装几何而非摆放 |
| 2. 接上 KRT 布线 | 已满足 | 重排板 `routed 25` 网、`vias 170`、`open 0`、`open_nets []`，107.4 s |
| 3. 子进程环境端到端 | 已满足（S255 接入口，S269 在插件运行时复核） | `design.ts` 新增 `DSH_ECAD_PCB_SOURCE=netlist` 分支：找图 → 导网表 → 建板 → KRT → 填铜；`netlist-board-units` 8 条覆盖参数与解析。插件里 `ecad_design` 真跑：步骤全 OK（构建 9.3 s、ERC 0 错 / 6 警、DRC 0 错 / 2 警、STEP 94 KB、Gerber 22 个），说明宿主进程能起 tscircuit / kicad-cli / python 子进程；agent shell 里的 `spawn EPERM` 只是命令沙箱，不是插件运行时 |
| 4. 与 tscircuit 产物分区等价 | 已满足（S256） | `scripts/pcb-partition.mjs` 比 `hardware/D_NFC.kicad_pcb`（tscircuit 产物）与网表建板：两侧 43 件 / 29 网 / 122 焊盘，`partitionDiff.ok = true` |

还有一步不是条件但必须补：布线器只画 zone 边界不填铜，kicad-cli 会因此报 7 unconnected。新增 `scripts/pcbnew-fill.py` 补填铜后为 0；剩下的 1219 条是没写 `.kicad_dru` 的口径差，而设计流水线本来在布线前写规则（`design.ts:117`）。

## 还缺什么

- **S290 收口（先读这条）**：tscircuit 构建整条已移除（`ecad_build`、`tsci.ts`、`import.ts`、`import-circuit.ts`，工具数 56→54），下面 P3/P4 里「自动回退 tscircuit」「旧路动态导入」等描述是 S261–S269 的历史记录，现状见 `docs/development-notes.md` 第二百八十二节；落位改为网表优先，旧 `circuit.json` 只在 `legacyCircuit: true` 时读。

- **P3 拆分收口（S291 / S292）**：`src/tools/pcb.ts` 4143 行 → 53 行聚合器 + 六个 part，只搬不改（工具名、描述、schema、注册顺序原样）。**C5 已做（S292）**——新建 `src/engine/ecad/pcb/board-model.ts`（一份 `parseSexpr` 读板，导出 pads / tracks / vias / zones / silk / texts / graphics），`scene.ts` 改为它的投影，`diff` / `emc-deep` / `links` / `reference` / `silk` 五个私有正则解析器全部改调，顺带修正焊盘绝对角与丝印旋转，详见 `docs/development-notes.md` 第二百八十四节。**C6 决定不做**——实测全仓 22 处 `EMPTY_*` 各是自己报告类型的完整默认值（字段互不相同），真正重复的只有 `ok` / `error` 两个字段，抽公共 helper 的收益约 22 行、成本是 22 个文件的 diff 噪声。P3 到此收口。

- **P3 默认切换**：已切（S261）——未设置 `DSH_ECAD_PCB_SOURCE` 时按 auto：有原理图走网表，网表建板失败或出现跳过件时自动回退 tscircuit 并记 note；显式 `netlist` 的失败仍报错，不悄悄换路。布局损失已由 S260 解决（43 件位置 worst 0.0000 mm、板框一致、分区 43/29/122 等价）。回滚开关：`DSH_ECAD_PCB_SOURCE=tscircuit`。**S268 修掉一个让 auto 名存实亡的 bug**：`findSourceSchematic` 在 `workspace.root` 上又拼了一层 `hardware`，而 `planEcadWorkspace` 的 `root` 本来就是 `hardware/`——真实布局里永远找不到图，于是每次都悄悄走旧路。S269 起按 `hardware/schematic` → `hardware/` → `kicad/` 找，`node -e` 探针在 demo 上判为 `netlist`；原测试手拼 workspace 恰好掩盖了这处错位，已改成用 `planEcadWorkspace` 造形状。
- **P4 拔依赖**：已做（S258、S259、S262）——`design.ts` 把 `tsci.js` 改成旧路动态导入（走网表路时后端不加载）；`autobuild.ts` 的依赖拦截只看 tscircuit 模式；`runtime.ts` 删除 `npm install` 段，插件不再代装 730 MB 依赖，旧路缺运行时时 `design.ts` 直接给结论而不是跑一次注定失败的构建。三条都有守卫测试。
- **P4 的 `circuit.json` 消费面：能迁的已迁，剩下的已决定弃置**。S265 让 BOM、S267 让放置 / 网表对账 / 简述 / 面板都改成「有 `circuit.json` 先读它，没有就从原理图取数」。剩下三个下游**弃置**（口径同 `docs/tscircuit-detach.md`）：`normalize.ts`（从 `model_step_url` 还原 tscircuit 生成封装名、把官方封装复制进 `hardware/libs/footprints`）——新路的封装名本来就是 `Lib:Name`，没有可还原的东西；`import.ts`（把 KiCad 板改动写回 `hardware/circuit/index.circuit.tsx`）——它的产物是 tscircuit 源文件，旧路不再是事实源；`jlcpcb.ts`（从 `.circuit.tsx` 读 `footprint=jlcpcb:C<编号>` 并把内嵌封装抽成 `libs/footprints/jlcpcb_<编号>.pretty`）——原理图没有立创编号字段，物理上还原不出来。这三条不做，不是待办。另：在线内核（T4/T5 华秋 HQSCH）同样弃置，理由与证据见 `docs/hqsch-probe.md`（本机无该服务，符号已由 KiCad 官方库 + `symbol-map` 覆盖 43 位号 / 15 封装，官方命中 12）。
- **分页按电路模块拆，由 AI 判断（不是器件数阈值）**：`emit` 只在模型带 `pagination` 时按页拆；**不做**「超过 N 个器件自动开」——口径是「一块板里有 stm32 最小系统、电源模块、各功能模块，分页该按模块划、由 AI 判断，不能机械按数量」。真要落地，输入应是模块划分（`design.ts` 的 block 划分 / 原理图的模块框图），不是元件计数。另：端口是**块级过给**的，个别子页会开出本页用不到的端口（根图纸上是一条悬空 pin，不影响网表，读图时会看到）。
- **中间产物与分页命名（S293 已收口）**：`hardware/kicad` 里的候选板（`.norm/.auto/.own`）、布线中间步（`.kicad_pcb.autoroute/`）与 `.bak`，由 `ecad_design` 收尾自动归位到 `.work/` 并写一份 README 指明成品（单独跑用 `ecad_clean`，默认 dry-run）；分页子页按模块命名（`<主器件型号>_<英文模块名>.kicad_sch`、空页 `placeholder_<块名>.kicad_sch`），清理改成读根图 `Sheetfile` 做差集，改名不会留下孤儿页。`.bak` 默认一份不删（唯一不可重现的回滚点）。
- **第 4 条对账**：已做（S256）——`scripts/pcb-partition.mjs` 比的是真板（旧 `D_NFC.kicad_pcb` vs 网表建出的板），43 件 / 29 网 / 122 焊盘完全等价。注意它比的是**分区**不是布局，布线质量另算。
