/**
 * 电源与地布线（S140）。
 *
 * 几何在 pcbnew 里算：焊盘坐标只有 KiCad 知道，搬回 TS 再算一遍等于重写一份
 * 封装几何。这里只生成脚本并解析脚本写回的 JSON。
 */
export interface RouteRequest {
  boardFile: string;
  powerNets: string[];
  powerWidthMm: number;
  planeNet: string;
  planeLayer: string;
  planeClearanceMm: number;
  keepTracks: boolean;
  /** 只算不写：默认预览，等避开障碍的布线器落地后再允许真正写板。 */
  dryRun?: boolean;
}

export interface RouteReport {
  ok: boolean;
  error: string;
  tracks: number;
  vias: number;
  nets: { net: string; pads: number; segments: number }[];
  plane: { net: string; layer: string; filled: boolean } | null;
  notes: string[];
}

export const DEFAULT_POWER_NETS = ["GND", "VCC", "VDD", "+3V3", "3V3", "+5V", "5V", "VBUS", "VSS"];



export interface GroundZonePlan {
  ok: boolean;
  error: string;
  text: string;
  net: string;
  netNumber: number;
  layer: string;
  rect: { x0: number; y0: number; x1: number; y1: number };
}

/** 在 `.kicad_pcb` 文本里补一块 GND 铺铜区（填充交给 pcbnew 的 ZONE_FILLER）。 */
export function appendGroundZone(
  pcbText: string,
  bounds: { x0: number; y0: number; x1: number; y1: number },
  options: { net?: string; layer?: string; marginMm?: number } = {},
): GroundZonePlan {
  const net = options.net ?? "GND";
  const layer = options.layer ?? "B.Cu";
  const margin = options.marginMm ?? 0.5;
  const escaped = net.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const numbered = new RegExp('\\(net\\s+(\\d+)\\s+"' + escaped + '"\\)', "u").exec(pcbText);
  const bare = new RegExp('\\(net\\s+"' + escaped + '"\\)', "u").test(pcbText);
  if (numbered === null) {
    const reason = bare
      ? "网络表里只有网络名、没有编号（tscircuit 导出的格式），暂时无法写入铺铜区；GND 先用加粗走线连接"
      : "板子里没有网络：" + net;
    return { ok: false, error: reason, text: pcbText, net, netNumber: 0, layer, rect: { x0: 0, y0: 0, x1: 0, y1: 0 } };
  }
  const netNumber = Number(numbered[1]);
  const rect = { x0: bounds.x0 + margin, y0: bounds.y0 + margin, x1: bounds.x1 - margin, y1: bounds.y1 - margin };
  const zone = [
    "  (zone",
    '    (net ' + String(netNumber) + ')',
    '    (net_name "' + net + '")',
    '    (layer "' + layer + '")',
    "    (hatch edge 0.5)",
    "    (connect_pads yes)",
    "    (min_thickness 0.25)",
    "    (fill yes (thermal_gap 0.5) (thermal_bridge_width 0.5))",
    "    (polygon",
    "      (pts",
    "        (xy " + rect.x0.toFixed(3) + " " + rect.y0.toFixed(3) + ")",
    "        (xy " + rect.x1.toFixed(3) + " " + rect.y0.toFixed(3) + ")",
    "        (xy " + rect.x1.toFixed(3) + " " + rect.y1.toFixed(3) + ")",
    "        (xy " + rect.x0.toFixed(3) + " " + rect.y1.toFixed(3) + ")",
    "        (xy " + rect.x0.toFixed(3) + " " + rect.y0.toFixed(3) + ")",
    "      )",
    "    )",
    "  )",
    "",
  ].join("\n");
  const close = pcbText.lastIndexOf(")");
  if (close < 0) return { ok: false, error: "板文件不完整", text: pcbText, net, netNumber, layer, rect };
  const text = pcbText.slice(0, close) + zone + pcbText.slice(close);
  return { ok: true, error: "", text, net, netNumber, layer, rect };
}


