# 原理图流水线（T1–T6）

这份文档说的是**读图 → 网表 → 重画 → 体检**这条新链路：为什么这么切、每个文件负责什么、怎么复现验收。原有 tscircuit 那条链路不在本文范围，残留清单见 `docs/tscircuit-audit.md`。

## 为什么不用「原图改一改」

D_NFC 那种图是手画出来的：导线横穿符号、标号压在线中间、同一网络在五个功能块里各起一遍名字。直接在原图上做增量编辑，任何一步都要先解析出「这里到底连没连」，而这件事在文本层没有唯一答案。

更可靠的切法是**把图当数据**：先读成网表（谁和谁连通），再用版图规则重新画一遍，最后用网表对账证明重画没改电。这样每一步都能单独验证：

```
readSchematic ──▶ Snapshot（网表）──▶ EmitModel ──▶ emitSchematic ──▶ .kicad_sch
      │                  │                                 │
      └── buildSheetNets ┘                    gate / kicad-cli / diffSnapshots
```

## 模块分工

| 文件 | 职责 |
| --- | --- |
| `src/engine/schematic/model.ts` | 解析 `.kicad_sch`（含层次子页），产出 `SchematicReport`：器件、引脚、网络、图纸、功能块 |
| `src/engine/schematic/nets.ts` | 单页建网：并查集 + KiCad 的连接语义（端点相接、端点落在线身、标号/引脚落在线身；纯交叉不连） |
| `src/engine/schematic/netlist.ts` | 快照与对账：`snapshotOf` / `serializeSnapshot` / `diffSnapshots` / `describeDiff`；端点语法统一为 `R1.2` |
| `src/engine/schematic/symbol-library.ts` | 按 `Lib:Symbol` 找到符号库；源图内嵌的 `lib_symbols` 可抽成临时库（层次图的符号常只在子页里有定义） |
| `src/engine/schematic/symbol-map.ts` | 符号来源查找顺序：参考子集 → KiCad 官方库；`reason` 说清为什么没找到 |
| `src/engine/schematic/pages.ts` | 分页计划与根图纸（`planPages` / `buildRootSheet` / `isPowerNet`）；根图纸给每个 sheet pin 拉引线并挂 `global_label`，同名 pin 才连成一个网 |
| `src/engine/schematic/emit.ts` | 整页写出：功能块分组、货架式排版、符号摆放、逐脚引线与标号、`stableUuids` 抹平随机 uuid；`model.pagination` 时走 `planPagedSheets` / `emitPaged` 出多子页 + 根图纸 |
| `src/engine/schematic/upstream.ts` | 上游华秋 builder 的适配层（vendored 在 `vendor/huaqiu-schematic-builder/`） |
| `src/engine/schematic/gate.ts` | 03-验收检查那 8 条文本判据（离格、空 Value、隐藏字段、占位符、标号数、层次图纸数…） |

上游 builder 的契约要点（写 `emit.ts` 时踩过的坑）：

- `region.addSymbol({ at })` 吃的是**局部坐标**，`region.at(local)` 才是绝对坐标；`region.pin(ref, num)` 返回局部坐标。三者混用会把引脚判到错误的一侧，引出线横穿符号本体。
- `attachPinLabels` 把 label 放在**引线中间**，而 KiCad 认为「线身上任意一点都连通」——所以读图端必须支持线身挂点，否则重画出来的图读回来全是 `N$n`。
- builder 的 uuid 来自 `randomUUID()`，同一份模型两次渲染字节不同；`stableUuids(text)` 在写盘前按内容顺序重写。

## 端到端演练

```bash
cd dsh-ecad
node scripts/emit-d-nfc.mjs --keep
```

插件里同一个写出器由 `ecad_sch_redraw` 暴露：给工程目录与输出目录，返回三条产物路径、器件统计、8 条判据与引脚分区对账；输出目录已存在时默认拒绝，`overwrite=true` 才清空。

脚本做四件事：读 `../hardware/D_NFC.kicad_sch` → 重画到 `tmp/emit-d-nfc/run1` → 再画一次比字节（验证确定性）→ 读回新图做网表对账 + 8 条判据。kicad-cli 导网表在 node 里会 `EPERM`（沙箱挡子进程），脚本把它记成 `unavailable` 而不是失败；手工复核：

```bash
cd tmp/emit-d-nfc/run1
"D:/app/KiCad/10.0/bin/kicad-cli.exe" sch export netlist -o check.net D_NFC.kicad_sch
```

## 验收口径

1. **确定性**：同一模型连画两次，字节一致。
2. **判据**：`gate` 8 条全过（离格为 0 才算过）。
3. **合法**：kicad-cli 能把新图导成网表、退出码 0。
4. **电等价**：引脚到网络的**分区**与源图一致（网名可以不同，`N$n` 这种自动名不算差异）。

第 4 条是唯一真正的验收，前三条只是必要条件。分区比较请用 `scripts/netlist-parity.mjs`（入参是两份 kicad-cli 导出的 `.net`），不要用字符串 diff。

## 已知限制

- 机械符号（`1_other:D_NFC_step` 这类）没有 unit，builder 会拒；`emit` 记进 `skips` 而不是静默丢。
- 引脚很密的器件（QFN、排针）成组挂标签会触发 `LABEL_PITCH_TIGHT`，甚至因共用引出线被拒；此时逐脚兜底，图上会挤但不影响电连接。
- 原图是层次图、重画是单页，所以 `sheet` 字段必然变化；对账时忽略这一项，别把它当错误。
