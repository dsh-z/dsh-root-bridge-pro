#!/bin/bash
# DSH Root Bridge Pro — 打包脚本
# 产出：releases/dsh-root-bridge-pro-<版本>.zip（模块）
#       releases/dsh-root-bridge-pro-plugin-<版本>.zip（插件整合包）
set -euo pipefail

cd "$(dirname "$0")"

VER=$(sed -n 's/^version=//p' module/module.prop | head -1)
[ -n "$VER" ] || VER='2.0.0'

rm -rf releases build
mkdir -p releases build/module build/plugin

# 模块 zip：内容放 zip 根（Magisk 要求）
cp -r module/. build/module/
rm -f build/module/base.conf 2>/dev/null || true   # base.conf 运行时才生成
(
  cd build/module
  zip -qr "../../releases/dsh-root-bridge-pro-${VER}.zip" .
)

# 插件整合包
mkdir -p build/plugin/1-module build/plugin/2-plugin
cp releases/dsh-root-bridge-pro-${VER}.zip "build/plugin/1-module/dsh-root-bridge-pro-${VER}.zip"
cp -r plugin/local-root-bridge build/plugin/2-plugin/
cp -r plugin/rootctl build/plugin/2-plugin/
cp -r plugin/skills build/plugin/2-plugin/
cp plugin/安装说明.md build/plugin/2-plugin/
cp plugin/rootctl/root-run.sh build/plugin/2-plugin/rootctl/root-run.sh
chmod +x build/plugin/2-plugin/rootctl/root-run.sh
(
  cd build/plugin
  zip -qr "../../releases/dsh-root-bridge-pro-plugin-${VER}.zip" .
)

# 独立插件包（不含模块，仅 local-root-bridge + rootctl + skills）
mkdir -p build/plugin-only
cp -r plugin/local-root-bridge build/plugin-only/
cp -r plugin/rootctl build/plugin-only/
cp -r plugin/skills build/plugin-only/
chmod +x build/plugin-only/rootctl/root-run.sh
(
  cd build/plugin-only
  zip -qr "../../releases/dsh-root-bridge-pro-pluginonly-${VER}.zip" .
)

echo "打包完成："
ls -la releases/
