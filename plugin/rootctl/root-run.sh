#!/bin/bash
# 唤醒 root 桥并等待结果，用法：echo 'id' | root-run.sh
# v2.0.0：目录探测与插件侧 adapter.js 对齐；支持 #timeout:N 覆盖

BASE=~/rootctl
IN=$BASE/in
OUT=$BASE/out
ST=$BASE/status
FIFO=$BASE/wake
mkdir -p "$IN" "$OUT" "$ST" 2>/dev/null
[ -p "$FIFO" ] || mkfifo "$FIFO" 2>/dev/null

id="req-$(date +%s%N)-$RANDOM"
tmp=$IN/.$id.tmp
cat > "$tmp" || exit 1
mv "$tmp" "$IN/$id.sh"

# 叫醒守护，没有守护时 10 秒内报错
if ! timeout 10 sh -c 'printf "w\n" > "$1"' sh "$FIFO" 2>/dev/null; then
  echo "root 桥没在监听：模块没装、没重启，或屏幕还没解锁" >&2
  rm -f "$IN/$id.sh"
  exit 124
fi

for _ in $(seq 1 12000); do
  [ -f "$ST/$id.code" ] && break
  sleep 0.05
done

if [ ! -f "$ST/$id.code" ]; then
  echo "root 桥没有返回结果" >&2
  if [ -f "$ST/alive" ]; then
    echo "上次心跳：$(date -d "@$(cat "$ST/alive")" '+%F %T')" >&2
  fi
  rm -f "$IN/$id.sh" "$OUT/$id.out"
  exit 124
fi

cat "$OUT/$id.out"
code=$(cat "$ST/$id.code")
rm -f "$OUT/$id.out" "$ST/$id.code"
exit "$code"
