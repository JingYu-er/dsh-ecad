# 旧实现 / 双实现审计（S290）

> **状态（S290 收尾）**：P0 全部落地（B1 旧报告、B2 七处挑文件、C2 `singleLayer` 死参数、A5 `LEGACY_SUBSET`）；P1 落地 B3 铺铜合一、C4 电源分析合一、A1 CLI 薄壳、A2 设计计划单份写盘；P2 落地 C3 半文件死代码、A6 指纹校验、A7 npm 入口、A8 gate 注释，B4 tscircuit 收口与 C7 网表优先按「删构建 + `legacyCircuit` 开关」执行；**C1 不采纳**（`ecad_pcb_route` 是 KRT 缺失时的唯一降级路径，改为把 autoroute 描述改成实话，即 C8）；C5（七个模块各自解析板子）与 C6（十多份 `EMPTY_*`）留作 P3 拆分时的顺手活。验证见 `docs/development-notes.md` 第二百八十二节。

范围：`src/`（155 个 .ts，2.3 MB）+ `scripts/`（25 个）+ `vendor/`。只读审计，未改代码。
方法：三路并行审计（原理图引擎 / ecad 流水线 / PCB 与工具层），本人按行号复核；错判一条已在文中标注。

## 一句话结论

不是「两套系统并行」，而是四类问题混在一起：① 修法只覆盖一半（`_p1` 认根图修了 `.kicad_sch`，`.kicad_pcb` 一侧还有 7 处 `readdirSync().find()`）；② 同一能力两份实现（铺铜、电源分析、符号切片、设计计划落盘、CLI 与工具入口）；③ 看着有其实不通（弃用工具仍注册、schema 缺参数、指纹表没人校验、自述兜底其实硬失败）；④ 纯死代码（整文件零引用、半文件零引用、脚本无入口）。

## A. 原理图引擎

| 编号 | 证据（文件:行） | 性质 | 影响 | 建议 | 量 |
|---|---|---|---|---|---|
| A1 | `scripts/emit-from-source.mjs:112-176` 直接 `readSourceProject → sourceToEmitModel → emitSchematic` 并判 `ok:true`；`src/engine/schematic/source-pipeline.ts:117-216` 同前半段 **+ gate + parity** 才判 ok；`README.md:71` 推荐 CLI | 双入口 | 走 CLI 出的图不过 8 条验收、不做端点对账，测试还只锁 CLI（`test/source-emit-units.test.mjs:26`） | CLI 改薄壳调 `runSourcePipeline` | S |
| A2 | `emit.ts:734-740`（单页）与 `:1185-1187`（分页）各写一遍 design-plan 路径/生成/写盘；`reuseDesignPlan` 防御只在单页（`:738`） | 局部复制 | 分页版无条件重写计划，单页的复用防御在分页路径失效 | 抽 `prepareDesignPlan()` | S |
| A3 | `emit.ts:317-321`（`NOTE_LINE_HEIGHT 2.54` / `NOTE_FRAME_ROOM 7.62` / `NOTE_TITLE_OFFSET 3.81`，注释称「与 vendor 的 frame-style.json 一致」）vs `vendor/huaqiu-schematic-builder/frame-style.json` 的 `titleOffset: 3.81`；`pages.ts:68/70` 另有一份同值 | 常量手抄 | vendor 改模板后这边不动 → 说明压器件或出框，无测试能发现 | 从 `frame-style.json` 读或集中一处并加断言 | M |
| A4 | `emit.ts:669 sliceSymbolBody`（纯正则边界，不复核）vs `symbol-library.ts:97 sliceRecord`（`parseSexpr` 复核，注释声明「不是第二个解析器」） | 双实现 | 切错 → 电源网判成无人驱动 → 多挂 PWR_FLAG → ERC `pin_to_pin`（S285 踩过） | 删 emit 那份，复用 symbol-library | S |
| A5 | `symbol-map.ts:43,99` `LEGACY_SUBSET = "D:/Admin/Desktop/ecad改进/…"` | 旧路径残留 | 别机静默跳过 → 同一 source 出图不一样 | 删两行（随包分支已是主路径） | S |
| A6 | `upstream.ts:16 VENDORED_FILES` 指纹表全仓只有定义、无校验调用（S288 我更新过它的 sha256，却没有任何代码读） | 死代码 | 给人「vendor 已锁定」的错觉，实际被换无人发现 | 在 `loadUpstreamBuilder` 里真校验，或删表只留 PROVENANCE | S |
| A7 | `scripts/` 8 个原理图脚本（emit-from-source / emit-d-nfc / emit-paged / emit-spike / emit-symbols / netlist-baseline / netlist-parity / pages-check）无 npm 入口；`emit-spike.mjs:5,15,16` 硬编码 `C:/Users/Admin/.dsh/...` 与 `D:/app/KiCad/10.0` | 遗留脚本 | 全部 import `../lib/`，改 `src/` 不 build 就跑的是旧实现 | 删 spike/symbols/d-nfc；parity/pages-check 补 npm script | M |
| A8 | `gate.ts:4` 注释「判据来源：03-验收检查.ps1」，全仓无该文件 | 文档级残留 | 8 条判据的原始定义无法核对 | 判据文本落 docs 或 gate.ts 顶部 | S |

## B. ECAD 流水线与检查

| 编号 | 证据（文件:行） | 性质 | 影响 | 建议 | 量 |
|---|---|---|---|---|---|
| B1 | `checks.ts:171-173` 定 `checks/<command>.json`，运行前**不删**；`:198` 只要文件在就读；`:244` 仅 `spawnError` 早退（`timedOut` 不算） | 旧结果复用 | 超时/未写出时把上一轮报告当本次结论。demo 实例：`hardware/kicad/checks/erc.json` 03:43:41 早于当前图 03:47，`ecad_check` 报 20 error 而 `kicad-cli` 报 0 | 跑前 `rmSync(reportPath)`，或按 `timedOut` 判「报告未刷新」 | S |
| B2 | `design.ts:63-66 pcbOf`、`tsci.ts:247`、`normalize.ts:241`、`dfm.ts:100`、`rules.ts:66/104`、`impedance.ts:123` 全是 `readdirSync().find(endsWith(".kicad_pcb"|".kicad_pro"))` | 旧写法残留 | 目录里有 `.norm.auto` / `.own` / `.bak` 中间物时可能当选成品板 | 把 `tsci.ts:341-351 isRouterWorkingPath` 提成共享函数，7 处统一 | S |
| B3 | 两个 `fillZones`：`netlist-board.ts:194`（跑 `pcbnew-fill.py`，exitCode 0 即 ok，不报 zones）vs `zone-fill.ts:75`（返回 `zones/filled/notes`）；`design.ts:419` 用前者，`fabrication.ts:130`/`web-api.ts:2466`/`pcb.ts:690` 用后者 | 双实现 | design 那条铺铜没填上也报成功，且拿不到 zones 做判据（S254 的假未连接就是这么来的） | 删前者，design 改调 zone-fill | S |
| B4 | tscircuit 旧路入口仍开放：`design.ts:283-296` 懒加载 `runTsciBuild` 兜底、`tsci.ts:80-101` 的 `initEcadWorkspace` 仍写 `devDependencies.tscircuit`、`import.ts` 把 KiCad 板反写成 `index.circuit.tsx`（仅 `tools/import-circuit.ts` 用） | 双流水线 | design 的判据化兜底有理由（不交付缺件板），但工具面仍能走进「插件不依赖 tscircuit」的反面 | 保留 design 兜底；`ecad_init` 写骨架改显式开关；`ecad_sch_import` 标注仅 tscircuit 工程 | M |
| B5 | `design.ts:91-103 embeddedCandidates` 把目录里所有 `.kicad_pcb` 当「旧板库」 | 兜底链 | 会从布线中间产物克隆封装 → 缺件判定与封装来源不可信 | 复用 B2 的排除表，并在 notes 里写明用了哪块旧板 | S |
| B6 | `tsci.ts:26-27 ECAD_DIRS / EcadDirName` 全仓零引用 | 死代码 | 误导读者以为目录集中配置 | 删或降为非导出 | S |

## C. PCB 与工具层

| 编号 | 证据（文件:行） | 性质 | 影响 | 建议 | 量 |
|---|---|---|---|---|---|
| C1 | `pcb.ts:403-530` 注册 `ecad_pcb_route`，描述自认「已被 autoroute 取代，保留用于对照与无引擎时的兜底」；`README.md:113`/`README_EN.md:113` 同口径；它是 `route.ts`+`router.ts`+`route-opt.ts`（约 37 KB）的唯一消费者 | 弃用工具仍对外 | 模型可能选中它，产出一条不 DRC、不铺铜、不铺平面的板 | 从工具表摘除，链路若要留则下沉为 autoroute 内部回退；同步 README 与 `test/tool-contract-units.test.mjs:60` | M |
| C2 | `pcb.ts:407-418` 参数 schema `additionalProperties:false` 无 `singleLayer`，但 `:448` 类型与 `:479` 读它 | 死参数 | 单层布线根本不可达 | 连分支一起删 | S |
| C3 | `pcb/source-board.ts` 整文件 0 引用；`route.ts:31 buildRouteScript` / `:183 parseRouteOutput` 0 引用；`ortho.ts:427 applyOrthogonalize` / `:536 readOrthogonalize`、`power-spec.ts:291 readPower` 0 调用 | 死代码 | 误以为存在第三条落位入口 / 双脚本链 | 删 | S |
| C4 | `pcb.ts:1677 analyzePowerBudget`（`power.ts:143`）与 `:1684 analyzePower`（`power-spec.ts:193`，注释自标 coarse）同时进 `ecad_pcb_power`；`web-api.ts:1541-1543` 也是两套 | 双实现 | 两种口径混在一份报告里，coarse 数字可能误导预算 | 收敛到 `analyzePowerBudget`，coarse 删除或标 fallback | M |
| C5 | `scene.ts:428/601 readPcbScene` 被 6 个模块复用，但 `bus.ts`、`diff.ts`、`silk.ts`、`links.ts`、`gerber.ts`、`mech.ts`、`power.ts` 各自 `readFileSync`+正则再解析 | 重复解析器（7 份） | 同块板两种解析结果，边角语法漏记/误判 | 统一到 `readPcbScene`（逐个回归数字） | L |
| C6 | `EMPTY_BUS / EMPTY_CANDIDATES / EMPTY_ESCAPE / EMPTY_LAYERS / EMPTY_ORTHO / EMPTY_POWER / EMPTY_REFERENCE / EMPTY_ROUTING / EMPTY_SILK / EMPTY_WIDEN / EMPTY_GLB …` 十余份各写一遍 | 重复契约 | 加字段要改 N 处 | 抽公共 EMPTY 构造 | S |
| C7 | `pcb.ts:288` 注释「有 circuit.json 走旧路」+ `:305 planFromSources({circuitJsonText, netlistText})` | 旧源优先 | 过期 tscircuit 产物可能压过新原理图网表 | 以原理图网表为唯一事实源，circuit.json 走显式 flag | M |
| C8 | `pcb.ts:575-577` `if (!status.ok) return error`，而描述承诺「无引擎时兜底」 | 兜底链断裂 | KRT 缺失即硬失败，描述误导 | 真做降级，或删掉「兜底」措辞 | S |

## 误判更正（审计中被我复核推翻的）

- `netlistAcceptance` 「0 测试」不成立：`test/netlist-board-units.test.mjs:103-107` 与 `test/source-flags-units.test.mjs:120-124` 都覆盖了 accept/fallback/reject。

## 不动（避免误伤）

- `pickBoard` / `newestFile`（`pcb.ts:120/137`）的三级回退是良性设计，不合并。
- `deliver.ts`（复核 zip）与 `package.ts`（生成 zip）是互补能力，不是重复。
- `model.ts` / `nets.ts` / `kicad-sch.ts` 是分层（读→建网→模型），不是两套读取。
- `emitPaged` 页体复用 `emitSchematic`，只重复了 A2 那几行前缀。

## 修改计划（建议分四批）

**P0 正确性（S×4，一批做完）**：B1 旧报告复用、B2 七处挑板子、C2 死参数、A5 作者机路径。
验收：新增/扩充单测（旧报告不参与、`.auto/.own` 板被排除、schema 与执行参数一致）；demo 复跑 `ecad_check`，其 ERC 数字必须与 `kicad-cli sch erc` 一致。

**P1 收敛单一实现（M×3）**：B3 铺铜只留 zone-fill；C4 电源只留 analyzePowerBudget；A1 CLI 改调 `runSourcePipeline`；A2 设计计划抽单实现。
验收：537+ 全绿；demo 出图后 gate/parity 通过；`ecad_pcb_power` 输出字段变更同步 README。

**P2 清账（S/M，纯减法为主）**：C1 摘除 `ecad_pcb_route`、C3 死文件/死导出、B6、A6（校验或删表）、A7 脚本归位、C6 EMPTY、A8 判据文本。
验收：`test/tool-contract-units.test.mjs` 工具数下降；`npx tsc --noEmit`；`pack-size` 仍过。

**P3 结构（L，单独一轮）**：C5 七个解析器统一到 `readPcbScene`；`tools/pcb.ts` 4208 行按 route/analyze/artifact 拆文件。
验收：所有只读体检在 demo 板上数字不变（或逐条解释差异）。

**待你决定的两项（涉及产品语义）**：B4 tscircuit 入口是否收口；C7 落位是否改成「原理图网表唯一事实源」。