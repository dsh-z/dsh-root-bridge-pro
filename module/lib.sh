#!/system/bin/sh
# DSH Root Bridge Pro — 共享函数库
# 供 dsh-root.sh / service.sh / customize.sh / uninstall.sh 共用。
# 本文件不单独执行，只被 source。

# 路径探测锚点：dsh-go 在 Android 侧的私有目录结构。
#   宿主侧引擎根 = <pkg>/files/runtime/rootfs/root
#   队列目录       = 引擎根/rootctl
# 适配 dsh-go 更新时，优先改这里；或放 base.conf 显式覆盖。
CTL_DIR_NAME='rootctl'

# 找出 dsh-go 引擎根目录（rootfs/root），失败返回非 0。
# 性能要点：不要 find /data/user 全盘扫（应用多了会扫几十秒，守护会卡死）。
# 策略：① base.conf 显式覆盖 → ② 已知包名直查 → ③ 受限深度的 find 兜底。
find_anchor() {
  # ① 显式覆盖：模块目录放 base.conf，写绝对路径到引擎根。
  if [ -s "$MODDIR/base.conf" ]; then
    local d
    d=$(sed -n '1p' "$MODDIR/base.conf" 2>/dev/null)
    if [ -n "$d" ] && [ -d "$d" ]; then
      printf '%s' "$d"
      return 0
    fi
  fi

  # ② 已知包名直查（最快，覆盖绝大多数情况）。多用户都试一遍。
  local u pkg
  for u in 0 10 11 12; do
    for pkg in io.github.ccch1mneyyy.dsh_app; do
      local cand="/data/user/$u/$pkg/files/runtime/rootfs/root"
      if [ -d "$cand" ]; then
        printf '%s' "$cand"
        return 0
      fi
    done
  done

  # ③ 兜底：只扫每个用户目录下的一层包名，不递归整个 /data/user。
  #    用 ls 列包名再逐个拼路径，比 find -maxdepth 7 快一个数量级。
  for u in 0 10 11 12; do
    local base="/data/user/$u"
    [ -d "$base" ] || continue
    for pkg in $(ls "$base" 2>/dev/null); do
      local cand="$base/$pkg/files/runtime/rootfs/root"
      if [ -d "$cand" ]; then
        printf '%s' "$cand"
        return 0
      fi
    done
  done

  return 1
}

# 队列根目录（引擎根/rootctl）。
ctl_base() {
  printf '%s/%s' "$ENGINE_ROOT" "$CTL_DIR_NAME"
}

# 审计转义：tab/CR 换空格，反斜杠翻倍，换行合并成字面量 \n（一行一条 JSON）。
# tr 处理 tab/CR（任何实现都可靠），awk 只做反斜杠转义与换行合并。
escape_log() {
  printf '%s' "$1" | tr '\t\r' '  ' | awk '{
    gsub(/\\/, "\\\\");
    printf (NR > 1 ? "\\n" : "") "%s", $0
  }'
}

# 全量审计：写一行 JSON 到审计日志。
audit_log() {
  local id="$1" code="$2" ms="$3" cmd="$4"
  local esc
  esc=$(escape_log "$cmd")
  printf '%s\t{"id":"%s","code":%s,"ms":%s,"cmd":"%s"}\n' \
    "$(date '+%F %T')" "$id" "$code" "$ms" "$esc" >> "$AUDIT_LOG" 2>/dev/null
  chmod 644 "$AUDIT_LOG" 2>/dev/null
}

# 日志（守护自身事件，简短一行）。
log_msg() {
  printf '%s\t%s\n' "$(date '+%F %T')" "$*" >> "$LOG" 2>/dev/null
  chmod 644 "$LOG" 2>/dev/null
}

# 目录锁（不依赖 flock，Android toybox/mksh 通用）。$1 为锁路径。
# 用 mkdir 的原子性；stale 锁（进程异常退出遗留）用时间戳判定，超过 10 秒强制清理。
lock() {
  local l="$1" i=0
  while ! mkdir "$l" 2>/dev/null; do
    i=$((i + 1))
    if [ "$i" -gt 200 ]; then
      # 疑似死锁：超过 10 秒仍拿不到，强制清理后重试
      rmdir "$l" 2>/dev/null
      i=0
    fi
    sleep 0.05
  done
}

unlock() {
  rmdir "$1" 2>/dev/null
}

# 读计数文件（缺省 0）。
readn() {
  local v
  v=$(cat "$1" 2>/dev/null)
  case "$v" in ''|*[!0-9]*) echo 0;; *) echo "$v";; esac
}

# 递增计数文件（原子，含锁）。锁与目标文件分开命名，避免不同计数器抢同一把锁。
bump() {
  local f="$1" cur new
  lock "$f.lock"
  cur=$(readn "$f")
  new=$((cur + 1))
  echo "$new" > "$f" 2>/dev/null
  unlock "$f.lock"
}

# 活跃任务计数 +1 / -1（原子，写文件不依赖 jobs，子 shell 内也正确）。
active_inc() {
  bump "$ACTIVE_F"
}

active_dec() {
  local cur new
  lock "$ACTIVE_F.lock"
  cur=$(readn "$ACTIVE_F")
  new=$((cur > 0 ? cur - 1 : 0))
  echo "$new" > "$ACTIVE_F" 2>/dev/null
  unlock "$ACTIVE_F.lock"
}

active_count() {
  readn "$ACTIVE_F"
}
