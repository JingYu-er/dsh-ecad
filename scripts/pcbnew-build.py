#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""从 board-plan.json 生成一块只摆放、只赋网络的 .kicad_pcb。

为什么要有这个脚本：Node 侧拿不到 pcbnew，而加载封装、给焊盘挂网络、画板框只有
pcbnew 能做。本脚本只读 plan.json，只写目标 .kicad_pcb，不碰其它文件。

找不到封装时逐件跳过并记进 report.skipped，不整体崩：P2 要的是「能打开、网络对」，
缺几个非关键封装不该让整块板作废。

用法：
  python pcbnew-build.py plan.json out.kicad_pcb \
      [--footprints DIR] [--embedded OLD_BOARD.kicad_pcb ...]

--embedded 是跨机器兜底：本机 KiCad 全局库里没有某个封装时，从一份已经存在、内嵌了
这些封装的旧板文件里克隆原件。跨机器不能依赖 fp-lib-table，但旧板文件是可携带的。
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sys

try:
    import pcbnew
except Exception as exc:  # pcbnew 只存在于 KiCad 自带 python 里
    print(f"[pcbnew-build] 无法 import pcbnew：{exc}", file=sys.stderr)
    print("[pcbnew-build] 请用 KiCad 自带 python，例如 <KiCad>/bin/python.exe", file=sys.stderr)
    sys.exit(2)

# Windows 控制台默认 cp936，报告里有中文，统一成 utf-8 免得 JSON 被转义坏掉。
for stream in (sys.stdout, sys.stderr):
    try:
        stream.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

VERBOSE = os.environ.get("PCB_BUILD_VERBOSE") == "1"


def log(msg: str) -> None:
    print(f"[pcbnew-build] {msg}", file=sys.stderr, flush=True)


if os.environ.get("PCB_BUILD_DEBUG") == "1":
    # pcbnew 偶发挂住（见脚本底部注释）；调试时让它在超时后打印栈而不是一直卡着。
    import faulthandler

    timeout = int(os.environ.get("PCB_BUILD_DEBUG_TIMEOUT", "120"))
    faulthandler.dump_traceback_later(timeout, exit=True)

MM = pcbnew.FromMM


def mm2i(value: float):
    return MM(float(value))


# --------------------------------------------------------------------------- #
# 封装库定位
# --------------------------------------------------------------------------- #
def default_footprints_dir() -> str:
    """从 pcbnew 模块位置 / python 位置向上找 share/kicad/footprints。

    为什么不读 fp-lib-table：跨机器时全局库表可能没配，而 KiCad 安装目录下的官方库
    一定在；沿安装根找比信任用户配置更稳。
    """
    anchors = [getattr(pcbnew, "__file__", "") or "", sys.executable or ""]
    candidates = []
    for anchor in anchors:
        if not anchor:
            continue
        current = os.path.dirname(os.path.abspath(anchor))
        for _ in range(6):
            candidates.append(os.path.join(current, "share", "kicad", "footprints"))
            parent = os.path.dirname(current)
            if parent == current:
                break
            current = parent
    for candidate in candidates:
        if os.path.isdir(candidate):
            return os.path.normpath(candidate)
    return ""


# --------------------------------------------------------------------------- #
# 板框
# --------------------------------------------------------------------------- #
def add_outline(board, spec) -> None:
    """Edge.Cuts 四条线段组成矩形板框；originMm 是板子的左上角。"""
    origin = spec.get("originMm") or [0, 0]
    width = float(spec.get("widthMm") or 0)
    height = float(spec.get("heightMm") or 0)
    if width <= 0 or height <= 0:
        log("板框尺寸缺失，跳过 Edge.Cuts")
        return
    x0, y0 = float(origin[0]), float(origin[1])
    x1, y1 = x0 + width, y0 + height
    edges = [
        ((x0, y0), (x1, y0)),
        ((x1, y0), (x1, y1)),
        ((x1, y1), (x0, y1)),
        ((x0, y1), (x0, y0)),
    ]
    for (ax, ay), (bx, by) in edges:
        seg = pcbnew.PCB_SHAPE(board)
        seg.SetShape(pcbnew.SHAPE_T_SEGMENT)
        seg.SetLayer(pcbnew.Edge_Cuts)
        seg.SetWidth(mm2i(0.1))
        seg.SetStart(pcbnew.VECTOR2I(mm2i(ax), mm2i(ay)))
        seg.SetEnd(pcbnew.VECTOR2I(mm2i(bx), mm2i(by)))
        board.Add(seg)
    log(f"板框 {width}x{height} mm @ ({x0},{y0})")


# --------------------------------------------------------------------------- #
# 网络
# --------------------------------------------------------------------------- #
def net_item(board, name: str, cache: dict):
    """同一网络只建一个 NETINFO_ITEM；KiCad 的 netcode 由板子自己分配。"""
    item = cache.get(name)
    if item is None:
        item = pcbnew.NETINFO_ITEM(board, name)
        board.Add(item)
        cache[name] = item
    return item


def assign_nets(comp, fp, board, cache):
    """把 plan 里该器件的 pad->net 落到焊盘上。

    以封装里的焊盘为准遍历：不在网表里的焊盘（例如 J4.MP 这样的机械脚）记录下来，
    这类脚本来就没有电气网络，不算失败。
    """
    plan_nets = {}
    for pad_ref in comp.get("pads") or []:
        number = str(pad_ref.get("number", ""))
        plan_nets[number] = pad_ref.get("net") or None
    assigned = 0
    without = []
    unnumbered = 0
    for pad in fp.Pads():
        number = str(pad.GetNumber())
        if not number:
            # 无编号焊盘（机械脚/工艺脚）本来就没有电气网络：单独计数，
            # 不与「网表里有这个号却对不上」混为一谈，否则报告会变成噪音。
            unnumbered += 1
            continue
        if number not in plan_nets:
            without.append(f"{comp.get('ref')}.{number}")
            continue
        name = plan_nets[number]
        if not name:
            continue
        pad.SetNet(net_item(board, name, cache))
        assigned += 1
    return assigned, without, unnumbered


# --------------------------------------------------------------------------- #
# 两个封装来源：官方库 / embedded 旧板
# --------------------------------------------------------------------------- #
def from_library(board, comp, footprints_dir: str):
    """按 Lib:Name 从官方库加载。返回 FOOTPRINT；失败抛 LookupError(原因)。

    先查 .kicad_mod 是否存在再 FootprintLoad：pcbnew 10.0.7 对不存在的封装名不是
    返回 None，而是挂住（>120s），必须靠文件存在性提前拦住。
    """
    lib = str(comp.get("library") or "")
    name = str(comp.get("footprintName") or "")
    if not lib or not name:
        raise LookupError("footprint 缺少库前缀")
    pretty = os.path.join(footprints_dir, lib + ".pretty")
    if not os.path.isdir(pretty):
        raise LookupError(f"封装库不存在：{lib}.pretty（{pretty}）")
    mod = os.path.join(pretty, name + ".kicad_mod")
    if not os.path.isfile(mod):
        raise LookupError(f"封装文件不存在：{lib}:{name}")
    fp = pcbnew.FootprintLoad(pretty, name)
    if fp is None:
        raise LookupError(f"FootprintLoad 返回 None：{lib}:{name}")
    board.Add(fp)
    return fp


def load_embedded(paths):
    """把旧板文件当封装来源，返回 (ref->FOOTPRINT, info 列表, 保持存活的 board 列表)。

    board 列表必须一起返回：FOOTPRINT 代理指向 board 内部对象，board 被回收后克隆会
    访问野指针。
    """
    by_ref = {}
    info = []
    boards = []
    for raw in paths or []:
        path = os.path.abspath(raw)
        if not os.path.isfile(path):
            log(f"警告：--embedded 文件不存在，跳过：{path}")
            info.append({"file": path, "ok": False, "footprints": 0, "error": "文件不存在"})
            continue
        try:
            board = pcbnew.LoadBoard(path)
        except Exception as exc:
            log(f"警告：无法打开 --embedded 板：{path}：{exc}")
            info.append({"file": path, "ok": False, "footprints": 0, "error": str(exc)})
            continue
        count = 0
        for fp in board.GetFootprints():
            ref = fp.GetReference()
            count += 1
            if ref and ref not in by_ref:
                by_ref[ref] = fp
        boards.append(board)
        info.append({"file": path, "ok": True, "footprints": count})
        log(f"embedded {path}：{count} 个封装")
    return by_ref, info, boards


def clone_into(board, src_fp, comp):
    """从旧板克隆一个封装到新板。

    pcbnew 10.0.7 里 FOOTPRINT.Duplicate(False) 返回的是 BOARD_ITEM 代理（SWIG 静态
    类型），直接 GetReference() 会 AttributeError。两条路：
      1) pcbnew.Cast_to_FOOTPRINT 把代理转回强类型；
      2) 退路：先 board.Add，再从 board.GetFootprints() 取回强类型代理。
    """
    item = src_fp.Duplicate(False)
    fp = None
    caster = getattr(pcbnew, "Cast_to_FOOTPRINT", None)
    if caster is not None:
        try:
            fp = caster(item)
        except Exception:
            fp = None
    if fp is not None:
        board.Add(fp)
    else:
        board.Add(item)
        added = list(board.GetFootprints())
        if not added:
            raise RuntimeError("克隆的封装未能加入新板")
        fp = added[-1]
    apply_fields(fp, comp)
    return fp


def apply_fields(fp, comp) -> None:
    """位号/值/角度/位置；库件与克隆件共用。"""
    fp.SetReference(str(comp.get("ref") or ""))
    fp.SetValue(str(comp.get("value") or ""))
    angle = float(comp.get("angle") or 0.0)
    if angle:
        fp.SetOrientationDegrees(angle)
    fp.SetPosition(pcbnew.VECTOR2I(mm2i(float(comp.get("xMm") or 0)), mm2i(float(comp.get("yMm") or 0))))
    lib = str(comp.get("library") or "")
    name = str(comp.get("footprintName") or "")
    if lib and name:
        try:
            fp.SetFPID(pcbnew.LIB_ID(lib, name))
        except Exception:
            pass  # 不同版本 LIB_ID 构造签名不同；FPID 不是建板必需


# --------------------------------------------------------------------------- #
# 重排（--repack）：按封装实际外形重新货架式摆放
# --------------------------------------------------------------------------- #
def repack_board(board, margin_mm: float = 5.0, gap_mm: float = 2.5, min_width_mm: float = 100.0) -> dict:
    """按封装真实外形重排，解决占位网格不看外形导致的线圈重叠与越界。

    plan 里的坐标来自按位号前缀分行，对 30 mm 的 NFC 线圈这种大件没有意义：
    它和邻居会落在同一个 25.4 mm 格子里，DRC 同时报 shorting 与 copper_edge。
    这里用每个封装自己的 bounding box 做货架摆放，再把板框放大到刚好容纳它们。
    是否启用由命令行开关决定，默认保留 plan 原坐标（已验证的 43/43 行为不变）。
    """
    items = []
    for footprint in board.GetFootprints():
        box = footprint.GetBoundingBox(False, False)
        items.append((footprint, pcbnew.ToMM(box.GetWidth()), pcbnew.ToMM(box.GetHeight())))
    if not items:
        return {"parts": 0, "widthMm": 0, "heightMm": 0}
    # 板宽取总面积的平方根再放宽一点：太窄会排成细长条，太宽则布线路径变长。
    total_area = sum((width + gap_mm) * (height + gap_mm) for _, width, height in items)
    max_width = max(min_width_mm, math.sqrt(total_area) * 1.15)
    cursor_x, cursor_y, row_height = margin_mm, margin_mm, 0.0
    for footprint, width, height in items:
        if cursor_x + width + margin_mm > max_width and cursor_x > margin_mm:
            cursor_x = margin_mm
            cursor_y += row_height + gap_mm
            row_height = 0.0
        box = footprint.GetBoundingBox(False, False)
        centre = box.Centre()
        target_x, target_y = cursor_x + width / 2.0, cursor_y + height / 2.0
        position = footprint.GetPosition()
        footprint.SetPosition(
            pcbnew.VECTOR2I(
                position.x + mm2i(target_x) - centre.x,
                position.y + mm2i(target_y) - centre.y,
            )
        )
        cursor_x += width + gap_mm
        row_height = max(row_height, height)
    # 板框按「摆放游标」和「实际外形包围盒」的较大者取：
    # 有些封装的 bounding box 不含个别焊盘（R41 实测伸出框外 0.17 mm），
    # 只信游标会把焊盘留在板边外，DRC 就报 copper_edge_clearance。
    right, bottom = cursor_x - gap_mm, cursor_y + row_height
    for footprint in board.GetFootprints():
        box = footprint.GetBoundingBox(False, False)
        right = max(right, pcbnew.ToMM(box.GetRight()))
        bottom = max(bottom, pcbnew.ToMM(box.GetBottom()))
    return {
        "parts": len(items),
        "widthMm": round(right + margin_mm, 3),
        "heightMm": round(bottom + margin_mm, 3),
    }


# --------------------------------------------------------------------------- #
# 主流程
# --------------------------------------------------------------------------- #
def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="从 board-plan.json 生成 .kicad_pcb（只摆放 + 赋网络 + 板框）")
    parser.add_argument("plan", help="plan.json 路径")
    parser.add_argument("out", help="输出 .kicad_pcb 路径")
    parser.add_argument("--footprints", default=None, help="KiCad share/kicad/footprints 目录")
    parser.add_argument(
        "--embedded",
        action="append",
        default=[],
        metavar="BOARD",
        help="旧板文件，库缺封装时按位号克隆（可多次）",
    )
    parser.add_argument("--repack", action="store_true", help="按封装实际外形重排并放大板框（默认沿用 plan 坐标）")
    parser.add_argument("--repack-gap", type=float, default=2.5, help="重排间距 mm，默认 2.5")
    args = parser.parse_args(argv)

    with open(args.plan, "r", encoding="utf-8") as handle:
        plan = json.load(handle)

    out_path = os.path.abspath(args.out)
    out_dir = os.path.dirname(out_path)
    if out_dir and not os.path.isdir(out_dir):
        os.makedirs(out_dir, exist_ok=True)

    footprints_dir = args.footprints or default_footprints_dir()
    if not footprints_dir or not os.path.isdir(footprints_dir):
        # 官方库缺失不直接退出：只要 plan 里所有件都能从 --embedded 拿到，仍可建板。
        log(f"警告：找不到 KiCad 官方封装库（{footprints_dir or '未探测到'}），只能走 --embedded")
    else:
        log(f"封装库：{footprints_dir}")

    board = pcbnew.CreateEmptyBoard()
    add_outline(board, plan.get("board") or {})

    embedded_by_ref, embedded_info, embedded_boards = load_embedded(args.embedded)

    net_cache = {}
    placed = 0
    from_lib = 0
    from_embedded = 0
    pads_assigned = 0
    pads_without_net = []
    unnumbered_pads = 0
    skipped = []

    components = plan.get("components") or []
    for comp in components:
        ref = str(comp.get("ref") or "")
        reason = ""
        fp = None
        try:
            fp = from_library(board, comp, footprints_dir)
            apply_fields(fp, comp)
            from_lib += 1
            if VERBOSE:
                log(f"库件 {ref}")
        except LookupError as exc:
            reason = str(exc)
            fp = None
        except Exception as exc:  # 单件异常不拖垮整块板
            reason = f"库加载异常：{exc}"
            fp = None

        if fp is None and ref in embedded_by_ref:
            try:
                fp = clone_into(board, embedded_by_ref[ref], comp)
                from_embedded += 1
                reason = ""
                if VERBOSE:
                    log(f"克隆件 {ref}")
            except Exception as exc:
                fp = None
                reason = f"{reason}；克隆 embedded 失败：{exc}"

        if fp is None:
            skipped.append({"ref": ref, "reason": reason or "封装不可用"})
            log(f"跳过 {ref}：{reason}")
            continue

        assigned, without, unnumbered = assign_nets(comp, fp, board, net_cache)
        pads_assigned += assigned
        pads_without_net.extend(without)
        unnumbered_pads += unnumbered
        placed += 1

    repack = None
    if args.repack:
        repack = repack_board(board, gap_mm=args.repack_gap)
        # 旧板框是按 plan 估的，重排后必须换掉，否则元件还在框外。
        for item in list(board.GetDrawings()):
            if item.GetLayer() == pcbnew.Edge_Cuts:
                board.Remove(item)
        add_outline(board, {"originMm": [0, 0], "widthMm": repack["widthMm"], "heightMm": repack["heightMm"]})
        log(f"重排：{repack['parts']} 件，板框 {repack['widthMm']}x{repack['heightMm']} mm")

    # SaveBoard 覆写已存在的目标文件会挂住（pcbnew 10.0.7 实测），先写临时文件再原子替换。
    tmp_path = out_path + ".building"
    if os.path.exists(tmp_path):
        os.remove(tmp_path)
    if not pcbnew.SaveBoard(tmp_path, board, True):
        print(f"[pcbnew-build] SaveBoard 失败：{tmp_path}", file=sys.stderr)
        return 1
    os.replace(tmp_path, out_path)

    report = {
        "ok": True,
        "out": out_path,
        "placed": placed,
        "placedFromLibrary": from_lib,
        "placedFromEmbedded": from_embedded,
        "nets": len(net_cache),
        "padsAssigned": pads_assigned,
        "padsWithoutNet": sorted(set(pads_without_net)),
        "unnumberedPads": unnumbered_pads,
        "skipped": skipped,
        "embedded": embedded_info,
        "board": plan.get("board") or {},
        "repack": repack,
        "footprintsDir": footprints_dir,
    }
    log(f"完成：placed {placed}（库 {from_lib} / embedded {from_embedded}），网络 {len(net_cache)}，跳过 {len(skipped)}")
    print("PCB_REPORT " + json.dumps(report, ensure_ascii=True), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
