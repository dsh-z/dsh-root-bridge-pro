---
name: root-bridge
description: 手机 root 执行通道 DSH Root Bridge Pro 的用法：用 root_run 工具或把命令写成脚本交给 root 桥，在 Android 侧以 uid=0 执行并拿回输出与退出码。用户要读 /data、跑 pm/settings/logcat、改 hosts、动系统文件等需要 root 的操作，或问 root 桥在不在线时，先加载它。Use DSH Root Bridge Pro to run a script as root on this Android phone from the local engine.
whenToUse: The person needs root on this phone (read /data or app private data, pm, settings, logcat, hosts, system files), or asks whether the root bridge is online.
---

# root 桥 Pro（DSH Root Bridge Pro）

一条本地 root 执行通道，只在 DSH Go 的本机引擎里可用。请求脚本放在引擎的 `~/rootctl/in/`，Android 侧的 root 守护醒来执行，结果和退出码写回 `~/rootctl/`。

## 优先用 root_run 工具

对话里直接以 root 执行命令，用 `root_run` 工具（command 一条、description 一句话）。结果是退出码、输出和耗时，手机上画成工具卡片。桥离线时返回 `error=offline`，不要重试，提示用户检查模块。

面板里也能操作：重启守护、清空日志、本地自检、重建队列、生成 base.conf。

## 先看在线

```sh
date +%s; cat ~/rootctl/status/alive 2>/dev/null; cat ~/rootctl/status/stat 2>/dev/null
```

- `alive` 与当前时间相差超过 180 秒就是离线。离线时先确认 Magisk/KSU 模块 `dsh_root_bridge_pro` 已启用、手机重启过、屏幕解锁并打开过 DSH Go
- `stat`：`count` 累计执行、`fail` 失败数、`busy` 是否执行中、`last` 最近退出码、`jobs` 并发数、`version` 模块版本、`engine` 引擎根路径

## 手动调用

```sh
printf 'id\ngetenforce\n' | bash ~/rootctl/root-run.sh
```

多行：

```sh
cat <<'EOF' | bash ~/rootctl/root-run.sh
pm list packages -3 | head
settings get global adb_enabled
tail -n 50 /data/adb/dsh_root_bridge.audit.jsonl
EOF
```

- stdout/stderr 原样返回，退出码跟请求脚本一致
- 单条命令默认 600 秒超时，可在脚本首行写 `#timeout:N` 覆盖
- 脚本在 Android 侧以 uid=0 运行（su:s0，SELinux Enforcing），不是 Ubuntu 环境里的 root
- 命令用 Android 的 `/system/bin`，路径是 Android 路径（`/data`、`/sdcard` 等）
- 工作目录不确定，统一写绝对路径
- 一次往返两三百毫秒，零碎命令合并进一个脚本

## 常用

- 看进程：`ps -A | grep 包名`
- 读 App 私有数据：`ls -la /data/user/0/<包名>/`
- 系统开关：`settings get|put global|system|secure <键> <值>`
- 抓日志：`logcat -d -t 200`
- 系统级截图：`screencap -p /sdcard/Download/1.png`
- 改 hosts：改之前先说清改什么、怎么恢复

## 审计

- 全量审计日志 `/data/adb/dsh_root_bridge.audit.jsonl`：每条记录含时间、请求 id、退出码、耗时、完整命令（转义可还原）
- 守护事件日志 `/data/adb/dsh_root_bridge.log`：启动、就绪、FIFO 重建等
- 状态条显示「执行中」和累计次数；面板显示排队数、失败数与最近执行

## 安全边界

- 只在用户明确要求，或说明目的并得到同意后使用
- 改系统文件、删数据、装证书、动 Magisk 模块前，讲清做什么、影响范围、怎么撤回，等确认
- 不主动执行会破坏系统或泄露数据的命令
- 报错原样反馈，不猜路径硬试
