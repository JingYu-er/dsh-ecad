# 来源与许可（技术事实，不含推断）

## 这份代码是什么

`builder.js` 与 `grid-check-BgWU7a8j.js` 是华秋 KiCad 原理图插件的构建器（builder）产物，
被原样复制进本仓库供 dsh-ecad 生成 KiCad 原理图使用。
除下方「本仓库本地补丁」一节记录的一处说明文字摆位改动外，字节未做修改。

- 包名：`@huaqiu/dsh-tool-kicad-schematic-gen`
- 版本：0.7.32（与 0.6.20 的 builder 产物字节一致，均为 2026-10-26 16:15 构建）
- 上游仓库：https://github.com/Huaqiu-Electronics/dsh-pcb-eda （public）
- 包入口 `./builder` → `lib/builder.js`；其唯一相对依赖是 `lib/grid-check-BgWU7a8j.js`
- 复制来源：npm tarball `dsh-tool-kicad-schematic-gen-0.7.32.tgz` 的 `package/lib/`
- 复制日期：2026-12-04

## 文件指纹（sha256）

| 文件 | 字节 | sha256 |
|---|---|---|
| `builder.js` | 55949 | `f6974f1d8e65d27dbf7c4e8024cc554ed9a071b556703f88137879579ed93fc8` |
| `grid-check-BgWU7a8j.js` | 76142 | `3d82ea60a3a66bf366b1aee2018e590563e1e4f492429cc53094b711a6e5e6c3` |
| `builder.d.ts` | 18914 | `0de20e33242ff5835caef0576113870b6107cd9ee6a4b7c4db2af62c824d4f07` |

## 本仓库本地补丁（唯一一处）

`grid-check-BgWU7a8j.js` 在复制后被打了**一处**本地补丁（2026-12-06）：功能框里的中文说明文字
从「框底向上堆」改成「框内左上角、标题下方起排」。

| | 表达式 |
|---|---|
| 旧 | `DESCRIPTION_Y = y2 - descriptionBottom - (lines - 1) * lineHeight` |
| 新 | `DESCRIPTION_Y = y1 + titleOffset + lineHeight`（= 6.35，仍在 1.27 栅格上），随后逐行 +`lineHeight` |

- 顺带加了 `wrapFrameText(text, width)`：一行装不下时按「框宽 - 2*inset」折行，说明不越出框宽。
- `frame-style.json` 删掉了 `descriptionBottom` 键（新摆位不再需要它），`loadFlatTemplates` 的键校验清单同步收缩。
- 尺寸守卫从「框底留 descriptionBottom」改成「末行下面至少留一个 inset」，比原来略松，不会因为新摆位误报。
- `builder.js` 未改，字节仍与上游一致。

## 许可

- 上游仓库：GitHub `license.spdx_id = "MIT"`，仓库根有 `LICENSE`（MIT License, Copyright (c) 2026 深圳华秋智联股份有限公司）
- npm 上 `0.7.32` 的元数据：`"license": "MIT"`
- 本机安装的 0.6.20 副本的 `package.json` 未写 license 字段、目录内也没有 LICENSE 文件——是打包遗漏，不是另一个许可
- 同仓库根 `LICENSE` 全文见本目录 `LICENSE`

## 为什么复制而不是引用

1. 不依赖用户装了华秋 EDA：插件自足。
2. 版本锁死：上游改 API 时，本仓库的契约测试会先失败，而不是在用户面板里运行时报错。
3. 该包 `./builder` 入口不 import `@deepseek-ai/cordis`、`dsh-tools`、`sharp`、`pdfjs-dist`
   （这些只出现在 `lib/index.js`），因此可独立引入。
4. `builder.js` 内没有 `import.meta` / `__dirname` / `fileURLToPath`，不按自身路径找资源；
   符号库路径、模板目录、输出目录全部由调用方传参，所以换目录行为不变。

## 升级方法

替换上述两个文件 + 更新本文件的指纹表 + 跑 `node test/vendor-builder-units.test.mjs`。
除上面那一处已记录的本地补丁外，不要手改这两个文件——一改就不再是"原样复制"，许可与可替换性都要重谈。
升级上游时若上游仍是旧摆位，需要把该补丁重新打一遍，并同步本文件的指纹表与 `src/engine/schematic/upstream.ts`。
