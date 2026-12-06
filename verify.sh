#!/bin/bash
# 发布前校验：版本号一致性 + 语法检查
# 供 CI 和本地手动检查共用。任何一项失败返回非 0。
set -uo pipefail

cd "$(dirname "$0")"
FAIL=0
err() { echo "✗ $*" >&2; FAIL=1; }
ok() { echo "✓ $*"; }

# ── 1. 版本号一致性 ─────────────────────────────────────────────
MV=$(sed -n 's/^version=//p' module/module.prop | head -1)
PV=$(python3 -c "import json;print(json.load(open('plugin/local-root-bridge/package.json'))['version'])" 2>/dev/null)

[ -n "$MV" ] || err "module.prop 缺少 version"
[ -n "$PV" ] || err "package.json 缺少 version"

if [ -n "$MV" ] && [ -n "$PV" ]; then
  if [ "$MV" = "$PV" ]; then
    ok "版本一致：$MV"
  else
    err "版本不一致：module.prop=$MV  package.json=$PV"
  fi
fi

# 若由 tag 触发，tag 必须与版本号匹配
if [ -n "${GITHUB_REF_NAME:-}" ] && [ "${GITHUB_REF_TYPE:-}" = "tag" ]; then
  TAGVER="${GITHUB_REF_NAME#v}"
  if [ "$TAGVER" = "$MV" ]; then
    ok "tag 匹配：$GITHUB_REF_NAME"
  else
    err "tag $GITHUB_REF_NAME 与版本 $MV 不匹配"
  fi
fi

# ── 2. shell 语法 ──────────────────────────────────────────────
for f in module/*.sh plugin/rootctl/*.sh build.sh; do
  [ -f "$f" ] || continue
  if sh -n "$f" 2>/dev/null; then ok "sh  $f"; else err "sh 语法错误：$f"; fi
done

# ── 3. JS 语法 ─────────────────────────────────────────────────
if command -v node >/dev/null 2>&1; then
  for f in plugin/local-root-bridge/lib/*.js; do
    [ -f "$f" ] || continue
    if node --check "$f" 2>/dev/null; then ok "js  $f"; else err "js 语法错误：$f"; fi
  done
else
  echo "· 未安装 node，跳过 JS 检查"
fi

# ── 4. JSON 合法性 ─────────────────────────────────────────────
for f in plugin/local-root-bridge/package.json; do
  if python3 -c "import json;json.load(open('$f'))" 2>/dev/null; then
    ok "json $f"
  else
    err "JSON 非法：$f"
  fi
done

# ── 5. 关键文件存在 ────────────────────────────────────────────
for f in module/module.prop module/dsh-root.sh module/lib.sh module/service.sh \
         plugin/local-root-bridge/package.json plugin/local-root-bridge/lib/index.js \
         plugin/rootctl/root-run.sh plugin/skills/root-bridge/SKILL.md; do
  [ -f "$f" ] || err "缺少文件：$f"
done

# ── 6. 敏感信息扫描 ────────────────────────────────────────────
if grep -rlE 'ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}' \
     --exclude-dir=.git --exclude='*.zip' . 2>/dev/null | grep -q .; then
  err "发现疑似 token，检查后再发布"
else
  ok "无敏感 token"
fi

echo
if [ "$FAIL" -eq 0 ]; then
  echo "全部通过"
  exit 0
else
  echo "存在失败项" >&2
  exit 1
fi
