#!/system/bin/sh
# 卸载模块时停掉守护进程
MODDIR=${0%/*}
[ -f "$MODDIR/pid" ] && kill "$(cat "$MODDIR/pid")" 2>/dev/null
