/**
 * 符号来源解析的离线单测：数据是本机只读的 KiCad 10 官方库与参考子集，不改其内容；
 * 需要可控的库时在系统临时目录建一个，用完即删。
 *
 * 断言的着力点：
 *   · 命中落在文件内容上（(symbol "Name"），而不是文件存在
 *   · 子集优先、官方库兜底的顺序；env 一变缓存不能粘住旧结论
 *   · 未命中的原因足以让调用方判断该补符号、还是该装库
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { findSymbol, kicadSymbolDirs, subsetSymbolFile } from "../lib/engine/schematic/symbol-map.js";
import { hostKicadSkip } from "./fixtures/kicad-host.mjs";

function withEnv(vars, body) {
  const saved = new Map();
  for (const [key, value] of Object.entries(vars)) {
    saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return body();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** 走机器默认配置的用例：先清掉可能干扰的 env。 */
function withDefaults(body) {
  return withEnv({ ECAD_SYMBOL_SUBSET: undefined, KICAD_SYMBOL_DIR: undefined }, body);
}

test("Device:R 命中参考子集，且文件里确实有这条 symbol 记录", hostKicadSkip("本机没有 KiCad 符号库（CI 跳过）"), () => {
  withDefaults(() => {
    const subset = subsetSymbolFile();
    assert.ok(fs.existsSync(subset), "本机缺少参考符号子集：" + subset);
    const lookup = findSymbol("Device:R");
    assert.ok(lookup.found !== null, "Device:R 应当命中");
    assert.equal(lookup.found.source, "subset", "子集里有 R，应当优先命中子集");
    assert.equal(lookup.found.symbolName, "R");
    assert.ok(lookup.found.libraryPath.endsWith(".kicad_sym"), "命中路径必须是 .kicad_sym 文件");
    assert.ok(
      fs.readFileSync(lookup.found.libraryPath, "utf8").includes('(symbol "R"'),
      "命中文件里必须真的有 (symbol \"R\"",
    );
  });
});

test("Device:LED 子集没有，回落到官方 Device.kicad_sym", hostKicadSkip("本机没有 KiCad 符号库（CI 跳过）"), () => {
  withDefaults(() => {
    const lookup = findSymbol("Device:LED");
    assert.ok(lookup.found !== null, "Device:LED 应当命中");
    assert.equal(lookup.found.source, "kicad");
    assert.ok(lookup.found.libraryPath.endsWith("Device.kicad_sym"), "应当落在官方 Device.kicad_sym");
    assert.ok(fs.readFileSync(lookup.found.libraryPath, "utf8").includes('(symbol "LED"'));
  });
});

test("Connector_Generic:Conn_01x04 命中官方连接器库", hostKicadSkip("本机没有 KiCad 符号库（CI 跳过）"), () => {
  withDefaults(() => {
    const lookup = findSymbol("Connector_Generic:Conn_01x04");
    assert.ok(lookup.found !== null, "Conn_01x04 应当命中");
    assert.equal(lookup.found.source, "kicad");
    assert.ok(lookup.found.libraryPath.endsWith("Connector_Generic.kicad_sym"));
    assert.ok(fs.readFileSync(lookup.found.libraryPath, "utf8").includes('(symbol "Conn_01x04"'));
  });
});

test("Device:Q_NPN_BCE 库与子集都没有：报 symbol-missing，不是 library-missing", hostKicadSkip("本机没有 KiCad 符号库（CI 跳过）"), () => {
  // 取证：Device.kicad_sym 里只有 Q_NPN / Q_NPN_BRT / Q_NPN_CurrentMirror / Q_NPN_Darlington
  // 这些派生名，全文没有 Q_NPN_BCE；子集也没有。属于"库在、符号不在"。
  withDefaults(() => {
    const lookup = findSymbol("Device:Q_NPN_BCE");
    assert.equal(lookup.found, null);
    assert.equal(lookup.reason, "symbol-missing");
    assert.ok(
      lookup.searched.some((entry) => entry.endsWith("Device.kicad_sym")),
      "搜索列表里应当有官方 Device.kicad_sym",
    );
    assert.ok(lookup.searched.includes(subsetSymbolFile()), "子集也是查过的");
  });
});

test("NoSuchLib:Whatever 没有任何同名库文件：library-missing", () => {
  withDefaults(() => {
    const lookup = findSymbol("NoSuchLib:Whatever");
    assert.equal(lookup.found, null);
    assert.equal(lookup.reason, "library-missing");
    assert.ok(lookup.searched.length >= 2, "至少要有子集与官方库两个候选");
    assert.ok(
      lookup.searched.every((entry) => entry.endsWith(".kicad_sym")),
      "搜索列表只应包含 .kicad_sym 候选",
    );
    assert.ok(
      lookup.searched.some((entry) => entry.endsWith("NoSuchLib.kicad_sym")),
      "应当按库名拼出过 NoSuchLib.kicad_sym",
    );
  });
});

test("ECAD_SYMBOL_SUBSET 指向不存在的文件时仍回落到官方库", hostKicadSkip("本机没有 KiCad 符号库（CI 跳过）"), () => {
  const bogus = path.join(os.tmpdir(), "ecad-symbol-subset-does-not-exist.kicad_sym");
  fs.rmSync(bogus, { force: true });
  withEnv({ ECAD_SYMBOL_SUBSET: bogus, KICAD_SYMBOL_DIR: undefined }, () => {
    assert.equal(subsetSymbolFile(), bogus, "env 应当覆盖默认子集");
    const lookup = findSymbol("Device:R");
    assert.ok(lookup.found !== null, "子集缺失不该让官方库也失效");
    assert.equal(lookup.found.source, "kicad");
    assert.ok(lookup.found.libraryPath.endsWith("Device.kicad_sym"));
    assert.ok(lookup.searched.includes(bogus), "搜索列表里要留下那个不存在的子集路径");
  });
});

test("同一个 libId 两次调用返回同一个 libraryPath", hostKicadSkip("本机没有 KiCad 符号库（CI 跳过）"), () => {
  withDefaults(() => {
    const first = findSymbol("Device:LED");
    const second = findSymbol("Device:LED");
    assert.ok(first.found !== null && second.found !== null);
    assert.equal(second.found.libraryPath, first.found.libraryPath);
    assert.equal(second.found.source, first.found.source);
  });
});

test("没有冒号的 libId 直接判非法，不去碰磁盘", () => {
  const lookup = findSymbol("DeviceLED");
  assert.equal(lookup.found, null);
  assert.equal(lookup.reason, "bad-lib-id");
  assert.deepEqual(lookup.searched, []);
});

test("同名前缀不算命中：库里有 Widget_0_1 不代表有 Widget", hostKicadSkip("本机没有 KiCad 符号库（CI 跳过）"), () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ecad-symbols-"));
  try {
    fs.writeFileSync(
      path.join(dir, "Custom.kicad_sym"),
      '(kicad_symbol_lib\n  (symbol "Widget_0_1")\n  (symbol "Gadget")\n)\n',
    );
    withEnv({ KICAD_SYMBOL_DIR: dir, ECAD_SYMBOL_SUBSET: undefined }, () => {
      assert.equal(kicadSymbolDirs()[0], dir, "env 指定的目录必须排在最前");
      const gadget = findSymbol("Custom:Gadget");
      assert.ok(gadget.found !== null, "Custom:Gadget 应当命中");
      assert.equal(gadget.found.libraryPath, path.join(dir, "Custom.kicad_sym"));
      const widget = findSymbol("Custom:Widget");
      assert.equal(widget.found, null, "Widget_0_1 不能当作 Widget");
      assert.equal(widget.reason, "symbol-missing");
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("preferSubset:false 时跳过子集，直接去官方库", hostKicadSkip("本机没有 KiCad 符号库（CI 跳过）"), () => {
  withDefaults(() => {
    const lookup = findSymbol("Device:R", { preferSubset: false });
    assert.ok(lookup.found !== null);
    assert.equal(lookup.found.source, "kicad");
    assert.ok(lookup.found.libraryPath.endsWith("Device.kicad_sym"));
    assert.ok(!lookup.searched.includes(subsetSymbolFile()), "跳过子集时不该把它记进搜索列表");
  });
});
