#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""重铺铜：把 .kicad_pcb 里所有 zone 按当前规则填一遍，再原子替换原文件。

为什么需要单独一步：KiCadRoutingTools 的平面步骤只画 zone 边界，退出前不填铜。
不填铜的 GND 平面在 DRC 里表现为「焊盘没连上」——布线器自己报 0 open，kicad-cli
却报一堆 unconnected_items。必须在布线之后补这一步，两份判据才对得上。

用法：python pcbnew-fill.py board.kicad_pcb
"""
from __future__ import annotations

import os
import sys

try:
    import pcbnew
except Exception as exc:  # 只有 KiCad 自带 python 才有 pcbnew
    print(f"[pcbnew-fill] 无法 import pcbnew：{exc}", file=sys.stderr)
    sys.exit(2)

for stream in (sys.stdout, sys.stderr):
    try:
        stream.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass


def main(argv=None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if len(args) != 1:
        print("[pcbnew-fill] 用法：pcbnew-fill.py board.kicad_pcb", file=sys.stderr)
        return 2
    path = os.path.abspath(args[0])
    if not os.path.isfile(path):
        print(f"[pcbnew-fill] 找不到板子：{path}", file=sys.stderr)
        return 2
    board = pcbnew.LoadBoard(path)
    zones = board.Zones()
    print(f"[pcbnew-fill] 铺铜区 {len(zones)} 个")
    if len(zones) > 0:
        pcbnew.ZONE_FILLER(board).Fill(zones)
    # SaveBoard 覆写已存在文件会挂住（pcbnew 10.0.7 实测），先写临时文件再替换。
    tmp = path + ".filling"
    if os.path.exists(tmp):
        os.remove(tmp)
    if not pcbnew.SaveBoard(tmp, board, True):
        print(f"[pcbnew-fill] SaveBoard 失败：{tmp}", file=sys.stderr)
        return 1
    os.replace(tmp, path)
    print("[pcbnew-fill] 完成")
    return 0


if __name__ == "__main__":
    sys.exit(main())
