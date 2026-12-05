#!/usr/bin/env node
/**
 * 分页自证：真实工程的读图结果 → planPages → buildRootSheet → tmp/pages/root.kicad_sch。
 *
 * 为什么用真实工程而不是合成块：合成数据只能证明函数自洽，证明不了"D_NFC 的 blocks
 * 真的能分页"。子页本身由华秋 builder 产出，这里只拼根图纸，所以子页缺失时 kicad-cli
 * 报"找不到图纸文件"属预期，与根图纸语法错误要分开看。
 *
 * 用法：node scripts/pages-check.mjs [根图纸] [输出目录]
 */
import { mkdir, stat, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"

import { readSchematic } from "../lib/engine/schematic/model.js"
import { buildRootSheet, planPages } from "../lib/engine/schematic/pages.js"

const rootFile = resolve(process.argv[2] ?? "test/fixtures/kicad-10-d-nfc/D_NFC.kicad_sch")
const outDir = resolve(process.argv[3] ?? "tmp/pages")
const outFile = join(outDir, "root.kicad_sch")

const { report } = await readSchematic(rootFile)

// blocks 不带 nets，网络只能从 links 汇总：一条 link 触到哪个块，它的 nets 就算那个块的。
const netsOfBlock = new Map(report.diagram.blocks.map((block) => [block.id, new Set()]))
for (const link of report.diagram.links) {
  for (const id of [link.from, link.to]) {
    const set = netsOfBlock.get(id)
    if (set === undefined) continue
    for (const net of link.nets) set.add(net)
  }
}
const blocks = report.diagram.blocks.map((block) => ({
  name: block.label || block.id,
  parts: block.refs,
  nets: [...(netsOfBlock.get(block.id) ?? [])],
}))

const plan = planPages(blocks, { maxPartsPerPage: Number(process.env.MAX_PARTS_PER_PAGE ?? 40) })

// 页名直接当文件名会被端口名里的 "/" 之类打断，这里只留安全字符。
const sanitize = (name) =>
  name
    .trim()
    .replace(/[\\/:*?"<>|\s]+/gu, "_")
    .replace(/_+/gu, "_")
    .replace(/^_+|_+$/gu, "") || "page"

const pages = plan.pages.map((page) => ({
  name: page.name,
  description: page.name + " 功能块，含 " + String(page.parts.length) + " 个器件",
  file: sanitize(page.name) + ".kicad_sch",
  ports: (plan.pagePorts[page.name] ?? []).map((name) => ({ name, direction: "bidirectional" })),
}))

const text = buildRootSheet({ projectName: "D_NFC", pages })
await mkdir(dirname(outFile), { recursive: true })
await writeFile(outFile, text, "utf8")

const totalPorts = pages.reduce((sum, page) => sum + page.ports.length, 0)
console.log("读图来源：" + rootFile)
console.log("根图纸：" + outFile + "（" + String(text.length) + " 字节）")
console.log("功能块 " + String(blocks.length) + " 个 → 页 " + String(pages.length) + " 张，端口合计 " + String(totalPorts) + " 个")
pages.forEach((page, index) => {
  const parts = plan.pages[index].parts.length
  const names = page.ports.map((port) => port.name).join(", ") || "无"
  console.log("  - " + page.name + "（" + String(parts) + " 器件）端口 " + String(page.ports.length) + "：" + names)
})

// 子页在不在，决定 kicad-cli 失败该归到"缺子页"还是"根图纸语法错"。
const missing = []
for (const page of pages) {
  try {
    await stat(join(dirname(rootFile), page.file))
  } catch {
    missing.push(page.file)
  }
}
console.log(
  missing.length === 0
    ? "子页齐全，kicad-cli 的报错就只可能出在根图纸本身"
    : "缺子页 " + String(missing.length) + " 个（" + missing.join(", ") + "）：kicad-cli 会报找不到图纸文件，属预期",
)
console.log(
  "自证命令：D:/app/KiCad/10.0/bin/kicad-cli.exe sch export svg --output " + join(outDir, "svg") + " " + outFile,
)
