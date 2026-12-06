#!/system/bin/sh
# 开机拉起 root 桥守护（KernelSU / Magisk 的 service.d 机制）
# 参考同机 gxy_guard.sh 的常驻写法：子 shell + & 后台，等 CE 存储就绪再干活。

MODDIR=${0%/*}
[ -f "$MODDIR/disable" ] && exit 0
[ ! -f "$MODDIR/dsh-root.sh" ] && exit 0

# 环境隔离：KSU 开机时 PATH 只有 /system/bin，不能继承 DSH 的库路径
PATH=/system/bin:/system/xbin
export PATH
unset LD_LIBRARY_PATH
unset LD_PRELOAD

LOG=/data/adb/dsh_bridge_start.log
log() { echo "[$(date '+%m-%d %H:%M:%S')] $*" >> "$LOG"; }

# 停掉旧实例
if [ -f "$MODDIR/pid" ]; then
  OLD=$(cat "$MODDIR/pid" 2>/dev/null)
  [ -n "$OLD" ] && kill "$OLD" 2>/dev/null && log "已停止旧守护 pid=$OLD"
  sleep 1
fi
rm -f "$MODDIR/pid"

# 子 shell + & 后台常驻（与 gxy_guard.sh 同款写法）
(
  # 等 CE 存储就绪：dsh-go 的引擎目录能访问才算解锁完成
  i=0
  while [ $i -lt 240 ]; do
    if [ -d /data/user/0/io.github.ccch1mneyyy.dsh_app/files/runtime ]; then
      break
    fi
    sleep 5
    i=$((i + 1))
  done
  log "CE 存储就绪，启动守护"

  # 守护本身带 while true 循环，这里 exec 掉子 shell 减少一层
  exec /system/bin/sh "$MODDIR/dsh-root.sh"
) </dev/null >>"$LOG" 2>&1 &

log "service.sh 已派发守护"
exit 0
