#!/system/bin/sh
# DSH Root Bridge Pro — 守护本体 v2.0.0
# 相比上游 v1.3.0 的升级：
#   1. 引擎根目录自动探测（不再硬编码包名/user 0），dsh-go 更新换包名不用重刷
#   2. 并发执行（MAX_JOBS 条并行，串行队列不再互相堵死）
#   3. 全量审计（每条命令完整记录进 JSONL，含退出码与耗时，可 grep 可还原）
#   4. 版本握手（status/stat 写模块版本，插件据此提示不匹配）
#   5. 修复 FIFO 重建检测 bug（ls -i → ls -iL，跟随符号链接）
#   6. 请求超时精确到单条（默认 600s，可用脚本首行 #timeout:N 覆盖）
#   7. 计数/活跃数拆成独立文件 + 目录锁，并发安全，不依赖 jobs 作用域

MODDIR=${0%/*}
. "$MODDIR/lib.sh"

MOD_VERSION=$(sed -n 's/^version=//p' "$MODDIR/module.prop" 2>/dev/null | head -1)
[ -n "$MOD_VERSION" ] || MOD_VERSION='2.0.0'

ENGINE_ROOT=$(find_anchor) || ENGINE_ROOT=''
if [ -z "$ENGINE_ROOT" ]; then
  # 探测失败：循环等，直到 dsh-go 建立目录。
  while [ -z "$ENGINE_ROOT" ]; do
    sleep 10
    ENGINE_ROOT=$(find_anchor) || ENGINE_ROOT=''
  done
fi

BASE=$(ctl_base)
IN=$BASE/in
OUT=$BASE/out
ST=$BASE/status
FIFO=$BASE/wake
WORK=$BASE/work
LOG=/data/adb/dsh_root_bridge.log
AUDIT_LOG=/data/adb/dsh_root_bridge.audit.jsonl
MAX_JOBS=${MAX_JOBS:-3}
DEFAULT_TIMEOUT=${DEFAULT_TIMEOUT:-600}
export PATH=/data/adb/magisk:/data/adb/ksu/bin:/system/bin:/system/xbin:$PATH

mkdir -p "$IN" "$OUT" "$ST" "$WORK" 2>/dev/null
# 清掉上次异常退出遗留的认领副本（它们对应的请求已被中断）
rm -f "$WORK"/*.sh 2>/dev/null

echo $$ > "$MODDIR/pid"
trap 'rm -f "$MODDIR/pid"' EXIT
log_msg "守护启动 pid=$$ engine=$ENGINE_ROOT max_jobs=$MAX_JOBS version=$MOD_VERSION"

# 计数文件：count / fail / last / active 独立存放，避免并发覆盖
STAT=$ST/stat
COUNT_F=$ST/count
FAIL_F=$ST/fail
LAST_F=$ST/last
ACTIVE_F=$ST/active

write_stat() {
  local busy
  busy=$([ "$(active_count)" -gt 0 ] && echo 1 || echo 0)
  {
    printf 'count=%s\n' "$(readn "$COUNT_F")"
    printf 'fail=%s\n' "$(readn "$FAIL_F")"
    printf 'busy=%s\n' "$busy"
    printf 'last=%s\n' "$(cat "$LAST_F" 2>/dev/null || echo '-')"
    printf 'jobs=%s\n' "$(active_count)"
    printf 'version=%s\n' "$MOD_VERSION"
    printf 'engine=%s\n' "$ENGINE_ROOT"
    printf 'rss_kb=%s\n' "$(awk '/VmRSS/{print $2}' /proc/self/status 2>/dev/null || echo 0)"
  } > "$STAT" 2>/dev/null
  chmod 644 "$STAT" 2>/dev/null
  chcon u:object_r:app_data_file:s0 "$STAT" 2>/dev/null || true
}

# 执行单个请求（后台运行）。$1=请求名来源路径，$2=已认领的工作副本路径
run_one() {
  local f="$2" n code ms tmo want cmd
  n=${1##*/}; n=${n%.sh}
  tmo=$DEFAULT_TIMEOUT
  want=$(grep -m1 '^#timeout:' "$f" 2>/dev/null | sed 's/^#timeout://')
  case "$want" in ''|*[!0-9]*) ;; *) tmo=$want ;; esac

  cmd=$(cat "$f" 2>/dev/null)

  local start now
  start=$(date +%s%N)
  # stdin 接 /dev/null、关掉继承来的 fd3（守护的 FIFO 写端）：
  # 否则被执行的脚本可能读到 FIFO、或持有写端导致守护的 read 行为异常。
  /system/bin/timeout "$tmo" sh "$f" >"$OUT/$n.out" 2>&1 </dev/null 3>&-
  code=$?
  now=$(date +%s%N)
  ms=$(( (now - start) / 1000000 ))

  rm -f "$f"

  # 先做完全部记账，最后才落 code 文件：
  # 客户端一看到 code 文件就会读结果返回，code 必须作为「完成信号」最后写，
  # 否则客户端可能读到还没更新的 stat/审计。
  bump "$COUNT_F"
  [ "$code" -eq 0 ] || bump "$FAIL_F"
  echo "$code" > "$LAST_F"
  active_dec
  audit_log "$n" "$code" "$ms" "$cmd"
  write_stat
  echo "$code" > "$ST/$n.code"
  chmod 644 "$OUT/$n.out" "$ST/$n.code" 2>/dev/null
  chcon u:object_r:app_data_file:s0 "$OUT/$n.out" "$ST/$n.code" 2>/dev/null || true
  # 主动唤醒主循环：槽位刚空出来，让 run_pending 立刻补位，
  # 否则要等下一个 read -t 5 超时（最长 5 秒空转）。
  # 用非阻塞方式写，避免守护不在读时卡住子 shell。
  ( printf 'w\n' > "$FIFO" ) 2>/dev/null &
}

# 处理排队请求：先原子认领（mv 到 work/）再执行，避免被重复扫描到。
# 认领是 mv，同一文件只会成功一次，天然幂等。
run_pending() {
  local f n claimed
  for f in "$IN"/*.sh; do
    [ -f "$f" ] || continue
    [ "$(active_count)" -lt "$MAX_JOBS" ] || break
    n=${f##*/}; n=${n%.sh}
    claimed="$WORK/$n.sh"
    # mv 原子认领：已被别的扫描抢走就跳过
    mv "$f" "$claimed" 2>/dev/null || continue
    [ -f "$claimed" ] || continue
    active_inc
    run_one "$f" "$claimed" &
  done
}

# 等 App 建好队列与 FIFO。
# 等待期间也写心跳和 phase 标记：否则插件只能看到「未连接」，
# 分不清是守护没启动、还是守护在等 App 建目录（解锁前 App 还没跑）。
mkdir -p "$IN" "$OUT" "$ST" 2>/dev/null
phase_wait=0
while [ ! -d "$IN" ] || [ ! -d "$OUT" ] || [ ! -d "$ST" ] || [ ! -p "$FIFO" ]; do
  date +%s > "$ST/alive" 2>/dev/null
  chmod 644 "$ST/alive" 2>/dev/null
  printf 'phase=waiting-fifo\n' > "$ST/phase" 2>/dev/null
  chmod 644 "$ST/phase" 2>/dev/null
  phase_wait=$((phase_wait + 1))
  [ "$phase_wait" -eq 1 ] && log_msg "等待队列目录与 FIFO（App 未解锁或未打开）"
  sleep 5
done
printf 'phase=ready\n' > "$ST/phase" 2>/dev/null
chmod 644 "$ST/phase" 2>/dev/null

# 读写方式打开 FIFO，避免 open 阻塞
exec 3<>"$FIFO" || exit 1
log_msg "就绪"

date +%s > "$ST/alive" 2>/dev/null
chmod 644 "$ST/alive" 2>/dev/null
chcon u:object_r:app_data_file:s0 "$ST/alive" 2>/dev/null || true
write_stat
run_pending

beat=0
check=0
while true; do
  read -t 5 -r _ <&3 2>/dev/null
  run_pending
  beat=$((beat + 1))
  if [ "$beat" -ge 12 ]; then
    beat=0
    date +%s > "$ST/alive" 2>/dev/null
    write_stat
    check=$((check + 1))
    if [ "$check" -ge 6 ]; then
      check=0
      # 修复：ls -iL 跟随符号链接，得到 fd3 指向的 FIFO 的真实 inode
      cur=$(ls -iL "$FIFO" 2>/dev/null | awk '{print $1}')
      fd=$(ls -iL /proc/self/fd/3 2>/dev/null | awk '{print $1}')
      if [ -n "$cur" ] && [ "$cur" != "$fd" ]; then
        log_msg "检测到 FIFO 被重建，重新打开 fd3"
        exec 3>&-
        while [ ! -p "$FIFO" ]; do sleep 5; done
        exec 3<>"$FIFO"
      fi
    fi
  fi
done
