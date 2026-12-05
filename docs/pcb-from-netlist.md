# 从网表建一块 KiCad 板（P2 实验）

结论：**能建，且能自足建全**。kicad-cli 导出的网表可以稳定转成一块 KiCad 10.0.7 能打开、能跑 DRC、
能渲染的 `.kicad_pcb`（摆放 + 赋网络 + 板框，不布线）。只用官方库时夹具 43 件落 37 件；加
`--embedded <旧板>` 后从已有板克隆缺库封装，**43/43 全落位、0 跳过、33 网络**。未布线的 ratsnest
与占位摆放造成的重叠/越边 DRC 是预期行为，不是建板失败。

## 数据链

```
kicad-cli sch export netlist  →  .net
        │  parseKicadNetlist()   （手写 s-expr 解析，纯函数）
        ▼
  PcbNetlist { parts, nets }
        │  planBoard()           （纯函数：拆封装、估板框、按位号前缀分行摆放）
        ▼
  plan.json  ──►  scripts/pcbnew-build.py（pcbnew 10.0.7）──►  *.kicad_pcb
                        ▲
                        └── --embedded <已有板.kicad_pcb>（库缺封装时按位号克隆）
```

纯函数与落板分离的理由：plan.json 是「这颗件为什么在这个坐标」的唯一证据，可单测、可 diff；
python 那步只做机械翻译，任何一颗封装缺失都只跳过它自己（或走 embedded 兜底），不让整块板建不出来。
`--embedded` 是跨机器兜底：自定义库（`1_other`、`1_nfc_coil`）通常只存在于原工程，网表里带不出来。

## 实测数字（2026-12-05，KiCad 10.0.7 / pcbnew 10.0.7-16-g9394981f2e）

解析（test/board-plan-units.test.mjs 断言）：器件 43 / 网络 33 / 引脚 123；43 个封装全带 `Lib:` 前缀。

规划（plan.json，netlist `pcb-netlist.net`）：components 43、nets 33、skipped 0、
board 120 x 125 mm（取整到 5 mm）、origin (10, 10)、overflow true（面积估值小于实际排布，已按排布放大，
不丢件）、angle 全 0（网表无旋转信息）。

落板（同一份 plan.json，两种模式）：

| 项 | 库模式 | 自足模式（`--embedded D_NFC.kicad_pcb`） |
| --- | --- | --- |
| 摆放器件 | 37 | **43** |
| 其中来自封装库 | 37 | 37 |
| 其中来自旧板克隆 | 0 | **6**（J1、t5、t6、U19、U20、U21） |
| 跳过器件 | 6 | **0** |
| 建成网络 | 30 | **33** |
| 赋网焊盘 | 104 | **126**（多 pad 同号，故大于 123 引脚） |
| 无编号焊盘 | — | 34（独立计数，不算漏网） |
| 网表里有号却无网络 | `J4.MP`（两颗机械脚） | `J4.MP` |
| 板文件 | 139,383 字节 | 202,156 字节 |

库模式下 3 个网络（`unconnected-(U19/U20/U21-NC-PadB2)`）只挂在被跳过的 U19-U21 上，自足模式全部建成。

DRC（`kicad-cli pcb drc --severity-all`，退出码 0；两模式对照）：

| 规则 | 库模式 | 自足模式 | 说明 |
| --- | --- | --- | --- |
| 违规合计 | 14 | 82 | |
| `[unconnected_items]` | 74 | 93 | 未布线必然的 ratsnest，不算失败 |
| `[clearance]` | 14 | 35 | 均为 0.2000 vs 实际 0.1800，来自 0201/0402 封装的 local override |
| `[copper_edge_clearance]` | 0 | 30 | t5/t6 线圈铜越出 Edge.Cuts |
| `[shorting_items]` | 0 | 8 | t5/t6 的 `<no net>` PTH 焊盘/铜段互相压住 |
| `[silk_overlap]` / `[silk_edge_clearance]` | 0 / 0 | 3 / 1 | 丝印压件/压边 |
| `[lib_footprint_issues]` / `[footprint]` | 0 / 0 | 3 / 2 | 克隆件继承了旧板的库链接差异 |

**为什么自足模式 DRC 更差（如实记录）**：占位网格只按「器件数量 × 单件占位面积」估板框，不看封装实际外形。
t5/t6 是 NFC 线圈，被排到板底后与 U17/U18 重叠并越出板边——`shorting_items` 全部来自它们，
`copper_edge_clearance` 来自线圈铜越边。所以 43/43 是**文件完整性**的胜利，不是可制造性；
要真可用，下一步得接布局引擎（去耦距离、差分、板边避让）而不是继续修占位算法。

渲染证明能打开：`pcb render` 出 1568x872 PNG（43 件含 J4 USB、J6 4pin、U19-U21 WLCSP、底部 t5/t6 线圈），
`pcb export svg` 出 189,235 字节矢量图。注意 SVG **必须**带 `--layers`，否则报「至少要指定一层」退出 1。

## 重排与布线实测（S254）

P2 的第一版把 plan 坐标直接落到板上：按位号前缀分行，对 30 mm 的 NFC 线圈没有意义——它和邻居落在同一个 25.4 mm 格子里。DRC 后果可量化：`shorting_items` 8、`copper_edge_clearance` 30、`silk_overlap` 3。

`--repack` 用每个封装自己的 bounding box 做货架摆放，板框取「摆放游标」与「实际外形包围盒」的较大者（有些封装 bbox 不含个别焊盘，R41 实测伸出 0.17 mm）。43 件重排后板框 99.285 × 112.206 mm：

| 判据 | 重排前 | 重排后 | 源板 D_NFC.kicad_pcb |
| --- | --- | --- | --- |
| shorting_items | 8 | 4 | 7 |
| copper_edge_clearance | 30 | 0 | 0 |
| silk_overlap / silk_edge | 3 / 1 | 0 / 0 | 0 / 0 |
| clearance | 35 | 36 | 1 |
| unconnected_items | 93 | 93 | 3 |

源板本身有 7 条 shorting：t5/t6 线圈封装里，无网络的 PTH 定位盘与信号焊盘在封装内部就重叠。所以重排后剩的 4 条不是摆放引入，是照搬封装几何的必然结果；清零要改这两个自定义封装，挪位置没用。

### 布线：0 open 可以达到

把重排板交给 KiCadRoutingTools（`~/.dsh-ecad/kicad-routing-tools/py_router/autoroute.py`）：`routed 25` 网、`vias 170`、`open 0`、`open_nets []`，布线步 107.4 s，整条流水线 139.6 s；布线器自报 8 条 DRC，全是 t5/t6 的 track-hole。

### 铺铜：`0 open` 与 `0 unconnected` 差一步

布线器退出时平面只有边界、没有填铜，kicad-cli 因此报 7 条 unconnected（U19/U20/U21 的 GND 焊盘与两段 GND 走线）。补 `scripts/pcbnew-fill.py` 后同一块板是 **0 unconnected**；此时 1219 条违规全是规则口径问题：板子没有 `.kicad_dru`，kicad-cli 按默认 0.2 mm 间距 / 0.2 mm 线宽 / 0.3 mm 过孔判，而布线器按 0.1 / 0.1 / 0.45-0.2 布。设计流水线在布线前就写 `.kicad_dru`（`design.ts:117`），所以这条差异只存在于手工实验里。

结论：去掉 tscircuit 后，「43/43 落位 → 0 open → 0 unconnected」这条链路在本机可复现。剩下的不是能力问题，是默认值问题——见 `docs/improvement-status.md` 的 P3 进门条件。

## 接进设计流水线（S255）

上面几节是脚本级证据。S255 把它接进了真实入口：`runEcadDesign` 现在有两条构建路，默认不变，开关是环境变量。

```
# 默认：tscircuit 生成原理图与 PCB（旧路）
# 网表建板：从 hardware/schematic/*.kicad_sch 出发
DSH_ECAD_PCB_SOURCE=netlist
# 自动：有原理图就走网表，没有则回退 tscircuit
DSH_ECAD_PCB_SOURCE=auto
```

走网表路时，`design.ts` 做四件事，之后的所有步骤（DRC、ERC、布线、对账、导出）两条路共用：

1. `findSourceSchematic`：显式 `schematicFile` → `hardware/schematic` → `hardware` 根 → 上次构建目录，按 mtime 取最新的一张 `.kicad_sch`（层次图只认根图）。
2. 拷进 `workspace.kicadDir`，`pcbFile` 由同名 `.kicad_pcb` 推出——后续步骤只认这两个文件名，不需要知道板子是谁生成的。
3. `buildBoardFromSchematic`：kicad-cli 导 `.net` → `planBoard` → 写 `.plan.json` → `pcbnew-build.py --repack`；`hardware` 下已有的旧板自动作为 `--embedded` 兜底（库缺封装时按位号克隆）。
4. KRT 布线与 `pcbnew-fill.py` 填铜；布线后那一步是新的，理由见上一节。

网表路建的板，一致性门禁（`stm32_netgate`）**不读 `circuit.json`**：板子旁边有 `.kicad_sch` 就直接解析图纸网表与 `.kicad_pcb` 的焊盘网络对账（`report.dataSource = "schematic"`），没有生成图纸时回退 `hardware/schematic` 的手绘层（`"hand"`），来源写在 `notes[0]` 与 `netGateSummary` 里；`circuit.json` 的网表只能走 `ecad_sch_check`。BOM 摘要与 `bom.csv` 同理：`circuit.json` 缺失时从原理图器件折（共用 `buildBomFromParts`），并在文本里注明来源。

参数拼装与结果解析由 `node test/netlist-board-units.test.mjs` 4 条覆盖（假 subprocess 记录 argv、按剧本写产物）。本会话里 node 的 `spawnSync` 恒 `EPERM`，所以真链路的证据仍是手工命令（见文末）。
## 板级分区对账（S256）

前四节都只证明「板子能建出来」。要替换 tscircuit，还得回答一件事：同一份设计，两条路连出来的东西是不是同一张网？`scripts/pcb-partition.mjs` 做这件事——按**连通簇**比，不按网名比。

```
# A = tscircuit 产物，B = 网表建板
node scripts/pcb-partition.mjs --a ../hardware/D_NFC.kicad_pcb --b tmp/p3-parity/board.kicad_pcb
```

实测（43 件全落位、重排后）：两侧都是 **43 件 / 29 网 / 122 焊盘**，`partitionDiff.ok = true`，退出码 0。焊盘数比 `padsAssigned 126` 少 4 是解析器跳过了 `unconnected-*` 与 `J4.MP` 这类无网盘，两侧口径一致。

为什么按分区而不按网名：tscircuit 的 `/GND` 与网表建板的 `/GND_1` 是同一张网，按名字比会把等价产物全报成差异；反过来两个网被误短时，按名字又看不出是哪几只脚。差异会点名到 `R1.2` 这种端点。
## 已知限制

1. **未布线**：只到「摆放 + 网络 + 板框」。93 个未连接项就是这么来的，后续人工布线或接布线引擎。
2. **封装缺失的两种结局**：默认进 skipped 并在 stderr 说明缺哪个库/文件；给了 `--embedded` 则按位号
   从旧板克隆。没给旧板又缺库的件在板上「消失」，必须读 skipped 列表，别只看器件数。
3. **克隆件几何来自旧板**：克隆的是旧板里那颗封装的现存几何（含 3D 模型链接、库链接）。
   旧板与当前封装库版本不一致时，克隆件保留的是旧几何，不是「当前库的正确封装」。
4. **角度恒 0**：KiCad 网表不携带旋转，落板后全部 0°，异形件/连接器需人工转。
5. **摆放是工程占位，不是布局**：按位号前缀分组、每行 `ceil(sqrt(n))` 列、间距 5 mm、按前缀猜格子大小
   （U 18x14、J 14x12、SW 12x10、其余 8x6）。够 DRC 与目视，不满足电气布局。
6. **板框是估的**：`sqrt(件数 * 143mm² * 2.2)` 取整到 5 mm，与最小 60x50 取大，再和实际排布取大；
   夹具 overflow=true 说明估值小于排布，此时以排布为准（代价是线圈越边）。
7. **路径偏差**：任务书写 `src/engine/pcb/board-plan.ts`，该父目录不存在（`ops_write_file` 返回
   NOT_FOUND），仓库既有 PCB 代码与审计文档 P2 条目都指向 `src/engine/ecad/pcb/`。实际落在
   `src/engine/ecad/pcb/board-plan.ts`，CLI/单测按 `../lib/engine/ecad/pcb/board-plan.js` 引用。
8. **node 不能 spawn 子进程**（本会话沙箱 EPERM）：`scripts/pcb-from-netlist.mjs` 打印可手工粘贴的命令
   并以**退出码 3** 退出，与真正建板失败（1/2）区分；plan.json 此时已写出，手工接着跑即可。

## pcbnew 10.0.7 上踩到的三个坑（都已在脚本里处理）

1. **对不存在的封装名调 `FootprintLoad` 会挂住**（不是返回 None）：实测超过 120 s 不返回，还会打印
   `'NoneType' object has no attribute 'FootprintLoad'`。脚本先判断 `<Lib>.pretty/<Name>.kicad_mod`
   是否存在，不存在直接进 skipped 或克隆分支。
2. **`SaveBoard` 覆写已存在的文件会挂住**：同板写新路径 4 ms 返回，写已存在目标时 faulthandler 栈停在
   `pcbnew.SaveBoard`，>120 s 不返回。解法：写同目录 `*.building` 临时文件再 `os.replace`；
   第三个参数 `aSkipSettings` 传 `True`（默认 False 会去写工程级设置，对裸 board 无意义）。
3. **`FOOTPRINT.Duplicate()` 要位置参数、且返回的是 BOARD_ITEM 代理**：`Duplicate()` 报
   `TypeError: missing 1 required positional argument: 'addToParentGroup'`；`Duplicate(False)` 能复制，
   但 `GetReference()` 报 `AttributeError: 'BOARD_ITEM' object has no attribute 'GetReference'`
   （`Clone()` 同样返回 EDA_ITEM）。可用路径：优先 `pcbnew.Cast_to_FOOTPRINT(item)` 再 `board.Add`；
   cast 不可用则 `board.Add(item)` 后从 `board.GetFootprints()` 取回强类型对象。注意必须同时持有源板
   对象（boards 列表），否则代理指向已被回收的板。

## 证据命令（按顺序可复现）

```bash
cd D:/JingYu/Desktop/c8t6_vscode_test/demo/dsh-ecad

# 1) 类型与单测
npx tsc -p tsconfig.json
node test/board-plan-units.test.mjs

# 2) 网表 → plan.json（沙箱里 node spawn 会 EPERM，退出码 3，但 plan.json 已写出）
node scripts/pcb-from-netlist.mjs \
  --net test/fixtures/kicad-10-d-nfc/pcb-netlist.net \
  --out .out/p2-embedded/run --keep-plan

# 3) plan.json → .kicad_pcb（必须手工跑 python；--embedded 让 43/43 全落位）
"D:/app/KiCad/10.0/bin/python.exe" scripts/pcbnew-build.py \
  .out/p2-embedded/run/plan.json .out/p2-embedded/run2/board.kicad_pcb \
  --embedded "D:/JingYu/Desktop/c8t6_vscode_test/demo/hardware/D_NFC.kicad_pcb"

# 4) 证明 KiCad 能打开（svg 必须给 --layers）
"D:/app/KiCad/10.0/bin/kicad-cli.exe" pcb drc --severity-all --format report \
  --output .out/p2-embedded/run2/drc.rpt .out/p2-embedded/run2/board.kicad_pcb
"D:/app/KiCad/10.0/bin/kicad-cli.exe" pcb export svg \
  --layers "F.Cu,B.Cu,F.Silkscreen,Edge.Cuts" \
  --output .out/p2-embedded/run2/board.svg .out/p2-embedded/run2/board.kicad_pcb
"D:/app/KiCad/10.0/bin/kicad-cli.exe" pcb render --side top \
  --output .out/p2-embedded/run2/board-top.png .out/p2-embedded/run2/board.kicad_pcb
```

实测输出（关键行）：

```
[pcbnew-build] 完成：placed 43（库 37 / embedded 6），网络 33，跳过 0
发现 82 条违规项
发现 93 个未连接的项目
已绘制到 '.out\p2-embedded\run2\board.svg'。
成功创建 3D 渲染图像
```

kicad-cli 会刷 `Can't create registry key 'HKCU\\Software\\kicad-cli'`（沙箱不允许写注册表），
不影响 DRC/导出结果，退出码仍为 0。

## 文件

- `src/engine/ecad/pcb/board-plan.ts`：解析 + 规划，纯函数，不碰文件/子进程
- `test/board-plan-units.test.mjs`：夹具计数、Lib:Name 拆分、确定性、skipped、板框下限
- `scripts/pcbnew-build.py`：只读 plan.json、只写 .kicad_pcb（FootprintLoad/NETINFO_ITEM/Edge.Cuts，
  支持 `--embedded` 克隆、缺封装不整体崩）
- `scripts/pcb-from-netlist.mjs`：CLI（`--net/--out/--python/--embedded/--keep-plan`），EPERM 时退出码 3

## 摆放与板框沿用（S260）

改用网表建板时最容易被忽略的损失不是功能，是**布局**：plan 的坐标按位号前缀分行估，
只适合没有布局信息的工程；真实工程里 tscircuit 产出的板子已经摆好，换后端不该换板。

`pcbnew-build.py --placement-from OLD_BOARD` 解决这件事：

- 逐位号沿用旧板的位置、角度、正反面（`SetPosition` / `SetOrientationDegrees` / `Flip`）
- **板框直接搬旧板的 Edge.Cuts**，不按元件外形拟合——板框是机械约束，不是布局
- 只搬摆放，不搬走线与铺铜：布线仍由流水线重跑，否则等于绕过了重布线
- `--repack` 与它互斥：同时给时重排优先，并打印警告

实测（`tmp/p3-place`，旧板 `../hardware/D_NFC.kicad_pcb`）：

```
[pcbnew-build] 沿用旧板框 76.05x39.55 mm
[pcbnew-build] 复用摆放：43 件（旧板 D:\...\hardware\D_NFC.kicad_pcb）
[pcbnew-build] 完成：placed 43（库 37 / embedded 6），网络 33，跳过 0
POSITIONS same=43 diff=0 missing=0 worst_mm=0.0000
分区等价：两侧连通簇完全一致（与网名无关）
```

DRC 的 137 条（shorting 7 / courtyards_overlap 6 / silk_overlap 40 …）与源板同类：
t5/t6 自定义线圈封装内部盘重叠是封装几何问题，不是这次建板引入的；93 unconnected 是
「有网络无走线」的必然结果——这个模式明确不搬走线。

设计流水线已接上：`design.ts` 在网表路里把旧板候选的第一份同时传给 `--embedded` 与
`--placement-from`。也就是说，只要工程里有上一版板子，切来源时布局与板框原样保留。

## 默认来源（S261）

未设置 `DSH_ECAD_PCB_SOURCE` 时按 `auto`：**有原理图走网表，否则 tscircuit**。
网表建板失败、或 auto 下出现「有器件找不到封装」时自动回退 tscircuit，并在 steps 里记一条
`网表建板不可用，已回退 tscircuit：…`；显式 `netlist` 的失败仍然报错，不会悄悄换路。

| 设置 | 行为 |
| --- | --- |
| 未设置 / `auto` | 有 `.kicad_sch` → 网表建板（失败或缺件回退 tscircuit）；没有 → tscircuit |
| `netlist` | 强制网表建板，失败即失败（不掩盖） |
| `tscircuit` | 强制旧路（回滚开关） |

旧路需要 `hardware/circuit/node_modules/tscircuit` 或共享运行时目录里已装好：**P4 起插件不再代装**
（S262），缺它时设计流水线会直接给出「修网表路 / 自己装旧路」两条出路，而不是跑一次注定失败的构建。

切默认前担心的布局损失由 S260 解决：旧板在时逐位号沿用摆放与板框。剩下的判据是插件运行时里
跑一次真实 `ecad_design`——本会话的 node 子进程在进程层被拦（`EPERM`），只有手工链证据。

## 摆放也改读网表（S266）

`stm32_pcb_place` 原来只认 `circuit.json`，所以「有原理图就走网表建板」的工程能建板、却摆不了件。现在它的输入走同一套事实源选择：

| 工程里有 | 摆放来源 | 行为 |
| --- | --- | --- |
| `hardware/circuit/dist/circuit.json` | 旧路 | `readCircuitNetlist` + `planPlacement`，与改动前一致（含按板框原点平移） |
| 没有 circuit.json，但有 `.kicad_sch` | 网表 | 根原理图 → `exportSchematicNetlist` → `parseKicadNetlist` / `planBoard` 落位 |
| 两者都没有 | — | 报「没有可用的事实源：没有 circuit.json，也没有 .kicad_sch 原理图。先跑 stm32_ecad_build，或在 hardware/ 下放一份 KiCad 原理图」，不生成空板 |

网表路的板框按器件面积估（网表只有封装名，没有器件高度），有实际板框时按实际原点平移；估出来比实际板框大、或有器件缺封装被跳过时，都写进 `notes`。去耦拉近要原理图里的电源脚：找不到 `.kicad_sch` 时跳过并写一条 note，不算失败。

原理图查找顺序：`schematicFile` 参数 > `hardware/` 根 > `hardware/schematic/`（手绘层）> 工程根。

实测（2026-12-05）：

- `npx tsc -p tsconfig.json` 0 错
- `node test/pcb-place-source-units.test.mjs` 8 条全过：`fixtures/kicad-10-d-nfc/pcb-netlist.net` 的 43 件全部落位、封装保持 `Lib:Name`；同一份网表与它的 circuit.json 版本折出同一组位号与封装（4 件小设计）；缺事实源时错误文案为常量 `NO_SOURCE_ERROR`
- `test/board-plan-units.test.mjs` 6 条、`test/netlist-board-units.test.mjs` 8 条保持全绿



