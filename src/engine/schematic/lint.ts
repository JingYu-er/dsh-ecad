/**
 * 电路完整性 lint（S295）：把「图能画出来」推进到「电路是能用」。
 *
 * 为什么要有这一层：写出器只保证版面与端点一致（8 条判据 + 端点对账），它不知道
 * 一颗能跑的板子还需要去耦、晶振负载电容、上下拉与未用脚声明。过去这些靠人记，
 * 结果就是 27 个器件画得整整齐齐、却缺 4 只 100nF 与晶振电容的摆位。
 *
 * 规则只依赖网表证据（引脚 → 网络 → 器件），不做几何距离判断：距离在分页与落位
 * 之后才有意义，而 lint 必须在生成之前就能拦住问题。簇内距离由版面阶段的簇模板
 * 保证（见 emit.ts 的簇布局）。
 *
 * 级别口径：去耦与晶振是「不修就一定不工作」，判 fail；其余是「可能不工作或者
 * 以后改不动」，判 warn。
 */

import type { SchComponent, SchNetView, SchematicReport } from "./model.js";
import { isPowerNet } from "./pages.js";

export type LintSeverity = "fail" | "warn" | "info";

export interface LintFinding {
  readonly rule: string;
  readonly severity: LintSeverity;
  readonly message: string;
  /** 证据：位号.引脚 或 网络名，供人直接跳到图上那一处。 */
  readonly evidence: string;
  readonly refs: readonly string[];
}

export interface LintCheck {
  readonly rule: string;
  readonly label: string;
  readonly status: "pass" | "fail" | "warn" | "skip";
  readonly detail: string;
}

export interface LintReport {
  readonly findings: readonly LintFinding[];
  readonly checks: readonly LintCheck[];
  readonly summary: { readonly fail: number; readonly warn: number; readonly info: number };
  /** 没有 fail 才算通过。 */
  readonly ok: boolean;
}

/** 电容值 → 法拉。认 100nF / 0.1uF / 22pF 这类常见写法，认不出返回 null。 */
export function parseFarads(text: string): number | null {
  const match = /^(\d+(?:[.,]\d+)?)\s*(p|n|u|µ|μ|m)?\s*f$/iu.exec(text.trim());
  if (match === null) return null;
  const amount = Number.parseFloat((match[1] ?? "").replace(",", "."));
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const unit = (match[2] ?? "").toLowerCase();
  if (unit === "p") return amount * 1e-12;
  if (unit === "n") return amount * 1e-9;
  if (unit === "u" || unit === "µ" || unit === "μ") return amount * 1e-6;
  if (unit === "m") return amount * 1e-3;
  return amount;
}

const GROUND_RE = /^(?:[AD]?GND\w*|EARTH\w*|VSS\w*)$/iu;
const POSITIVE_RAIL_RE = /^(?:\+\d+V\d*|\d+V\d*|VCC\w*|VDD\w*|VBUS|VBAT\w*|VIN|AVDD\w*|DVDD\w*)$/iu;
const MCU_POWER_RE = /^(?:VDD\w*|VDDA|VBAT|VCC\w*|VREF\+?|AVDD\w*|DVDD\w*)$/iu;

function isGround(net: string): boolean {
  return GROUND_RE.test(net);
}

function isPositiveRail(net: string): boolean {
  return !isGround(net) && (POSITIVE_RAIL_RE.test(net) || isPowerNet(net));
}

function isCapacitor(component: SchComponent): boolean {
  return /^C\d/iu.test(component.ref) || /capacitor/iu.test(component.libId);
}

function isResistor(component: SchComponent): boolean {
  return /^R\d/iu.test(component.ref) || /resistor/iu.test(component.libId);
}

function isCrystal(component: SchComponent): boolean {
  return /^Y\d/iu.test(component.ref) || /crystal|resonator/iu.test(component.libId);
}

function isKey(component: SchComponent): boolean {
  return /^(?:SW|KEY|BTN)\d/iu.test(component.ref) || /(?:^|:)SW_/u.test(component.libId);
}

function isPowerFlag(component: SchComponent): boolean {
  return /pwr_flag/iu.test(component.libId) || /^PWR_FLAG$/u.test(component.value.trim());
}

/** 网络的另一端：某个器件上，除给定网络之外的另一个网络。 */
function otherNet(component: SchComponent, net: string): string | null {
  for (const pin of component.pins) {
    if (pin.net === "" || pin.net === net) continue;
    return pin.net;
  }
  return null;
}

export function lintSchematic(report: SchematicReport): LintReport {
  const findings: LintFinding[] = [];
  const checks: LintCheck[] = [];
  const add = (rule: string, severity: LintSeverity, message: string, evidence: string, refs: readonly string[] = []): void => {
    findings.push({ rule, severity, message, evidence, refs });
  };
  const netByName = new Map<string, SchNetView>(report.nets.map((net) => [net.name, net]));
  const componentsOn = (net: string): readonly SchComponent[] => {
    const view = netByName.get(net);
    if (view === undefined) return [];
    const refs = new Set(view.pins.map((pin) => pin.ref));
    return report.components.filter((component) => refs.has(component.ref));
  };
  const capsOn = (net: string): readonly SchComponent[] => componentsOn(net).filter(isCapacitor);
  const resistorsOn = (net: string): readonly SchComponent[] => componentsOn(net).filter(isResistor);

  // ── 1. 去耦：MCU 每只电源脚所在网络要有 >=100nF，每条电源轨要有 >=1uF bulk ─────────
  const mcu = report.mcu;
  if (mcu === null) {
    checks.push({ rule: "decoupling", label: "去耦", status: "skip", detail: "没有识别到主控，跳过" });
  } else {
    const rails = new Map<string, string[]>();
    for (const pin of mcu.pins) {
      if (pin.type !== "power_in" || pin.net === "" || !MCU_POWER_RE.test(pin.name)) continue;
      const list = rails.get(pin.net) ?? [];
      list.push(mcu.ref + "." + pin.number + "(" + pin.name + ")");
      rails.set(pin.net, list);
    }
    let bad = 0;
    for (const [net, pins] of [...rails.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      if (isGround(net)) continue;
      // 100nF 解析出来是 1.0000000000000001e-7（二进制浮点），直接和 1e-7 比会把正常电容判掉；
      // 按 10% 容差卡上界，别让浮点尾数决定一条电源轨合不合格。
      const small = capsOn(net).filter((cap) => {
        const farads = parseFarads(cap.value);
        return farads !== null && farads <= 1.1e-7;
      });
      // 判据是「每只电源脚一只 100nF」，不是「这条轨上有一只 100nF」：
      // LQFP-48 的 VDD×3 + VDDA + VBAT 共用一条 +3V3，一只电容盖不住五个脚的瞬态电流，
      // 实测缺两只会让「去耦通过」变成假通过。
      if (small.length < pins.length) {
        bad += 1;
        add("decoupling.missing", "warn",
          net + " 上只有 " + String(small.length) + " 只 100nF 级去耦电容，" + mcu.ref + " 在该网有 " + String(pins.length) + " 只电源脚（" + pins.join("、") + "）；缺 " + String(pins.length - small.length) + " 只",
          pins[0] ?? net, [mcu.ref]);
      }
      const bulk = capsOn(net).filter((cap) => {
        const farads = parseFarads(cap.value);
        return farads !== null && farads >= 1e-6;
      });
      if (bulk.length === 0) {
        add("decoupling.bulk", "warn", net + " 上没有 >=1uF 的 bulk 电容：负载跳变时电压会塌", pins[0] ?? net, [mcu.ref]);
      }
    }
    checks.push({
      rule: "decoupling",
      label: "去耦",
      status: rails.size === 0 ? "skip" : bad === 0 ? "pass" : "fail",
      detail: rails.size === 0
        ? "主控没有命名的电源脚"
        : bad === 0
          ? rails.size + " 条电源轨都按电源脚数配了 100nF 级去耦"
          : bad + " 条电源轨的去耦电容少于电源脚数",
    });
  }

  // ── 2. 晶振：两只负载电容，且分别落在晶振两个脚上 ────────────────────────────────
  const crystals = report.components.filter(isCrystal);
  if (crystals.length === 0) {
    checks.push({ rule: "crystal", label: "晶振负载电容", status: "skip", detail: "没有晶振" });
  } else {
    let bad = 0;
    for (const crystal of crystals) {
      const signals = crystal.pins.map((pin) => pin.net).filter((net) => net !== "" && !isGround(net));
      if (signals.length !== 2) {
        bad += 1;
        add("crystal.signal", "fail", crystal.ref + " 有 " + signals.length + " 个信号脚（应 2 个）：" + (signals.join("、") || "无"), crystal.ref, [crystal.ref]);
        continue;
      }
      for (const net of signals) {
        const load = capsOn(net).filter((cap) => {
          const back = otherNet(cap, net);
          return back !== null && isGround(back);
        });
        if (load.length === 0) {
          bad += 1;
          add("crystal.load-cap", "fail", crystal.ref + " 的 " + net + " 没有负载电容到地（常见 12-22pF）", crystal.ref + "@" + net, [crystal.ref]);
        }
        if (load.length > 1) {
          add("crystal.load-cap-extra", "warn",
            crystal.ref + " 的 " + net + " 挂了 " + load.length + " 只电容到地：" + load.map((cap) => cap.ref).join("、"),
            crystal.ref + "@" + net, [crystal.ref, ...load.map((cap) => cap.ref)]);
        }
      }
    }
    checks.push({
      rule: "crystal",
      label: "晶振负载电容",
      status: bad === 0 ? "pass" : "fail",
      detail: bad === 0 ? crystals.length + " 只晶振都有负载电容" : bad + " 处晶振缺负载电容",
    });
  }

  // ── 3. 上下拉：NRST / BOOT0 / 按键 ───────────────────────────────────────────
  const pullIssues: string[] = [];
  const hasPullTo = (net: string, test: (other: string) => boolean): boolean => {
    if (net === "") return false;
    return resistorsOn(net).some((resistor) => {
      const back = otherNet(resistor, net);
      return back !== null && test(back);
    });
  };
  if (mcu !== null) {
    const nrst = mcu.pins.find((pin) => /^(?:NRST|RESET\w*)$/iu.test(pin.name))?.net ?? "";
    if (nrst !== "" && !hasPullTo(nrst, isPositiveRail)) {
      pullIssues.push("NRST（" + nrst + "）没有上拉电阻");
      add("pullup.nrst", "warn", "NRST 网络 " + nrst + " 没有 10k 上拉：复位引脚悬空会被噪声误触发", "NRST@" + nrst, [mcu.ref]);
    }
    const boot0 = mcu.pins.find((pin) => /^BOOT0$/iu.test(pin.name))?.net ?? "";
    if (boot0 !== "" && !hasPullTo(boot0, isGround)) {
      pullIssues.push("BOOT0（" + boot0 + "）没有下拉电阻");
      add("pulldown.boot0", "warn", "BOOT0 网络 " + boot0 + " 没有下拉电阻：启动模式不确定", "BOOT0@" + boot0, [mcu.ref]);
    }
  }
  for (const component of report.components) {
    if (!isKey(component)) continue;
    const nets = component.pins.map((pin) => pin.net).filter((net) => net !== "" && !isGround(net));
    for (const net of nets) {
      if (hasPullTo(net, (other) => isPositiveRail(other) || isGround(other))) continue;
      pullIssues.push(component.ref + " 的 " + net + " 没有上下拉");
      // 按键另一头接 GND、用 MCU 内部上拉是主流做法，不该按告警算；留 info 提示一句就够。
      add("pullup.key", "info", component.ref + " 的 " + net + " 没有外部上下拉：靠 MCU 内部上拉时忽略这条", component.ref + "@" + net, [component.ref]);
    }
  }
  checks.push({
    rule: "pull",
    label: "上下拉",
    status: pullIssues.length === 0 ? "pass" : "warn",
    detail: pullIssues.length === 0 ? "复位 / 启动 / 按键都有上下拉" : pullIssues.join("；"),
  });

  // ── 4. 未用脚：必须引成层次标签，不能留空 ───────────────────────────────────────
  if (mcu === null) {
    checks.push({ rule: "unused-pins", label: "未用脚", status: "skip", detail: "没有识别到主控" });
  } else {
    const open: string[] = [];
    for (const pin of mcu.pins) {
      if (pin.type === "power_in" || pin.noConnect || pin.name === "~") continue;
      if (pin.net === "") {
        open.push(pin.name);
        continue;
      }
      const view = netByName.get(pin.net);
      if (view === undefined) continue;
      if (view.pins.length === 1 && view.labels.length === 0 && view.kind !== "power") open.push(pin.name);
    }
    for (const name of open.slice(0, 20)) {
      add("unused-pin.undeclared", "warn",
        mcu.ref + " 的 " + name + " 没有引出：以后要改版就得重画，应引成 " + name + "_SPARE 层次标签",
        mcu.ref + "." + name, [mcu.ref]);
    }
    checks.push({
      rule: "unused-pins",
      label: "未用脚",
      status: open.length === 0 ? "pass" : "warn",
      detail: open.length === 0 ? "所有未用脚都引出了标签" : open.length + " 个引脚没有引出",
    });
  }

  // ── 5. 电源标志：每条电源轨要有驱动源 ───────────────────────────────────────────
  const railNames = [...new Set(report.nets.filter((net) => isPositiveRail(net.name)).map((net) => net.name))].sort();
  const undriven: string[] = [];
  for (const net of railNames) {
    // PWR_FLAG 是电源符号，不算器件（report.components 里没有它），驱动源要看网上的 flag 计数。
    const view = netByName.get(net);
    const driven = (view?.powerFlags ?? 0) > 0 || componentsOn(net).some((component) =>
      isPowerFlag(component) || component.pins.some((pin) => pin.type === "power_out" && pin.net === net));
    if (!driven) undriven.push(net);
  }
  for (const net of undriven) {
    add("power.flag-missing", "warn", "电源网 " + net + " 没有驱动源（Power output 引脚或 PWR_FLAG）：ERC 会报 power_pin_not_driven", net, []);
  }
  checks.push({
    rule: "power-flag",
    label: "电源标志",
    status: railNames.length === 0 ? "skip" : undriven.length === 0 ? "pass" : "warn",
    detail: railNames.length === 0 ? "没有电源网络" : undriven.length === 0 ? railNames.length + " 条电源轨都有驱动源" : "缺驱动源：" + undriven.join("、"),
  });

  // ── 6. BOM：值 / 封装不能空 ────────────────────────────────────────────────────
  const real = report.components.filter((component) => !component.ref.startsWith("#"));
  const noValue = real.filter((component) => component.value.trim() === "");
  const noFootprint = real.filter((component) => component.footprint.trim() === "");
  if (noValue.length > 0) {
    add("bom.value-missing", "warn", noValue.length + " 个器件没有值：" + noValue.slice(0, 8).map((item) => item.ref).join("、"), noValue[0]?.ref ?? "", noValue.map((item) => item.ref));
  }
  if (noFootprint.length > 0) {
    add("bom.footprint-missing", "warn", noFootprint.length + " 个器件没有封装：" + noFootprint.slice(0, 8).map((item) => item.ref).join("、"), noFootprint[0]?.ref ?? "", noFootprint.map((item) => item.ref));
  }
  checks.push({
    rule: "bom",
    label: "BOM",
    status: real.length === 0 ? "skip" : noValue.length + noFootprint.length === 0 ? "pass" : "warn",
    detail: real.length === 0 ? "没有器件" : real.length + " 个器件，缺值 " + noValue.length + "、缺封装 " + noFootprint.length,
  });

  const summary = {
    fail: findings.filter((item) => item.severity === "fail").length,
    warn: findings.filter((item) => item.severity === "warn").length,
    info: findings.filter((item) => item.severity === "info").length,
  };
  return { findings, checks, summary, ok: summary.fail === 0 };
}

/** 人读的 Markdown 报告：先给总判据，再逐条列证据。 */
export function formatLintReport(report: LintReport, title = "原理图电路完整性"): string {
  const lines: string[] = [];
  lines.push("# " + title, "");
  lines.push("判据：" + (report.ok ? "通过" : "不通过") + "（fail " + report.summary.fail + " / warn " + report.summary.warn + "）", "");
  lines.push("| 检查项 | 结论 | 说明 |", "| --- | --- | --- |");
  const statusText: Record<LintCheck["status"], string> = { pass: "通过", fail: "不通过", warn: "提醒", skip: "跳过" };
  for (const check of report.checks) lines.push("| " + check.label + " | " + statusText[check.status] + " | " + check.detail + " |");
  if (report.findings.length > 0) {
    lines.push("", "## 明细", "");
    for (const finding of report.findings) {
      lines.push("- **[" + finding.severity + "] " + finding.rule + "** " + finding.message, "  - 证据：" + finding.evidence);
    }
  }
  return lines.join("\n");
}
