# DSH Root Bridge Pro

给 DSH Go 引擎开一条**本地 root 执行通道**：App 在私有目录放请求脚本，KSU/Magisk 模块以 root 执行并写回结果；配一个 dsh-go 原生插件做状态显示与控制面板。

不开端口、不走网络，队列放在 App 私有目录，其他 App 无权读写。

基于 [Elegy17/dsh-root-bridge](https://github.com/Elegy17/dsh-root-bridge)（模块 v1.3.0 / 插件 v1.1.0）的独立二开升级版，重点解决**适配 dsh-go 后续更新**的问题。

## 为什么要有这个升级版

上游把引擎路径硬编码成 `/data/user/0/io.github.ccch1mneyyy.dsh_app/files/runtime/rootfs/root`。dsh-go 一旦改包名、支持多用户/work profile，或者你自己用别的包名，模块就整个失效——而 AI 只会看到「root 桥离线」，看不出为什么。

这一版把路径探测、并发、审计、版本握手都做了，dsh-go 更新时通常**一行都不用改**。

## 相对上游的 7 处升级

| # | 上游问题 | Pro 方案 |
|---|---|---|
| 1 | 硬编码包名/user 0 | `find` 自动探测 + `base.conf` 兜底 |
| 2 | 串行执行，长命令堵死全队列 | `MAX_JOBS=3` 并发，实测 7 请求 3 秒完成 |
| 3 | 审计只留 120 字节摘要 | 全量 JSONL（完整命令 + 耗时，可还原） |
| 4 | FIFO 检测用 `ls -i` 误判 | `ls -iL` 跟随符号链接，误报 0 次 |
| 5 | 无版本概念 | `stat.version` + 插件握手提示 |
| 6 | 计数并发竞态 | 独立文件 + 目录锁 |
| 7 | 路径逻辑散落 | `adapter.js` 集中，适配只改一处 |

详见 [docs/架构与升级点.md](docs/架构与升级点.md) 和 [docs/升级日志.md](docs/升级日志.md)。

## 目录结构

```
.
├── module/                     # KSU / Magisk 模块
│   ├── module.prop
│   ├── lib.sh                  # 共享函数库（探测/审计/计数锁）
│   ├── dsh-root.sh             # 守护本体
│   ├── service.sh              # 开机拉起
│   ├── customize.sh            # 安装设权限
│   └── uninstall.sh            # 卸载停守护
├── plugin/
│   ├── local-root-bridge/      # dsh-go 原生插件
│   │   └── lib/{adapter,client,index}.js
│   ├── rootctl/root-run.sh     # 手动调用脚本
│   └── skills/root-bridge/     # AI 技能
├── docs/
│   ├── 适配指南.md              # dsh-go 更新后怎么改
│   ├── 架构与升级点.md
│   └── 升级日志.md
└── build.sh                    # 打包
```

## 安装

### 一、刷模块

1. 把 `releases/dsh-root-bridge-pro-2.0.0.zip` 传到手机
2. KSU / Magisk → 模块 → 从本地安装 → 选这个 zip → 重启
3. 重启后解锁屏幕，打开一次 DSH Go，让 App 建出队列目录

### 二、装插件

1. 解压 `releases/dsh-root-bridge-pro-plugin-2.0.0.zip`
2. 把 `2-plugin/local-root-bridge` 放到 `~/.dsh/dsh-go/plugins/`
3. 把 `2-plugin/rootctl/root-run.sh` 放到 `~/rootctl/` 并 `chmod +x`
4. 把 `2-plugin/skills/root-bridge` 放到 `~/.dsh/skills/`
5. 执行 `dsh plugin --profile web add ~/.dsh/dsh-go/plugins/local-root-bridge`
6. 设置 › 本机引擎 › 重启

输入框上方出现「root 桥 · 在线 xx 秒」即装好。

### 三、验证

对 AI 说：用 root 桥跑一下 id 和 getenforce

返回 `uid=0` 和 `Enforcing` 就通了。

## 原理

- 开机后 `service.sh` 拉起 `dsh-root.sh`。
- 守护先探测引擎根（或读 `base.conf`），再以读写方式打开 `rootctl/wake` FIFO，平时阻塞在 `read -t 5`。
- App 把请求脚本写进 `rootctl/in/` 后往 FIFO 写一个字节，守护醒来 `mv` 认领并执行（最多 3 条并发）。
- 输出写 `out/`、退出码写 `status/`、完整记录写 `audit.jsonl`，长命令由 `timeout` 兜底。
- 每分钟写心跳 `status/alive`，并校验 FIFO 是否被重建。

## 状态文件

`status/stat`：

```
count=7      累计执行
fail=1       失败数
busy=0       是否有任务在跑
last=42      最近退出码
jobs=0       当前并发数
version=2.0.0  模块版本（插件据此握手）
engine=/data/user/0/<pkg>/files/runtime/rootfs/root
rss_kb=3316  守护内存占用
```

## 审计

- `/data/adb/dsh_root_bridge.audit.jsonl` — 每条命令完整记录：
  ```
  2026-12-07 03:34:42	{"id":"req-FAIL","code":42,"ms":11,"cmd":"exit 42"}
  ```
  命令里的换行转义成字面量 `\n`、tab 转空格、反斜杠翻倍，一行一条，可 `grep`、可还原。
- `/data/adb/dsh_root_bridge.log` — 守护事件（启动、就绪、FIFO 重建）。

## 适配 dsh-go 更新

见 [docs/适配指南.md](docs/适配指南.md)。三种场景：

- **换包名** → 无需改动（自动探测）
- **改 rootfs 挂载路径** → 改 `module/lib.sh` 的 `find` 模式和 `adapter.js` 的探测拼接
- **改队列目录名** → 改 `CTL_DIR_NAME` / `CTL_DIR` / `root-run.sh` 的 `BASE`

## 资源占用

- 常驻一个 sh 守护，RSS 约 3.3 MB（`stat.rss_kb` 实测）
- 空闲无子进程，每 60 秒写一次心跳
- 每个请求临时起 `timeout` + `sh`，毫秒级开销

## 安全

- 队列在 DSH Go 私有目录，其他 App 读不到；不开端口、不走网络
- 信任边界仍是引擎进程本身——拿到 `root_run` 即 uid 0
- **全量审计是唯一可事后追溯的护栏**，因此不做摘要截断
- 不设命令白名单（与上游一致）；需要白名单可在 `run_one` 入口加 `case` 拦截
- DSH Go 是 ccch1mneyyy 的开源项目，本模块和插件是第三方扩展，非官方组件

## 实机验证

在小米 K80 Pro（Android 17 / SDK 37 / KernelSU）上完成部署并实测：

```
$ printf 'id\ngetenforce\n' | bash ~/rootctl/root-run.sh
uid=0(root) gid=0(root) groups=0(root) context=u:r:ksu:s0
Enforcing
[exit code: 0]

$ printf 'getprop ro.product.model\n' | bash ~/rootctl/root-run.sh
24122RKC7C

$ printf 'ls /data/data | head -5\n' | bash ~/rootctl/root-run.sh
ai.x.grok
android
android.aosp.overlay
...
```

面板自检 5 项全绿（队列目录 / 唤醒管道 / 心跳 / 状态文件 / 排队请求）。

## 开发过程中修掉的真实缺陷

这些不是纸面推演，都是部署到真机上跑出来的：

| 缺陷 | 现象 | 根因 | 修法 |
|---|---|---|---|
| **`find /data/user` 全盘扫描** | 守护"启动后立刻消失"，看着像没启动 | 递归扫应用目录几十秒跑不完，`ENGINE_ROOT` 为空后死等 | 已知包名直查 + 一层包名遍历兜底，**46ms** 完成 |
| **SELinux 上下文缺 MLS 类别** | proot 内写 FIFO 报 Permission denied | 自建 `rootctl` 是 `app_data_file:s0`，父目录带 `:c191,c257,c512,c768` | `chcon -R` 对齐父目录 |
| **等待期不写心跳** | 面板只显示"未连接"，无法判断卡在哪 | 等 FIFO 循环里没写 `alive`/`phase` | 等待期也写，面板显示「等待中」 |
| **`ls -i` 不跟随符号链接**（上游遗留） | 每 6 分钟误判 FIFO 重建 | `/proc/self/fd/3` 返回链接自身 inode | 改 `ls -iL`，实测误报 0 次 |
| **执行子进程继承 FIFO fd** | 请求丢失、`jobs` 计数残留 | 子进程持有守护的 fd3 写端 | `</dev/null 3>&-` 隔离 |
| **槽位释放空转 5 秒** | 并发形同虚设 | 排队请求等下一个 `read -t 5` 超时 | 完成时主动写 FIFO 唤醒 |
| **请求重复执行** | 同一请求跑 3 次 | 子 shell 未 `rm` 就被下次扫描抓到 | 先 `mv` 到 `work/` 原子认领 |

第一条最关键：**上游 Elegy17 也走 `find` 思路**，在应用装得多的手机上同样会踩。

## 致谢

架构参考 [Elegy17/dsh-root-bridge](https://github.com/Elegy17/dsh-root-bridge)（FIFO 叫醒 + 文件队列 + 不开端口的设计很干净）。本版在其基础上做路径适配、并发、审计与稳定性增强。
