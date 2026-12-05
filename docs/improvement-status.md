# 原理图 / PCB 改进计划状态（截至 S253）

这份文档回答一件事：`01-六阶段` 与 `T0–T7` 里，哪些已经落地并有验收证据，哪些还没做、缺的是什么。结论只引用仓库里能复跑的命令与数字，不写「应该可以」。

## 已落地（有可复跑证据）

| 项 | 落点 | 验收 |
| --- | --- | --- |
| T1 网表模型 | `src/engine/schematic/netlist.ts`：`SnapshotPart/SnapshotNet`、`snapshotOf`、`diffSnapshots`、`partitionDiff`（忽略网名，按二部图连通簇比电连接） | `node test/netlist-units.test.mjs` 10 条；`scripts/netlist-baseline.mjs` 生成夹具基线 |
| T2 D_NFC 逐引脚对账 | `test/fixtures/kicad-10-d-nfc/`（原理图 3 页 + 网表基线）；`scripts/netlist-parity.mjs` 自带 s-expr 解析 | kicad-cli 导出的源图/重画图网表：两侧 33 网 / 123 引脚、分区等价（命令见 `docs/schematic-pipeline.md`） |
| T3 唯一写入口 | `src/engine/schematic/emit.ts`（vendored 华秋 builder）；`redraw.ts` 归块与空 Value 兜底；工具 `ecad_sch_redraw` | 夹具 D_NFC：43 器件、跳过 1（J1 机械符号无 unit）、6 功能块、123 标签、`deterministic: true`、8 条判据全过；`node test/emit-units.test.mjs` 21 条、`redraw-units` 4 条、`sch-redraw-tool` 2 条 |
| T6 一致性闸门 | `src/engine/schematic/gate.ts`（03 脚本 8 条判据，扫文本时跳过 `lib_symbols`）；接进 `ecad_sch_check` 的 findings 与 errors | `node test/gate-units.test.mjs` 15 条；夹具单页图纸如实报 `hierarchy-sheets 1`、`text-blocks 0` |
| 符号定位 | `symbol-map.ts`（参考子集 → 官方 `<Lib>.kicad_sym`，按 `(symbol "Name"` 带右引号匹配）与 `symbol-library.ts`（层次图内嵌符号抽取） | `symbol-map-units` 10 条、`symbol-library-units` 8 条 |
| 分页 / 根图纸 | `pages.ts`：`planPages`、`buildRootSheet`、`isPowerNet` | `pages-units` 9 条 |
| T7 可行性审计 | `docs/pcb-detach-audit.md`：四处硬依赖（构建总线、运行时、读 circuit.json、封装名归一化）、P1–P4 四阶段 | 逐文件行号证据 |
| T7 P2 实验 | `src/engine/ecad/pcb/board-plan.ts`、`scripts/pcbnew-build.py`、`scripts/pcb-from-netlist.mjs` | D_NFC：43/43 落位（库 37 + 旧板内嵌 6）、33 网、126 焊盘赋网、0 跳过；`node test/board-plan-units.test.mjs` 6 条；`kicad-cli pcb drc` 与 `pcb render` 可打开。见 `docs/pcb-from-netlist.md` |
| T4/T5 在线内核 | `docs/hqsch-probe.md` | 判定**只能静态实现**：DSH 插件集无 dsh-hqsch、HQSCH 未运行、9800/9876/9878 无监听 |

## 未落地（P3/P4），以及进门条件

P2 建的板是「摆好 + 赋网 + 板框」，DRC 仍有 93 unconnected（未布线 ratsnest）、35 clearance、8 shorting（占位网格不看封装外形，t5/t6 线圈重叠并越出板框）。所以它**不能**直接替换现在能用的 tscircuit 流水线：

- P3（切默认并保留 `DSH_ECAD_TSCI=1`）进门条件：
  1. 放置阶段考虑封装外形（courtyard）而不是格子占位，消除 shorting 与 copper_edge；
  2. 布线策略接上现有 KRT/autoroute（`stm32_pcb_autoroute` 已有引擎），DRC 无 error；
  3. 在一个**允许子进程**的环境里端到端跑通一次（本会话 node `spawnSync` 恒 `EPERM`，python 那一步只能手工跑，属沙箱限制而非实现缺失）；
  4. 至少一块真实板（D_NFC 或 demo）与 tscircuit 产物按引脚分区对账等价。
- P4（删运行时与反向桥）：P3 绿之后连续若干次构建稳定，再删 `tsci.ts`/`runtime.ts`/`autobuild.ts` 的调用与 `circuit.json` 读取；删除清单见 `docs/tscircuit-audit.md` 第 5 节。

## 为什么现在停在这里

继续往 P3 走需要先定「布线 + 外形避让」的产品口径；在没有这套口径前把默认切到 P2 板，会把现在可制造的输出降级成一块只能看的板。这是工程判断，不是环境阻塞；环境侧唯一缺口是子进程沙箱。
