# 手写模型（source.project.json）

这份文档说明「不写 circuit.tsx、也不用先有 .kicad_sch」时，怎么用一份 JSON 把原理图讲清楚。链路是：模型 → 写出器（vendored 华秋 builder）→ 8 条验收判据 → kicad-cli 网表端点对账 → 建板。

## 放在哪

按顺序找，第一个命中的就用：

1. `<工程>/source.project.json`
2. `<工程>/schematic.source.json`
3. `<工程>/source.json`
4. `<工程>/hardware/schematic/` 下的同名三份
5. `<工程>/hardware/` 下的同名三份

`hardware/schematic/` 是手绘层（`ecad_sch_draw`、`ecad_netgate` 都认这里），把模型放这里最自然。

## 结构

```json
{
  "schema": 1,
  "projectName": "blinky",
  "title": "闪灯小板",
  "paper": "A4",
  "parts": [
    { "ref": "U1", "libId": "MCU_ST_STM32F1:STM32F103C8Tx", "value": "STM32F103C8T6", "footprint": "Package_QFP:LQFP-48_7x7mm_P0.5mm_P0.5mm", "block": "主控" },
    { "ref": "R1", "libId": "Device:R", "value": "1k", "footprint": "Resistor_SMD:R_0603_1608Metric", "block": "灯" },
    { "ref": "D1", "libId": "Device:LED", "value": "RED", "footprint": "LED_SMD:LED_0603_1608Metric", "block": "灯" },
    { "ref": "J1", "libId": "Connector_Generic:Conn_01x02", "value": "PWR", "footprint": "Connector_PinHeader_2.54mm:PinHeader_1x02_P2.54mm_Vertical", "block": "电源" }
  ],
  "nets": [
    { "name": "VCC", "pins": ["J1.1", "R1.1"] },
    { "name": "LED_A", "pins": ["R1.2", "D1.2"] },
    { "name": "GND", "pins": ["D1.1", "J1.2"] },
    { "name": "BOOT0", "pins": ["U1.44"], "noConnect": true }
  ],
  "blocks": [
    { "name": "电源", "description": "5V 输入经 LDO 稳压到 3.3V，输入输出各有一颗滤波电容" },
    { "name": "主控", "primary": "STM32F103C8T6", "size": [180, 120], "description": "STM32 最小系统：去耦电容就近落在每对电源脚旁，复位上拉与晶振紧贴主控" },
    { "name": "灯", "origin": [200, 40], "description": "状态指示灯与限流电阻，按网络名直连主控 GPIO" }
  ]
}
```

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `schema` | 否 | 当前是 1；写更大的数会警告「模型比插件新」 |
| `projectName` | 是 | 产物文件名（`<projectName>.kicad_sch`） |
| `title` / `paper` | 否 | 图框标题与 A4/A3/A2/A1/A0 |
| `parts[].ref` | 是 | 位号，全工程唯一 |
| `parts[].libId` | 是 | 符号库编号 `Lib:Symbol`，必须能在 KiCad 官方库或参考子集里解析到 |
| `parts[].value` | 否 | 缺省给 `value ?? mpn ?? libId 冒号后段`，不猜具体型号 |
| `parts[].footprint` | 否 | 建板时才需要；写模型时只是透传 |
| `parts[].block` | 否 | 归到哪个功能块；不写就交给写出器的位号前缀表 |
| `parts[].angle` | 否 | 0 / 90 / 180 / 270 |
| `nets[].name` | 是 | 网络名，全工程唯一 |
| `nets[].pins` | 是 | 端点写成 `位号.引脚号`；BGA 的 `U1.A1.2` 也切得对（从右往左找第一个点） |
| `nets[].noConnect` | 否 | 单端点 + `noConnect` = 显式不接，不画进图，只留一条诊断 |
| `blocks[].name` | 是 | 功能块名，图上按块分栏 |
| `blocks[].description` | 否 | 设计意图（一句中文）；分页时画在子页图框里（自动折成 2–6 行、每行 ≤40 字），根图纸的 sheet 说明也用它；不写就退回内置词表 |
| `blocks[].primary` | 否 | 这一块的主器件型号，只用于子页文件名（`STM32F103C8T6_MCU.kicad_sch`）；不写就只写英文模块名——不猜器件 |
| `blocks[].origin` / `size` | 否 | 块的起点与尺寸（毫米）；不给就按格子启发式排 |
| `powerNets` | 否 | **先别写**，见下面的坑 |
| `pagination` | 否 | `{ maxPartsPerPage }`，多页输出。子页文件名按模块命名：`<主器件型号>_<英文模块名>.kicad_sch`、空页 `placeholder_<块名>.kicad_sch`，不带工程前缀（S293） |

## 自检（写盘前就跑，有 error 不建目录）

| 码 | 级别 | 含义 |
| --- | --- | --- |
| `source.json.invalid` | error | 不是合法 JSON |
| `source.shape.not_object` | error | 顶层不是对象 |
| `source.project.name` | error | 缺 `projectName` |
| `source.schema.newer` | warning | `schema` 比插件支持的更新 |
| `source.part.shape` / `source.part.ref_empty` / `source.part.duplicate` | error | 器件形状不对 / 位号空 / 位号重复 |
| `source.part.lib_id` | error | `libId` 不是 `Lib:Symbol` |
| `source.part.no_value` | warning | 没有 value / mpn，改用库名兜底 |
| `source.part.block_unknown` | warning | 写的 `block` 不在 `blocks` 里 |
| `source.net.shape` / `source.net.name` / `source.net.empty` / `source.net.pin_empty` | error | 网络形状不对 / 没名字 / 没有引脚 / 空端点 |
| `source.net.single` | error | 只有一个端点又没标 `noConnect`（不知道该不该接，不替你猜） |
| `source.net.nc_multi` | error | `noConnect` 却写了多个端点 |
| `source.net.endpoint` | error | 端点不是 `位号.引脚号` |
| `source.net.unknown_ref` | error | 端点指向不存在的位号 |
| `source.pin.multi_net` | error | 同一引脚出现在多个网络里 |
| `source.port.unknown` / `source.power_net.unknown` | error | 端口 / 电源网映射不完整 |
| `source.block.shape` / `source.block.name` / `source.block.partial_box` | error / warning | 块形状不对 / 无名 / 只给了 origin 或 size 之一 |
| `source.block.unknown_ref` | error | 块里写了不存在的位号 |

## 出图与建板

```bash
# 1) 出图（模型 → .kicad_sch / .kicad_pro / design-plan.md）
node scripts/emit-from-source.mjs --project <工程> --out <目录> [--force] [--json]

# 2) 走工具时（DSH 里）
ecad_sch_emit   projectDir=<工程> outDir=<目录>     # 写盘，附验收与端点对账
ecad_design     projectDir=<工程>                   # 没有 .kicad_sch 但有模型时会自动先出图，再建板
```

自动构建与旧工具的口径：有 `source.project.json`（工程根、`hardware/` 或 `hardware/schematic` 任一处）就算「有图这一侧」，回合末自动构建与 `ecad_design` 都直接走 Web 端这条流水线，不会再要求 tscircuit 运行时；脏判定也认这三个位置，模型比产物新才会跑。`ecad_build` 只构建 tscircuit 源码，source 模式会直接指到 `ecad_sch_emit` / `ecad_design`，不会先让你装 730 MB 运行时。

端点对账口径：只看**两端以上**的网络（写出器只画这些），源里 `noConnect` 的单端网络不参与；比对的是「源声明的端点集合」与「kicad-cli 导出的网表端点集合」，两边都要一条不差，否则 `parity.ok=false` 并点名前 6 个差异端点。

## 三个坑（实测踩到，先记住）

1. **`powerNets` 现在会让写出器在最后一步抛错。** 声明 `"powerNets": { "VCC": "power:VCC" }` 后，写出器要求每个电源网真的换成电源符号；替换失败只记一条 warning，但 `builder.render` 的 `POWER_SYMBOLS_REQUIRED` 是硬校验，即使传了 `powerLibraryPath` 也可能在渲染时抛 `VCC: 0 power symbols, 2 unconverted labels`。**手写模型默认不要写 `powerNets`**：用普通本地标签、网络名写 `VCC`/`GND` 就能过 8 条判据。等电源符号替换的降级路径修好再开这个字段。
2. **KiCad 10 的接插件库叫 `Connector_Generic`，不是 `Connector`。** 写 `Connector:Conn_01x02` 会在符号解析阶段失败（不是自检能抓到的问题，报到时是「符号找不到」）。
3. **共位引脚要按符号的真实引脚表写全。** `STM32F103C8Tx` 的 VSS（23/35/47）在符号里共位，kicad-cli 会把它们并进同一网络；如果源里只写一个 VSS，端点对账会判「源缺端点」。写全三个即可（VDD 24/36 不共位，未接时会各自出现在 `unconnected-(...)` 里）。

## 产物与稳定性

- 产物三件：`<outDir>/<projectName>.kicad_sch`、同名 `.kicad_pro`、`design-plan.md`（按块列器件与网络）。
- 同一份模型重复写出**逐字节一致**（uuid 用稳定派生值），所以可以拿 hash 做回归；注意 `kicad-cli` 导网表会在产物目录顺手写 `.kicad_prl`，做字节比对要在导网表之前。
- 写出器会报 `LABEL_LEAD_SHORT` 这类版面提示，是 builder 的警告，不影响网表。
