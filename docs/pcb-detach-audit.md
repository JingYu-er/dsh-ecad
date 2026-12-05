# PCB 侧脱离 tscircuit 的可行性审计

审计对象：`dsh-ecad`（cwd `D:/JingYu/Desktop/c8t6_vscode_test/demo`）。范围：`src/engine/ecad/`、`src/engine/ecad/pcb/`、`src/engine/schematic/`、`src/tools/`。只读审计，未修改任何代码。

## 结论摘要

1. PCB 侧的 tscircuit 硬依赖只有三处：`tsci.ts:172 runTsciBuild` 的 bun + `node_modules/tscircuit/cli.mjs:202` 构建链、`pcb/netlist.ts:99 readCircuitNetlist` 读 `circuit.json`、`normalize.ts:238 normalizeKicadProject` 读 `cad_component.model_step_url`；其余 40+ 个 PCB 能力只吃 `.kicad_pcb` 文本或 `kicad-cli`。
2. 真正难摘的不是「网表」，而是 circuit-json 独有的三样：`pcb_component.width/height`（`netlist.ts:24-26`）、`pcb_courtyard_rect`（`netlist.ts:124`）、以及**按端口出现顺序数出来的引脚号**（`netlist.ts:166-183`）；`pcb_trace` / `pcb_smtpad` 全仓 0 命中，说明本仓库从不读 tscircuit 的布线结果。
3. `CircuitModel`（`netlist.ts:51`）已经是一层中性抽象，placement / power / place 只吃它；把它的**来源**从 `circuit.json` 换成「`kicad-cli` 网表 + `.kicad_pcb` 焊盘」即可，不需要动这层模型。
4. 后处理组（krt 布线、dfm、checks/DRC、emc、stackup、gerber、mech、pos、silk、routing、reference、ipc、`stm32_pcb_place` 等）只要有人产出 `.kicad_pcb` 就全部可用，是脱钩的基础盘（第 3 节）。
5. 建议 4 阶段：先加「网表来源可切换」的最小增量（不改构建）→ 并行新增 `buildPcbFromNetlist` → 切默认并保留 legacy 开关 → 删 tscircuit 运行时与反向桥（第 5 节）。

## 1. PCB 相关模块里必须有 tscircuit 的位置

判定口径：把「tscircuit 依赖」分成四种形态——**进程**（spawn bun/tsci）、**包**（npm 装 tscircuit）、**数据**（读 `circuit.json` / circuit-json 类型）、**产物**（依赖 tscircuit 生成的 `.kicad_pcb` / `.circuit.tsx`）。产物依赖不属于硬依赖（换个生成器即可），前三种才是。

| 层 | 入口（文件:行） | 依赖形态 | 代码证据 |
| --- | --- | --- | --- |
| 构建总线 | `runTsciBuild` `src/engine/ecad/tsci.ts:172` | 进程 | `:191` 要求 `toolchain.bun`；`:195-200` 要求 `circuit/node_modules/tscircuit/cli.mjs` 存在，否则报「tscircuit 未安装」；`:202` `argv=[bun, cli, build]`；`:216-223` `runCapture(cwd=circuitDir)` |
| 构建后处理挂载 | `tsci.ts:225-276` | 数据 + 产物 | `:230` `normalizeKicadProject(found.kicadDir, readFileSync(found.circuitJson))`；`:241-250` 读 `.kicad_pcb` → `materializeBoardLibraries` → 回写；`:251` `vendorJlcpcbFootprints`；`:260-276` 重放 `circuit/schematic-edits.json` |
| 运行时安装 | `ensureEcadRuntime` `src/engine/ecad/runtime.ts:102` | 包 | `:20` `RUNTIME_PACKAGES=[tscircuit,typescript]`；`:109-114` 未装时报「tscircuit 运行时还没安装」；`:125-132` `npm install ... tscircuit typescript`（15 分钟超时） |
| 工程联接 | `ensureProjectRuntime` `runtime.ts:253`（`linkRuntimeIntoProject` `:170`） | 文件系统 | 把共享运行时的 `node_modules` 链进工程，供 bun 解析 tscircuit |
| 自动构建编排 | `runAutoBuild` `src/engine/ecad/autobuild.ts:180`（`decideAutoBuild:140`、`circuitDirty:111`） | 编排 | 脏判定按 `hardware/circuit/**` 的 mtime，最终调用 `runEcadDesign` |
| 设计流水线 | `runEcadDesign` `src/engine/ecad/design.ts:66` | 编排 | `:93` `runTsciBuild(...)`；`:98` `precheck.blockers.length>0 ? {routingDisabled:true} : {}`；`:107-108` `pcbOf/schOf(kicadDir)`；`:117` `writeDru`；`:121-131` `mergeCoincidentPads`；`:133-143` `exportEmbeddedLibraries` |
| 构建工具入口 | `src/tools/ecad.ts:306-355` | 编排 | `:308` `ensureProjectRuntime`；`:320-326` `listCircuitEntries` + `precheckFootprints` + `routingDisabled`；`:327` `runTsciBuild`；`:339-354` `mergeCoincidentPads` 回写 `.kicad_pcb` |
| 网表读取 | `readCircuitNetlist` `src/engine/ecad/pcb/netlist.ts:99` | 数据 | `:107` `circuit.json` 顶层非数组即报错；`:120-137` 只认 `pcb_component` / `source_component` / `cad_component` / `pcb_board` / `pcb_courtyard_rect` / `pcb_port` / `source_trace` |
| 封装名归一化 | `readCanonicalFootprints` `src/engine/ecad/normalize.ts:39`、`normalizeKicadProject` `:238` | 数据 | `:55` 读 `source_component.name`；`:60-67` 读 `cad_component.model_step_url ?? model_wrl_url` 解析 `kicad-mod-cache.tscircuit.com/<ver>/<lib>/<name>.step`；`:139-149` 把 `tscircuit:` 前缀换成 `lib:name` |
| 封装预检 | `precheckFootprints`（调用点 `design.ts:81`、`src/tools/ecad.ts:322`） | 产物 | 读 `*.circuit.tsx` 源码判断封装可用性；函数本体在 `padprecheck.ts`（行号本轮未逐行确认） |
| 面板镜像 | `src/engine/ecad/web-api.ts:1353/1359/2396/2405/2432` | 同上各层 | 分别镜像 `readCircuitNetlist` / `analyzePowerBudget` / `exportEmbeddedLibraries` / `runTsciBuild` / `checkDfm` |
| 反向吸收（弱） | `absorbFromKicad` `src/engine/ecad/import.ts:364` | 产物 + 数据（可选） | `:370` `readImportState(boardFile)` 真正读的是 `.kicad_pcb`；`:383-391` 的 `circuit.json` 只用于「与上次构建比」的 diff（`diffImport:330` 读 `source_component.name` / `source_net.name`），文件缺失也能跑 |
| 反向桥工具 | `stm32_sch_import` `src/tools/import-circuit.ts:98`（`SCH_IMPORT_TOOL:16`） | 产物 | `:132-133` `findLatestKicadBuild`；`:138` `circuitJsonFile=join(dirname(boardFile),..,circuit.json)`；`:139-144` `absorbFromKicad` |

结论（代码证据）：真正**必须**有 tscircuit 的是「构建总线 + 运行时安装 + 网表读取 + 封装名归一化」四处；它们集中在 6 个文件：`tsci.ts`、`runtime.ts`、`autobuild.ts`、`design.ts`、`pcb/netlist.ts`、`normalize.ts`，外加两个工具入口（`tools/ecad.ts` 的构建/设计工具、`tools/import-circuit.ts`）。

## 2. 只读网表的点 vs 依赖 circuit-json 结构的点

### 2.1 只读「元件 / 网络 / 封装清单」的（可摘）

| 消费点 | 文件:行 | 它实际要的字段 | 归类 |
| --- | --- | --- | --- |
| `planPlacement` | `src/engine/ecad/pcb/placement.ts:118` | `part.ref/kind/width/height/courtyardWidth/courtyardHeight`（`:51`、`:89`、`:133`）、`model.nets`（`:75`）、`model.board.width/height`（`:121`） | 网表 + 元件尺寸 |
| `analyzePowerBudget` | `src/engine/ecad/pcb/power.ts:143` | `CircuitModel` 是 **type-only** import（`:12`）；内部只用 `model.nets`（`:75`）与 `board`（`:121`），几何全从 `pcbText` 取 | 网表 + 板文本 |
| `readNetTrackWidths` | `power.ts:101` | 纯 `.kicad_pcb` 文本 | 无网表 |
| `checkDfm` / `readBoardFacts` | `src/engine/ecad/dfm.ts:329` / `:166` | 纯 `.kicad_pcb` 文本（`dfm.ts:12-14` 只 import `node:fs`、`node:path`、`./pcb/fab-tier.js`） | 无网表 |
| `runKrtAutoroute` / `runKrtConnectedCheck` | `src/engine/ecad/pcb/krt.ts:276` / `:314` | 只要两个**文件路径**（`inputPcb`/`outputPcb`，`:261-269`） | 无网表 |
| `exportEmbeddedLibraries` | `src/engine/ecad/libs.ts:264`（`scanPcbFootprints:85`、`scanSchSymbols:125`） | `.kicad_pcb` / `.kicad_sch` 文本 | 无网表 |
| `diffImport` | `import.ts:330` | `circuit.json` 的 `source_component.name/value`、`source_net.name`，只用于新增/删除/改值的统计 | circuit-json（但可降级为空） |

`CircuitModel` 全貌（`netlist.ts:51-58`）：`board{width,height}` + `parts[]{ref,kind,width,height,courtyardWidth,courtyardHeight,layer,pinCount,jlcpcb,footprint}`（`:20-37`）+ `nets[]{name,pins[]{ref,number}}`（`:46-49`）。这是一份**与生产工具无关的中间模型**，除了尺寸与引脚号两处，其余都能由 KiCad 网表直接给出。

### 2.2 依赖 circuit-json 特有结构的（真难点）

| 结构 | 出现位置 | 能否替换 | 替代来源 |
| --- | --- | --- | --- |
| `pcb_component.width/height` | `netlist.ts:24-26`（注释明写「取自 pcb_component.width/height」） | 能 | 封装库几何，或从 `.kicad_pcb` 焊盘包络反推 |
| `pcb_courtyard_rect` | `netlist.ts:124`（全仓仅此 + 测试 + 文档） | 能（会退化） | 封装库 courtyard；缺失时 `netlist.ts:27-29` 已回退到 width/height |
| `pcb_port` 顺序 → 引脚号 | `netlist.ts:166-183`：按端口出现顺序 `pinCount+1` 编号 | **必须重写** | `.kicad_pcb` 里 `footprint` 的 `pad` 号 + pad 相对坐标（`schematic/pcb.ts:82` 已在解析 pad） |
| `source_trace.connected_source_port_ids` | `netlist.ts:132-137` 建 `netByPort` | 能 | KiCad 网表 net → pins |
| `source_component.name/value` | `netlist.ts:141-164`、`normalize.ts:55` | 能 | 网表里的 ref / value |
| `cad_component.model_step_url` | `normalize.ts:60-67`；注释 `:33-38` 明说「只有用 `footprint=kicad:Lib/FP` 时才有这个地址，用 tscircuit 自生成封装时没有」 | **难**（无等价物） | 自建「封装名 → 库:封装」映射表，或沿用立创封装固化产物 |
| `routingDisabled` / `placementDrcChecksDisabled` | `tsci.ts:207-214`（`--routing-disabled` + `--ignore-placement-drc`）、`design.ts:98`、`src/tools/ecad.ts:326`；`placementDrcChecksDisabled` 仅 `docs/development-notes.md:1`（代码里没有） | 不需替换 | 这是 tsci CLI 的开关；新链路自己落焊盘就不存在「同坐标焊盘导致布线器拒跑」的问题 |
| `pcb_trace` / `pcb_smtpad` | **全仓 0 命中** | — | 本仓库从不消费 tscircuit 的布线/焊盘几何 |

一句话：**难的不是「网表」，是「元件几何 + 真实引脚号 + 封装名归一化」这三件附属信息**。前两件能从 `.kicad_pcb` 自身拿回来（`schematic/pcb.ts:72 parsePcbText` 已在做），第三件需要一张映射表或一次库固化。

## 3. 对 tscircuit 产物做后处理的能力（脱钩基础盘）

这一组只要求「存在一个 `.kicad_pcb`」，与谁生成无关。统计：`src/tools/pcb.ts` 共 4143 行，`findLatestKicadBuild|pickBoard` 出现 26 次、`.kicad_pcb` 字面量 43 次，而读 `circuit.json` 只有 2 处（`:273`、`:1615`）。

| 能力 | 入口 | 只读输入 | 证据 |
| --- | --- | --- | --- |
| krt 自动布线 / 连通性 | `krt.ts:276` / `:314` | `.kicad_pcb` 路径 | `:277` `argv=[python, autoroute.py, inputPcb, outputPcb]` |
| 自研布线脚本 + 铺铜 | `pcb/route.ts:31` / `:137` / `:183` | 板文本 → 生成 pcbnew python | 文件无 import，纯脚本生成 |
| DFM / 设计规则 | `dfm.ts:59` `fabRulesForLayers`、`:69` `druRulesForLayers`、`:75` `renderDru`、`:98` `writeDru`、`:284` `estimateCost`、`:329` `checkDfm` | 板文本 | `dfm.ts:12-14` 只依赖 `fs/path/fab-tier` |
| ERC / DRC / STEP | `checks.ts:140` / `:149` / `:296` | `kicad-cli` | `checks.ts:9-15` |
| 导库 | `libs.ts:85` / `:125` / `:225` / `:264` | 板/图文本 | — |
| 焊盘合并 | `mergeCoincidentPads`（`padmerge.ts`；调用 `design.ts:121-131`、`src/tools/ecad.ts:339-354`） | 板文本 | 注释说明 tscircuit 的 footprint 不生成 port（`src/tools/ecad.ts:339`） |
| `stm32_pcb_place` 落位 | `src/tools/pcb.ts:260-299` | 板文本 + 可选网表 | `:271-273` 读 `circuit.json`；`:276-277` `pickBoard`；`:294` 先 `.bak`；`:295-298` 写临时 py 调 pcbnew |
| `stm32_power` 电流预算 | `src/tools/pcb.ts:1595-1632` | 板文本（网表可选） | `:1603-1607` `findLatestKicadBuild`；`:1611-1619` 网表存在才读，失败置 null；`:1625` `analyzePowerBudget` |
| EMC / 叠层 / 阻抗 / Gerber / 结构 / 坐标 / 丝印 / 走线风格 / 参考面 / 总线 / diff / 候选比较 / 逃逸 / 加宽 / 换封装 / IPC / 分层 SVG / 3D | `pcb/emc.ts`、`pcb/emc-deep.ts`、`pcb/stackup.ts`、`pcb/impedance.ts`、`pcb/gerber.ts`、`pcb/mech.ts`、`pcb/pos.ts`、`pcb/silk.ts`、`pcb/routing.ts`、`pcb/reference.ts`、`pcb/bus.ts`、`pcb/diff.ts`、`pcb/candidates.ts`、`pcb/escape.ts`、`pcb/widen.ts`、`pcb/swap.ts`、`pcb/ipc.ts`、`pcb/layers.ts`、`pcb/pcb-3d.ts`、`pcb/pcb-svg.ts`、`pcb/render3d.ts` | `.kicad_pcb` 或 `kicad-cli` | 该目录 46 个文件中，只有 `netlist.ts`、`placement.ts`、`power.ts` 涉及 `CircuitModel` |
| 板 ↔ 图对账 | `src/engine/schematic/pcb.ts:104` `readPcb`、`:134` `crossCheckPcb` | 板文本 + 原理图模型 | 独立于 tscircuit，可作为 netgate 基础 |

## 4. 四类清单（改成「.kicad_sch → kicad-cli 网表 → 自写 .kicad_pcb」之后）

### 4.1 原样复用（签名与实现都不动）

| 函数 / 模块 | 文件:行 | 理由 |
| --- | --- | --- |
| `runKrtAutoroute`、`runKrtConnectedCheck` | `pcb/krt.ts:276`、`:314` | 只吃路径 |
| `buildRouteScript`、`appendGroundZone`、`parseRouteOutput` | `pcb/route.ts:31`、`:137`、`:183` | 纯脚本生成 |
| `writeDru`、`checkDfm`、`readBoardFacts`、`readBoardBox`、`fabRulesForLayers`、`druRulesForLayers` | `dfm.ts:98`、`:329`、`:166`、`:224`、`:59`、`:69` | 纯文本解析 |
| `runErc`、`runDrc`、`exportStep`、`findUnnamedNets` | `checks.ts:140`、`:149`、`:296`、`:355` | `kicad-cli` 封装 |
| `scanPcbFootprints`、`scanSchSymbols`、`upsertLibEntries`、`exportEmbeddedLibraries` | `libs.ts:85`、`:125`、`:225`、`:264` | 板/图文本 |
| `mergeCoincidentPads` | `padmerge.ts` | 板文本 |
| `planPlacement` | `pcb/placement.ts:118` | 只吃 `CircuitModel` 的几何字段 |
| `readNetTrackWidths`、`analyzePowerBudget` | `pcb/power.ts:101`、`:143` | 板文本 + 可选 `CircuitModel` |
| 全部「只读板文件」的体检/导出（第 3 节表格后 14 项） | `pcb/*.ts` | 不涉及网表 |
| `parsePcbText`、`readPcb`、`crossCheckPcb` | `schematic/pcb.ts:72`、`:104`、`:134` | 已在解析 `.kicad_pcb` |
| `scanPcbFootprints` 之外的分层/场景工具（`scene.ts`、`layers.ts`、`apply.ts`） | `pcb/scene.ts`、`pcb/layers.ts`、`pcb/apply.ts:7` | `apply.ts` 只 type-only import `PlacementPlan` |

### 4.2 改签名（保住实现，换输入来源）

| 函数 | 文件:行 | 改成什么 |
| --- | --- | --- |
| `readCircuitNetlist` | `pcb/netlist.ts:99` | 改成 `readNetlist(input: { circuitJson?: string; kicadNetlist?: string; pcbText?: string })`，或拆出 `readNetlistFromKicad` 并保留旧函数为 legacy；输出仍是 `CircuitModel` |
| `planPlacement` | `pcb/placement.ts:118` | 签名不变，但输入模型里 `courtyardWidth/Height` 允许为 0（改由封装库填） |
| `analyzePowerBudget` | `pcb/power.ts:143` | `model` 参数已可选（`src/tools/pcb.ts:1611-1619` 已按「没有就传 null」调用），保持 |
| `diffImport` | `import.ts:330` | 第二参数从 `circuitJsonText` 改成「上次网表快照文本」（同一份解析逻辑） |
| `runEcadDesign` | `design.ts:66` | 仍是流水线编排，第 2 步 `:93 runTsciBuild` 换成 `buildPcbFromNetlist`，其余步骤（`:107-159`）不动 |
| `findLatestKicadBuild`、`planEcadWorkspace`、`pcbOf`、`schOf` | `tsci.ts:392`、`:44`、`design.ts:107-108` | 目录约定不必变，但 `findKicadProject`（`tsci.ts:150-157`）要接受「没有 `circuit.json` 也算成功」 |
| `exportEmbeddedLibraries` 的 workspace 参数 | `libs.ts:264` | 目前 type-only 依赖 `EcadWorkspace`（`libs.ts:15`），换成最小 `{ libsDir }` |
| `stm32_pcb_place`、`stm32_power` 的网表获取段 | `src/tools/pcb.ts:271-273`、`:1611-1619` | 由「找 `circuit.json`」改为「网表优先、板文件兜底」 |

### 4.3 重写

| 目标 | 现有 | 文件:行 | 重写要点 |
| --- | --- | --- | --- |
| PCB 构建入口 | `runTsciBuild` | `tsci.ts:172` | 新 `buildPcbFromNetlist`：`kicad-cli sch export netlist` → 读网表 → 用 pcbnew 官方 python 一次性落 footprint（库 + 立创缓存）+ 分配网络 + 建板框 → 写 `.kicad_pcb` |
| 运行时安装 | `ensureEcadRuntime` | `runtime.ts:102` | 换成为「`kicad-cli` + pcbnew python」探测（`toolchain.ts` 已有同类能力），不再 `npm install tscircuit` |
| 封装名归一化 | `readCanonicalFootprints` + `normalizeKicadProject` | `normalize.ts:39`、`:238` | 没有 `cad_component.model_step_url` 后改成「封装库表 + 立创封装固化结果」驱动的 `tscircuit:` → `lib:name` 映射；否则 `:139-149` 的替换逻辑无处取数据 |
| 引脚号与引脚坐标 | `netlist.ts:166-183` + `:141-164` | 同左 | 改为从 `.kicad_pcb` 的 `pad` 读**真实 pad 号**与相对坐标（`schematic/pcb.ts:82` 有现成解析） |
| 元件几何 | `netlist.ts:124`、`:24-26` | 同左 | 从封装库（`.kicad_mod`）读 body/courtyard 尺寸；读不到再退回焊盘包络 |
| 自动构建判定 | `circuitDirty` / `decideAutoBuild` / `runAutoBuild` | `autobuild.ts:111`、`:140`、`:180` | 脏源从 `hardware/circuit/**` 换成 `hardware/schematic/**`（`.kicad_sch`）+ 网表 |
| 构建工具入口 | `stm32_ecad_build` execute | `src/tools/ecad.ts:306-355` | 步骤换成「网表 → 建板 → 合并焊盘 → 导库」；`:339-354` 的焊盘合并**保留**（注释说明原因仍成立） |
| 封装预检 | `precheckFootprints` | `padprecheck.ts`（调用 `design.ts:81`、`src/tools/ecad.ts:322`） | 从「读 `.circuit.tsx` 源码」改成「读网表里的 footprint 名 + 封装库是否存在」 |

### 4.4 删除（或降级为 legacy 只读）

| 目标 | 文件:行 | 处理 |
| --- | --- | --- |
| `RUNTIME_PACKAGES` 与安装分支 | `runtime.ts:20`、`:102-155` | 删（或留 `DSH_ECAD_TSCI=1` 时才走） |
| husk `bun` / `tscircuit/cli.mjs` 检查 | `tsci.ts:191-202` | 删 |
| `stm32_sch_import` 反向桥 | `src/tools/import-circuit.ts:98`（全家）、`import.ts:298-411` | 删：`.circuit.tsx` 不再存在时，`renderCircuitSource:298` 与 `absorbFromKicad:364` 无意义 |
| `diffImport` 的 circuit-json 分支 | `import.ts:330-346` | 随反向桥一起删，或改成比对网表快照 |
| `routingDisabled` / `--ignore-placement-drc` 分支 | `tsci.ts:207-214`、`design.ts:98`、`src/tools/ecad.ts:326` | 删：新链路不调 tscircuit 布线器 |
| `circuit.json` 缺席即报错的文案 | `src/tools/pcb.ts:272`、`:1616`、`src/tools/import-circuit.ts:135` | 改文案 + 兜底 |
| 面板镜像端点 | `web-api.ts:1353/1359/2396/2405/2432` | 随上层一起改，不单独删 |
| `pcb/hand-sync.ts` | `pcb/hand-sync.ts`（7 处 tsci 命中） | **需复核**：疑似处理 tscircuit 产物与手工改动的同步；若只服务反向桥则删 |

### 4.5 新链路的三个缺口（推断，需实测确认）

1. **封装覆盖**：新链路要求每个元件的 footprint 名都能在 `hardware/libs` 或立创缓存里解析到 `.kicad_mod`；现有 `libs.ts:85` 的扫描是从**已有板子**倒推的，新链路第一块板可能没有可倒推的库。
2. **叠层与板框**：tscirtcuit 会输出板框与默认叠层；自写 `.kicad_pcb` 需自己给 `general/layers/setup/gr_rect`，否则第 3 节的 DRC/EMC/叠层体检会因缺少叠层定义回退到「2 层 1.6mm」假设（`stackup.ts` 的现状行为）。
3. **`tscircuit:` 前缀封装名**：`normalize.ts:139-149` 现在依赖 circuit.json 才能替换；一旦断供，没映射的封装会带着 `tscircuit:` 前缀进入 KiCad，DRC 与导库都会失败。

## 5. 分阶段落地

| 阶段 | 一句话目标 | 涉及文件 | 风险 |
| --- | --- | --- | --- |
| P1（最小增量，不破坏现有构建） | 新增「从 `.kicad_pcb` 读网表」的兜底入口，`circuit.json` 存在时仍走老路 | `src/engine/ecad/pcb/netlist.ts`（新增 `readNetlistFromPcb`，复用 `schematic/pcb.ts:72 parsePcbText` 的解析）、`src/tools/pcb.ts:271-273`、`:1611-1619` | 引脚号语义变化：老路按端口顺序计数（`netlist.ts:166-183`），新路用真 pad 号 → `planPlacement` 的分区投票可能变；用「有 circuit.json 走老路」把影响关在开关后 |
| P2（并行新增，不改默认） | 写出 `buildPcbFromNetlist`：`kicad-cli sch export netlist` + pcbnew python 落封装/网络/板框，先只供测试命令调用 | 新 `src/engine/ecad/pcb/build-from-netlist.ts`、`tsci.ts`（抽出 `buildPcb` 接口）、`schematic/netlist.ts:31`（封装名已在模型里） | 封装解析覆盖不足；pcbnew 无头模式在 Windows 下的稳定性；失败必须整段可跳过而不污染工程 |
| P3（切默认 + 保留 legacy） | `runEcadDesign` 与 `stm32_ecad_build` 改为调用新入口，tscircuit 分支用 `DSH_ECAD_TSCI=1` 保留 | `design.ts:66-159`、`src/tools/ecad.ts:306-355`、`normalize.ts`（封装名映射改为库驱动）、`autobuild.ts:111-180` | 归一化失去数据源后 DRC/导库可能全红；需要一张「tscircuit: 名字 → lib:name」映射表兜底 |
| P4（拆除） | 删 tscircuit 运行时安装、反向桥、`routingDisabled` 分支与面板镜像端点，只在文档里留迁移说明 | `runtime.ts:20/102`、`tsci.ts:191-214`、`import.ts:298-411`、`src/tools/import-circuit.ts`、`web-api.ts:1353-2432` | 老工程（仍以 `.circuit.tsx` 为源）无法再构建 → 需保留只读检测 + 明确迁移提示 |

## 6. 哪些是代码证据、哪些是推断

| 结论 | 类型 | 依据 |
| --- | --- | --- |
| 构建必须 spawn bun + `tscircuit/cli.mjs` | 代码证据 | `tsci.ts:191-202`、`:216-223` |
| 运行时是 `npm install tscircuit typescript` | 代码证据 | `runtime.ts:20`、`:125-132` |
| 网表只从 `circuit.json` 读 | 代码证据 | `netlist.ts:99-107`；调用点 `src/tools/pcb.ts:273`、`:1615`、`web-api.ts:1353` |
| `pcb_trace`、`pcb_smtpad` 全仓 0 命中 | 代码证据 | 全仓 grep（`src/**/*.ts`、`test/**/*.mjs`、`docs/**/*.md`） |
| `placementDrcChecksDisabled` 只在文档出现 | 代码证据 | 唯一命中 `docs/development-notes.md:1` |
| 40+ 个 PCB 能力只吃 `.kicad_pcb` / `kicad-cli` | 代码证据 | 第 3 节表；`tools/pcb.ts` 26 次 `findLatestKicadBuild` 或 `pickBoard`、43 次 `.kicad_pcb`、仅 2 处读 `circuit.json` |
| `CircuitModel` 与生产工具无关（中性中间层） | 代码证据（结构）+ 推断（可迁移性） | 定义 `netlist.ts:20-58`；消费方 `placement.ts`、`power.ts:143` |
| 引脚号是数端口得来的，不是真 pad 号 | 代码证据 | `netlist.ts:166-183` + 字段注释 `:11`（「引脚编号，来自 pcb_port」） |
| 封装名归一化离不开 `cad_component` 模型地址 | 代码证据 | `normalize.ts:33-38`、`:55-77`、`:139-149` |
| 「用 pcbnew python 一次性落封装与网络」可行 | **推断** | 依据：`pcb/apply.ts` + `src/tools/pcb.ts:295-298` 已在用「写临时 .py 调 pcbnew」改板；但**没有**现成的「从零建板」代码路径，需实测 |
| 新链路封装覆盖足够 | **推断（存疑）** | `libs.ts:85` 的库是从既有板子倒推的，第一块板无库可倒 |
| P1 不影响现有构建 | **推断** | 因为只在 `circuit.json` 缺失时走新分支（`src/tools/pcb.ts:271-273` 当前是硬报错），但需跑一次 place/power 回归才能确认 |

## 附录：grep 命中数

| 模式 | 命中（文件:次数） |
| --- | --- |
| `pcb_trace` | 0 |
| `pcb_smtpad` | 0 |
| `pcb_port` | `pcb/netlist.ts:5`、`test/pcb-units.test.mjs:2`、`docs/development-notes.md:2` |
| `pcb_courtyard_rect` | `pcb/netlist.ts:2`、`test/pcb-units.test.mjs:3`、`docs/tscircuit-audit.md:4`、`docs/development-notes.md:1` |
| `source_net` | `import.ts:1` |
| `routingDisabled` | `tsci.ts:2`、`src/tools/ecad.ts:2`、`design.ts:1`、`docs/development-notes.md:1`、`test/ecad-units.test.mjs:1` |
| `placementDrcChecksDisabled` | `docs/development-notes.md:1`（代码 0） |
| `circuit-json` / `circuit.json` / `@tscircuit` | `bom.ts:6`、`pcb/netlist.ts:8`、`tools/pcb.ts:7`、`web-api.ts:4`、`pcb/power.ts:3`、`fabrication.ts:3`、`tools/ecad.ts:3`、`checks.ts:2`、`normalize.ts:2`、`import.ts:2`，其余 1 |
| `tsci` / `tscircuit` | `tsci.ts:16`、`tools/ecad.ts:16`、`normalize.ts:11`、`import.ts:9`、`pcb/hand-sync.ts:7`、`runtime.ts:7`、`libs.ts:6`、`checks.ts:4`、`pcb/layout-check.ts:4`、`bom.ts:4`、`tools/pcb.ts:4`、`autobuild.ts:3`、`web-api.ts:3` |
| `.kicad_pcb` 字面量 | `tools/pcb.ts:43`、`web-api.ts:26`、`tsci.ts:11`、`normalize.ts:6`、`models3d.ts:5`、`libs.ts:4`、`tools/ecad.ts:4`、`fabrication.ts:3`、`pcb/scene.ts:3`、`import.ts:3`、`tools/import-circuit.ts:3` |
