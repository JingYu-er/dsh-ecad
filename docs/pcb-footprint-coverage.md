# PCB 封装覆盖度取证：D_NFC 网表 vs KiCad 10 官方库

- 取证日期：2026-12-05
- 网表：`D:/JingYu/Desktop/c8t6_vscode_test/demo/dsh-ecad/test/fixtures/kicad-10-d-nfc/pcb-netlist.net`（73,834 B，UTF-8 干净，0 个替换字符）
- 官方库根：`D:/app/KiCad/10.0/share/kicad/footprints`（155 个 `*.pretty`，15,464 个 `.kicad_mod`）
- 判定规则：`Lib:Name` → `<root>/<Lib>.pretty/<Name>.kicad_mod` 是否存在；「库目录缺失」与「库在但封装缺失」分开统计
- 性质：只读取证。未改任何源码，未 commit，未触碰默认构建路径。

## 1. 结论

| 口径 | 命中官方库 | 未命中 | 覆盖率 |
| --- | --- | --- | --- |
| 唯一封装（15 个） | 12 | 3 | **80.0%** |
| 位号（43 个 comp） | 37 | 6 | **86.0%** |

缺的 3 个封装（按类型分开）：

| 缺失封装 | 位号 | 引用次数 | 缺失类型 |
| --- | --- | --- | --- |
| `Package_CSP:WLCSP-6_1.46x1.1mm_Layout3x2_P0.4mm_反向` | U19, U20, U21 | 3 | 库存在（179 个封装），但该封装不在官方库 |
| `1_nfc_coil:30.048mm-13.56Mhz` | t5, t6 | 2 | 库目录在官方根下不存在 |
| `1_other:D-微流控nfc可绘制区域` | J1 | 1 | 库目录在官方根下不存在 |

网表里没有库前缀的封装：**0 个**（15 个封装全部是 `Lib:Name` 形式，无 `tscircuit:` 前缀）。

一句话判断：**官方库覆盖 12/15 个封装、37/43 个位号；剩余 6 个位号全部落在 3 个非官方封装上，其中 2 个来自第三方自定义库（1_nfc_coil / 1_other），1 个是官方库的本地改号变体（`_反向`）。**

## 2. 按库分组

「引用数」= 该库下位号（comp）数量；「库内封装数」= 该 `.pretty` 里 `.kicad_mod` 计数。

| 库 | 引用数 | 库内封装数 | 缺失封装名 |
| --- | --- | --- | --- |
| Capacitor_SMD | 11 | 103 | — |
| Resistor_SMD | 14 | 67 | — |
| LED_SMD | 6 | 99 | — |
| Button_Switch_SMD | 2 | 171 | — |
| Connector_JST | 1 | 558 | — |
| Connector_Coaxial | 1 | 37 | — |
| Package_DFN_QFN | 2 | 779 | — |
| Package_CSP | 3 | 179 | `WLCSP-6_1.46x1.1mm_Layout3x2_P0.4mm_反向` |
| 1_nfc_coil | 2 | 库目录不在官方根 | `30.048mm-13.56Mhz` |
| 1_other | 1 | 库目录不在官方根 | `D-微流控nfc可绘制区域` |
| **合计** | **43** | **155 库 / 15,464 封装** | **3** |

## 3. 关键事实：「官方库缺失」不等于「不可自足」

这部分比覆盖率数字更重要——3 个缺失封装在本机都拿得到几何，但都**不在官方库**里，换机器就不复现：

1. **全局库表注册了这两个自定义库。** `C:/Users/Admin/AppData/Roaming/kicad/10.0/fp-lib-table` 里有：
   `(lib (name "1_nfc_coil") (uri "D:/Admin/Documents/KiCad/9.0/footprints/nfc_coil.pretty"))`、
   `(lib (name "1_other") (uri "D:/Admin/Documents/KiCad/9.0/footprints/other.pretty"))`。
   两个目录都真实存在：`nfc_coil.pretty` 有 14 个封装（含 `30.048mm-13.56Mhz.kicad_mod`，3 个焊盘：`1`、`2` 与一个无名焊盘），`other.pretty` 有 24 个（含 `D-微流控nfc可绘制区域.kicad_mod`，0 焊盘）。
   注意 uri 指向的是 **KiCad 9.0 的用户目录**，不是 `share/kicad/footprints`；只扫官方库根时必然判缺失。
2. **样板 `D_NFC.kicad_pcb` 内嵌了全部 43 个封装。** 逐个比对：板内 15 种封装的焊盘号与焊盘数与官方库一致（`R_0201_0603Metric` 都是 4 个焊盘，其中 2 个无名焊盘；`DFN-8-1EP` 都是 13 个；`SMA_Amphenol` 都是 5 个 `1/2/2/2/2`），3 个缺失封装的几何也在板内（`1_nfc_coil` 3 焊盘、`_反向` 6 焊盘 `A1..C2`、J1 0 焊盘）。
3. 因此 P2 若依赖 `kicad-cli sch export netlist` + pcbnew 落封装，只保证「官方库根」是不够的：**要么带上两个自定义 `.pretty`，要么从既有板文件提取内嵌封装**（`.kicad_pcb` 保存完整封装几何，可无损改写成 `.kicad_mod`）。后者才是跨机器自足的唯一路径。

## 4. 换封装候选（只在明确同脚位数时给）

### 4.1 `Package_CSP:WLCSP-6_1.46x1.1mm_Layout3x2_P0.4mm_反向`（U19/U20/U21，6 pin）

官方库里有 **`Package_CSP:WLCSP-6_1.46x1.1mm_Layout3x2_P0.4mm`**（6 个焊盘，`A1 A2 A3 B1 B2 B3`）。同脚位数、同封装尺寸、同 0.4 mm 间距，**焊盘坐标集合完全一致**：

| 焊盘位置 | 板内 `_反向` | 官方库 |
| --- | --- | --- |
| (-0.4, -0.2) | A1 | A1 |
| (0, -0.2) | B1 | A2 |
| (0.4, -0.2) | C1 | A3 |
| (-0.4, 0.2) | A2 | B1 |
| (0, 0.2) | B2 | B2 |
| (0.4, 0.2) | C2 | B3 |

- 差别是**焊盘编号转置**（行优先 vs 列优先）且板内封装旋转 270°，不是几何差异。
- 所以可以「同脚位数」替换，但**不能无脑换**：编号映射 B1↔A2、C1↔A3、A2↔B1、C2↔B3 会改变网表网络归属；换封装必须同步改网表，或只把官方库当几何底稿、把焊盘名改回 `_反向` 的编号。

### 4.2 `1_nfc_coil:30.048mm-13.56Mhz`（t5/t6，2 个电气焊盘）

**不给候选。** 官方 155 个库里没有任何 NFC 线圈/天线封装（`Inductor_SMD` 里的 `L_Coilcraft*` 是贴片电感，脚位数与外形都和 30.048 mm 线圈不同；`RF_Module` 也无对应件）。这是纯自定义图形，只能自带或从板提取。

### 4.3 `1_other:D-微流控nfc可绘制区域`（J1，0 焊盘）

**不需要候选。** 板内 0 个焊盘、网表 0 个引脚，是机械/丝印图形区域，不参与电气连接。

## 5. 对 P2「并行新增、不动默认」的直接影响

- 覆盖率上，P2 走官方库可直接满足 12/15 个封装；剩下 3 个必须额外处理，否则落封装阶段会对 U19/U20/U21、t5/t6、J1 失败。
- 现有 `dsh-ecad/src/engine/ecad/pcb/netlist.ts` 只读 circuit.json 推 `pinCount`（按 `pcb_port` 顺序编号，:166-183），与真实焊盘号（`A1`/`MP`）无关；本网表的真实引脚号在 `<nets>/<node>/<pin>` 里，P2 解析时不要沿用那套编号。
- 平台无关性上，`1_nfc_coil`/`1_other` 的解析依赖本机全局 `fp-lib-table`（且指向 KiCad 9.0 用户目录）；P2 不能把这当成前提。

## 6. 复现方式与限制

- 解析与判定用 bash 里的 python 3.13.1 完成（s-表达式平衡解析，不依赖 kicad-cli）：`/tmp/fp-scan2.py`（覆盖率）、`/tmp/fp-scan4.py`（引脚数/真名）、`/tmp/fp-pcb.py`（板内封装）、`/tmp/fp-compare.py`（板内 vs 官方焊盘）、`/tmp/fp-cand.py`（候选焊盘）。
- 本会话 node 里 `spawnSync` 一律 EPERM，kicad-cli / pcbnew 相关验证只能在 bash 手工跑；本次取证没调用它们（纯文本解析足够回答问题）。
- 控制台是 GBK：python 打印含 `反向`、`微流控` 的字符串必须 `sys.stdout.reconfigure(encoding="utf-8")`，否则 `UnicodeEncodeError`；这与网表本身无关（网表是干净 UTF-8）。
