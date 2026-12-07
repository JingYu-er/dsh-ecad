/**
 * pages.ts 单测：根图纸要能被 sexpr 解析、sheet/属性/端口对得上页规格、坐标在栅格上，
 * planPages 的端口只留跨页共享的网络。逐条只验证一件事，坏掉时能直接定位。
 *
 * 注意 parseSexpr 的返回语义：它返回顶层列表的"元素表"（version、paper、sheet ...），
 * 不是包一层根节点，所以下面的 doc 就是顶层元素数组，childrenOf(doc, "sheet") 直接用。
 */
import assert from "node:assert/strict"
import { test } from "node:test"

import { buildRootSheet, planPages } from "../lib/engine/schematic/pages.js"
import { parseSexpr, childrenOf, childOf, atomOf } from "../lib/engine/schematic/sexpr.js"
import { checkSchematicText } from "../lib/engine/schematic/gate.js"

const GRID = 1.27
const isGrid = (value) => Math.abs(value - Math.round(value / GRID) * GRID) < 1e-6

function spec(name, file, ports, description) {
  return { name, description: description ?? name + " 功能块", file, ports }
}

function propsOf(node) {
  const map = new Map()
  for (const property of childrenOf(node, "property")) map.set(atomOf(property, 1), atomOf(property, 2))
  return map
}

function boxes(doc) {
  return childrenOf(doc, "sheet").map((sheet) => {
    const at = childOf(sheet, "at")
    const size = childOf(sheet, "size")
    return {
      x: Number(atomOf(at, 1)),
      y: Number(atomOf(at, 2)),
      w: Number(atomOf(size, 1)),
      h: Number(atomOf(size, 2)),
    }
  })
}

const THREE_PAGES = [
  spec("MCU", "mcu.kicad_sch", [{ name: "SDA", direction: "bidirectional" }], "主控与调试口"),
  spec("NFC", "nfc.kicad_sch", [{ name: "SDA", direction: "bidirectional" }], "近场天线与标签"),
  spec("Power", "power.kicad_sch", [], "电源与保护"),
]

test("根图纸能被 parseSexpr 解析，sheet 记录数等于页数", () => {
  const doc = parseSexpr(buildRootSheet({ projectName: "D_NFC", pages: THREE_PAGES }))
  assert.ok(Array.isArray(doc), "parseSexpr 返回顶层元素表")
  assert.equal(childrenOf(doc, "sheet").length, 3)
  assert.equal(childrenOf(doc, "sheet_instances").length, 1)
  // 两列排布后 3 页在 A4 里放得下（早先单列一到底才会升到 A2）。
  assert.equal(atomOf(childOf(doc, "paper"), 1), "A4")
  assert.equal(atomOf(childOf(childOf(doc, "title_block"), "title"), 1), "D_NFC")
})

test("每块 sheet 的 Sheetname/Sheetfile 与页规格一致，说明各占一条 text", () => {
  const doc = parseSexpr(buildRootSheet({ projectName: "D_NFC", pages: THREE_PAGES }))
  const sheets = childrenOf(doc, "sheet")
  const props = sheets.map(propsOf)
  assert.deepEqual(
    props.map((map) => map.get("Sheetname")),
    ["MCU", "NFC", "Power"],
  )
  assert.deepEqual(
    props.map((map) => map.get("Sheetfile")),
    ["mcu.kicad_sch", "nfc.kicad_sch", "power.kicad_sch"],
  )
  const texts = childrenOf(doc, "text")
  assert.equal(texts.length, 3, "一块功能块一条说明")
  assert.match(atomOf(texts[0], 1), /MCU/u)
  assert.match(atomOf(texts[0], 1), /主控与调试口/u)
})

test("端口覆盖共享网络，方向与页规格一致且贴左边框", () => {
  const pages = [
    spec("MCU", "mcu.kicad_sch", [
      { name: "SDA", direction: "bidirectional" },
      { name: "NFC_IRQ", direction: "input" },
    ]),
    spec("NFC", "nfc.kicad_sch", [
      { name: "SDA", direction: "bidirectional" },
      { name: "NFC_IRQ", direction: "output" },
    ]),
  ]
  const doc = parseSexpr(buildRootSheet({ projectName: "D_NFC", pages }))
  const sheets = childrenOf(doc, "sheet")
  const pinsOf = (sheet) =>
    childrenOf(sheet, "pin").map((pin) => {
      const at = childOf(pin, "at")
      return { name: atomOf(pin, 1), direction: atomOf(pin, 2), x: Number(atomOf(at, 1)), y: Number(atomOf(at, 2)) }
    })

  assert.deepEqual(
    pinsOf(sheets[0]).map((pin) => pin.name),
    ["SDA", "NFC_IRQ"],
  )
  assert.deepEqual(
    pinsOf(sheets[1]).map((pin) => [pin.name, pin.direction]),
    [
      ["SDA", "bidirectional"],
      ["NFC_IRQ", "output"],
    ],
  )
  assert.equal(pinsOf(sheets[0])[1].direction, "input")
  for (const pin of pinsOf(sheets[0])) assert.equal(pin.x, boxes(doc)[0].x, "端口必须贴在图纸左边框上")
})

test("planPages 每页端口 = 与其它页共享的网络，页内网络不进端口", () => {
  const { pages, pagePorts } = planPages([
    { name: "MCU", parts: ["U1", "C1"], nets: ["SDA", "MISO", "GND"] },
    { name: "NFC", parts: ["U2"], nets: ["SDA", "MOSI", "GND"] },
  ])
  assert.deepEqual(
    pages.map((page) => page.name),
    ["MCU", "NFC"],
  )
  assert.deepEqual(pagePorts.MCU, ["SDA"])
  assert.deepEqual(pagePorts.NFC, ["SDA"])
  const ports = Object.values(pagePorts).flat()
  assert.equal(ports.includes("MISO"), false, "MISO 只在 MCU 页，属页内局部标签")
  assert.equal(ports.includes("MOSI"), false, "MOSI 只在 NFC 页，属页内局部标签")
})

test("电源网一律不列端口，留给页内局部标签", () => {
  const nets = ["GND", "+3V3", "VCC", "VBUS", "5V", "SDA"]
  const { pagePorts } = planPages([
    { name: "A", parts: ["U1"], nets },
    { name: "B", parts: ["U2"], nets },
  ])
  assert.deepEqual(pagePorts.A, ["SDA"])
  assert.deepEqual(pagePorts.B, ["SDA"])
})

test("超 maxPartsPerPage 时同一功能块切多页，器件一个不丢", () => {
  const parts = ["U1", "U2", "U3", "U4", "U5"]
  const { pages } = planPages([{ name: "MCU", parts, nets: ["SDA"] }], { maxPartsPerPage: 2 })
  assert.equal(pages.length, 3)
  assert.deepEqual(
    pages.map((page) => page.name),
    ["MCU", "MCU_2", "MCU_3"],
  )
  assert.deepEqual(pages.flatMap((page) => page.parts), parts)
  assert.deepEqual(
    pages.map((page) => page.parts.length),
    [2, 2, 1],
  )
})

test("图纸框与端口都在 1.27mm 栅格上，且自上而下不重叠", () => {
  const doc = parseSexpr(buildRootSheet({ projectName: "D_NFC", pages: THREE_PAGES }))
  const list = boxes(doc)
  for (const box of list) {
    assert.ok(isGrid(box.x), "x 离格：" + box.x)
    assert.ok(isGrid(box.y), "y 离格：" + box.y)
    assert.ok(isGrid(box.w), "宽离格：" + box.w)
    assert.ok(isGrid(box.h), "高离格：" + box.h)
  }
  // 根图改成两列按列高择优后，y 不再单调递增；判据换成「任意两张图纸的框不相交」。
  for (let a = 0; a < list.length; a += 1) {
    for (let b = a + 1; b < list.length; b += 1) {
      const left = list[a]
      const right = list[b]
      const overlapX = left.x < right.x + right.w && right.x < left.x + left.w
      const overlapY = left.y < right.y + right.h && right.y < left.y + left.h
      assert.ok(!(overlapX && overlapY), "第 " + (a + 1) + " 张与第 " + (b + 1) + " 张图纸重叠")
    }
  }
  const sheets = childrenOf(doc, "sheet")
  sheets.forEach((sheet, index) => {
    const box = list[index]
    for (const pin of childrenOf(sheet, "pin")) {
      const at = childOf(pin, "at")
      const y = Number(atomOf(at, 2))
      assert.ok(isGrid(y), "端口 y 离格：" + y)
      assert.ok(y > box.y && y < box.y + box.h, "端口落在图纸框外：" + atomOf(pin, 1))
    }
  })
})

test("根图纸把每个端口接成 global_label：同名 sheet pin 不会自己互连", () => {
  const text = buildRootSheet({ projectName: "D_NFC", pages: THREE_PAGES })
  const labels = text.match(/\(global_label "([^"]+)"/gu) ?? []
  const expected = THREE_PAGES.reduce((total, page) => total + page.ports.length, 0)
  assert.equal(labels.length, expected, "每个端口都要有一条 global_label，否则跨页同名网络不会连起来")
  const names = new Set(labels.map((line) => line.slice(line.indexOf('"') + 1, line.lastIndexOf('"'))))
  for (const page of THREE_PAGES) {
    for (const port of page.ports) assert.ok(names.has(port.name), "端口缺 global_label：" + port.name)
  }
  const report = checkSchematicText(text, { blockCount: THREE_PAGES.length })
  const failed = report.checks.filter((check) => !check.passed)
  assert.deepEqual(
    failed.map((check) => check.id + "：" + check.detail),
    [],
  )
  assert.equal(report.ok, true)
})

test("空页表、空工程名、重复子页文件都在生成前报错", () => {
  assert.throws(() => buildRootSheet({ projectName: "X", pages: [] }), /至少要有一个子页/u)
  assert.throws(() => buildRootSheet({ projectName: " ", pages: THREE_PAGES }), /projectName 不能为空/u)
  assert.throws(
    () => buildRootSheet({ projectName: "X", pages: [spec("A", "a.kicad_sch", []), spec("B", "a.kicad_sch", [])] }),
    /子页文件名重复/u,
  )
})
