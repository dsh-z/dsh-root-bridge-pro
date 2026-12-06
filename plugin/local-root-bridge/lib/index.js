// DSH Root Bridge Pro — 原生插件 v2.0.0
// 相比上游 v1.1.0 的升级：
//   - 路径探测集中在 adapter.js，适配 dsh-go 更新只改一个文件
//   - 版本握手：模块版本与插件期望不符时在面板提示
//   - 全量审计：面板可读 JSONL 审计日志（含完整命令）
//   - 状态条显示并发/忙碌/累计，面板显示引擎路径与模块版本
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { spawn } from 'node:child_process'
import {
  IN, OUT, ST, FIFO, MODULE_DIR, LOG_PATH, AUDIT_PATH,
  ensureQueue, detectHostEngineRoot
} from './adapter.js'
import {
  readStat, queuePending, runRoot, PROBE, parseProbe,
  localChecks, isOnline, heartbeatAge, sleep, readPhase
} from './client.js'

export const name = 'local-root-bridge'

const AUTHOR = 'RootBridgePro'
const PLUGIN_VERSION = '2.0.0'
const EXPECT_MODULE_MAJOR = 2

// 版本握手：模块版本主版本号与期望一致才算兼容
function moduleCompatible (stat) {
  const v = String(stat.version || '')
  const m = v.match(/^(\d+)/)
  if (!m) return { ok: false, reason: `模块版本未知（${v || '空'}）` }
  const major = Number(m[1])
  if (major !== EXPECT_MODULE_MAJOR) {
    return { ok: false, reason: `模块版本 v${v} 与插件期望 v${EXPECT_MODULE_MAJOR}.x 不匹配` }
  }
  return { ok: true }
}

// ─── root_run 工具 ────────────────────────────────────────────────────────

function defineRootTool () {
  return {
    name: 'root_run',
    description: '在手机本机以 root 权限执行一条命令（经本地 root 桥守护，不开端口不联网）。用于只有 root 才能做的事：读 /data 与 /data/data 下的 App 私有数据、pm / settings / logcat、改 hosts、静默装包、系统级截图等。安全边界：只在用户明确要求、或主动向用户说明目的并获同意后使用；改系统文件、删数据、装证书、动 Magisk 模块前先说明并确认。桥离线时返回 error=offline，不要重试，提示用户检查模块与重启。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        command: {
          type: 'string',
          description: '完整的 Android sh 命令，由 root 守护整份执行，stdout/stderr 一起返回。',
        },
        description: {
          type: 'string',
          description: '一句话说明这条命令做什么、为什么需要 root。',
        },
        timeout_ms: {
          type: 'integer',
          description: '等待结果毫秒数，默认 15000，最大 600000（守护单条上限 600 秒）。',
        },
      },
      required: ['command', 'description'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          online: { type: 'boolean' },
          code: { type: ['integer', 'null'] },
          output: { type: 'string' },
          elapsed_ms: { type: 'integer' },
          error: { type: 'string' },
        },
        required: ['online', 'code', 'output', 'elapsed_ms'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.error ? `[root 桥] ${value.error}` : `[exit code: ${value.code}]\n${value.output}`,
      }],
      presentationMeta: (_args, value) => {
        try {
          const failed = Boolean(value.error) || value.code !== 0
          let summary = String(value.output || '').trim().slice(0, 200)
          if (String(value.output || '').trim().length > 200) summary += ' …'
          const view = {
            type: 'stack',
            title: 'root 桥执行',
            children: [
              { type: 'metric', label: '桥状态', value: value.online ? '在线' : '离线', tone: value.online ? 'good' : 'bad' },
              { type: 'metric', label: '退出码', value: value.error ? '—' : String(value.code), tone: failed ? 'bad' : 'good' },
              { type: 'metric', label: '耗时', value: `${value.elapsed_ms ?? 0}ms` },
              { type: 'callout', text: value.error ? `失败：${value.error}` : (summary || '（无输出）'), tone: failed ? 'warn' : 'info' },
            ],
          }
          const json = JSON.stringify(view)
          return json.length < 8000 ? { 'dsh-go/view': view } : {}
        } catch { return {} }
      },
    },
    timeoutMs: 610000,
    presentCall: (_args) => ({ card: 'generic', kind: 'execute', title: 'root 执行' }),
    async execute (args, exec) {
      const started = Date.now()
      const command = typeof args?.command === 'string' ? args.command.trim() : ''
      if (!command) {
        return { online: true, code: null, output: '', elapsed_ms: 0, error: 'command 不能为空' }
      }
      if (command.length > 8192) {
        return { online: true, code: null, output: '', elapsed_ms: 0, error: 'command 太长（上限 8192 字节）' }
      }
      let timeoutMs = 15000
      if (args?.timeout_ms !== undefined && args?.timeout_ms !== null && args?.timeout_ms !== '') {
        const t = Number(args.timeout_ms)
        if (!Number.isFinite(t) || t <= 0) {
          return { online: true, code: null, output: '', elapsed_ms: 0, error: 'timeout_ms 必须是正整数' }
        }
        timeoutMs = Math.min(Math.round(t), 600000)
      }
      try {
        const { code, output } = await runRoot(command, timeoutMs, exec?.signal)
        return { online: true, code, output, elapsed_ms: Date.now() - started }
      } catch (error) {
        return { online: false, code: null, output: '', elapsed_ms: Date.now() - started, error: String(error?.message || error) }
      }
    },
  }
}

// ─── 面板操作脚本 ──────────────────────────────────────────────────────────

const RESTART_SCRIPT = [
  `MODDIR=${MODULE_DIR}`,
  `setsid sh -c 'sleep 4; kill $(cat ${MODULE_DIR}/pid) 2>/dev/null; sleep 1; /system/bin/sh ${MODULE_DIR}/dsh-root.sh >/dev/null 2>&1 &' >/dev/null 2>&1 &`,
  'echo 已安排重启守护',
].join('\n')

function restartDaemon () {
  if (!isOnline()) return { toast: '桥不在线，无法重启守护，请重启手机' }
  return {
    pending: { label: '正在重启守护', timeoutMs: 20000 },
    result: async () => {
      try { await runRoot(RESTART_SCRIPT, 8000) } catch {}
      await sleep(5500)
      const ok = isOnline()
      const { code } = await runRoot('echo ok', 8000).catch(() => ({ code: -1, output: '' }))
      const good = ok && code === 0
      return {
        toast: good ? '守护已重启' : '重启进行中，稍后点刷新确认',
        patch: {
          note: good ? '守护已重启，桥在线' : '重启结果未确认，点刷新查看',
          noteTone: good ? 'good' : 'warn',
          recent: [['—', good ? '守护已重启' : '重启进行中']],
        },
      }
    },
  }
}

function truncateLog () {
  if (!isOnline()) return { toast: '桥不在线，无法清空日志' }
  return {
    pending: { label: '正在清空日志', timeoutMs: 12000 },
    result: async () => {
      const { code } = await runRoot(`: > ${LOG_PATH}; : > ${AUDIT_PATH}; echo 已清空`, 8000).catch(() => ({ code: -1, output: '' }))
      const good = code === 0
      return {
        toast: good ? '日志已清空' : '清空失败，点刷新重试',
        patch: {
          recent: [['—', good ? '日志已清空' : '清空失败']],
          note: good ? '日志已清空，新请求会继续记录' : '清空日志失败',
          noteTone: good ? 'info' : 'warn',
        },
      }
    },
  }
}

// 生成 base.conf（把自动探测到的宿主引擎根写进模块目录，供下次适配）
async function genBaseConf () {
  const host = detectHostEngineRoot()
  if (!host) return { toast: '未能探测到宿主引擎根，请确认 dsh-go 已安装并打开过' }
  return {
    pending: { label: '正在生成 base.conf', timeoutMs: 12000 },
    result: async () => {
      const { code } = await runRoot(`mkdir -p ${MODULE_DIR}; echo '${host}' > ${MODULE_DIR}/base.conf; echo done`, 8000).catch(() => ({ code: -1 }))
      return {
        toast: code === 0 ? 'base.conf 已生成，下次守护启动将优先使用' : '写入失败',
        patch: { note: code === 0 ? `已固定引擎根：${host}` : '写入 base.conf 失败', noteTone: code === 0 ? 'good' : 'warn' },
      }
    },
  }
}

// ─── 状态快照 ──────────────────────────────────────────────────────────────

function statusSnapshot (locale) {
  const en = String(locale || '').startsWith('en')
  const age = heartbeatAge()
  const online = age !== null && age <= 180
  const stat = readStat()
  const queue = queuePending()
  const phase = readPhase()
  const waiting = online && phase === 'waiting-fifo'
  const state = waiting ? (en ? 'Waiting' : '等待中')
    : online ? (en ? 'Online' : '在线')
      : age === null ? (en ? 'Not found' : '未连接') : (en ? 'Offline' : '离线')
  const headline = waiting
    ? (en ? 'Waiting for the app' : '等待 App 就绪')
    : online
      ? (stat.busy ? (en ? 'Running a command' : '正在执行命令') : (en ? 'Ready for root' : '随时可用'))
      : (en ? 'Bridge is not running' : '守护没有在运行')
  const checks = localChecks()
  const badCount = checks.filter((c) => c.tone === 'bad').length
  return {
    state,
    stateBadge: state,
    stateTone: waiting ? 'warn' : online ? 'good' : 'bad',
    headline,
    age: age === null ? '—' : `${age}s`,
    busy: stat.busy ? (en ? 'Running' : '执行中') : (en ? 'Idle' : '空闲'),
    queue: queue === null ? '—' : String(queue),
    queueTone: queue > 0 ? 'warn' : undefined,
    count: stat.count === null ? '—' : String(stat.count),
    fail: stat.fail === null ? '—' : String(stat.fail),
    failTone: stat.fail > 0 ? 'bad' : undefined,
    info: [
      ['模块版本', stat.version || '—'],
      ['守护 PID', '—'],
      ['插件版本', PLUGIN_VERSION],
      ['作者', AUTHOR],
    ],
    enginePath: stat.engine || '—',
    checkLabel: badCount > 0 ? `自检 · ${badCount} 项异常` : '自检 · 全部正常',
    checkExpanded: badCount > 0,
    recent: [['—', online ? '读取中' : '—']],
    recentExpanded: false,
    checks,
    checkTags: checks.map((c) => ({ type: 'tag', text: c.title, tone: c.tone })),
    timeline: [['—', online ? '读取中' : '—']],
    note: waiting
      ? '守护已启动，正在等 App 建出队列目录与 FIFO：解锁屏幕并打开一次 DSH Go 即可'
      : online
        ? 'root 桥在线，正在读取模块信息…'
        : 'root 桥没在运行：模块没装、没重启，或屏幕还没解锁',
    noteTone: waiting ? 'warn' : online ? 'info' : 'warn',
  }
}

// [时间, 事件] → timeline 节点（label + 一行说明）
function toTimelineItem ([time, text]) {
  return {
    label: String(time),
    children: [{ type: 'text', text: String(text), style: { size: 'caption' } }],
  }
}

function detailSnapshot (info, locale) {
  const en = String(locale || '').startsWith('en')
  const age = heartbeatAge()
  const stat = readStat()
  const checks = localChecks()
  const badCount = checks.filter((c) => c.tone === 'bad').length
  const failNum = stat.fail !== null ? stat.fail : Number(info.failc) || 0
  return {
    state: en ? 'Online' : '在线',
    stateBadge: en ? 'Online' : '在线',
    stateTone: 'good',
    headline: stat.busy
      ? (en ? 'Running a command' : '正在执行命令')
      : (en ? 'Ready for root' : '随时可用'),
    age: age === null ? '—' : `${age}s`,
    busy: stat.busy ? (en ? 'Running' : '执行中') : (en ? 'Idle' : '空闲'),
    queue: queuePending() ?? '—',
    count: stat.count !== null ? String(stat.count) : info.count,
    fail: stat.fail !== null ? String(stat.fail) : info.failc,
    failTone: failNum > 0 ? 'bad' : undefined,
    info: [
      ['模块版本', info.version],
      ['守护 PID', info.pid],
      ['运行身份', `uid ${info.uid}`],
      ['SELinux', info.se],
      ['插件版本', PLUGIN_VERSION],
      ['作者', AUTHOR],
    ],
    enginePath: stat.engine || '—',
    checkLabel: badCount > 0 ? `自检 · ${badCount} 项异常` : '自检 · 全部正常',
    checkExpanded: badCount > 0,
    recent: info.recent,
    recentExpanded: false,
    checks,
    checkTags: checks.map((c) => ({ type: 'tag', text: c.title, tone: c.tone })),
    timeline: info.recent,
    note: `uid=${info.uid} · ${info.se} · 守护正常`,
    noteTone: 'good',
  }
}

// ─── 注册 ──────────────────────────────────────────────────────────────────

export function apply (ctx) {
  let tools
  try { tools = typeof ctx.get === 'function' ? ctx.get('tools') : ctx.tools } catch {}
  if (tools && typeof tools.register === 'function') {
    try {
      tools.register(defineRootTool())
    } catch (error) {
      ctx.logger?.warn?.('local-root-bridge: root_run 工具注册失败：', error)
    }
  }

  ctx.inject(['dshGo'], (ctx) => {
    ctx.dshGo.strip('root-status', (scope, emit, caps) => {
      const en = String(caps?.locale || '').startsWith('en')
      // 胶囊上限 24 字。原先把「在线秒数 + 累计次数」都塞进去，一眼看去很长；
      // 这里只留状态词，明细交给点开后的面板。
      const tick = () => {
        const age = heartbeatAge()
        if (age === null) {
          emit({ text: en ? 'Root · off' : 'root 未连接', tone: 'warn' })
          return
        }
        if (age > 180) {
          emit({ text: en ? 'Root · offline' : 'root 离线', tone: 'bad' })
          return
        }
        const stat = readStat()
        if (stat.busy) {
          emit({ text: en ? 'Root · running' : 'root 执行中', tone: 'info' })
          return
        }
        emit({ text: en ? 'Root · ready' : 'root 就绪', tone: 'good' })
      }
      tick()
      const timer = setInterval(tick, 20000)
      return () => clearInterval(timer)
    })

    ctx.dshGo.panel('root-panel', {
      view: (scope, caps) => {
        const en = String(caps?.locale || '').startsWith('en')
        // badge / codeBlock 的 text / code 只接受静态字符串（绑定会被检查器判错），
        // 所以在 view 里直接读一次状态求值；这两处也不需要跟着数据流实时跳。
        const snap = statusSnapshot(caps?.locale)
        const online = snap.stateTone === 'good'
        // timeline.items 必须给数组字面量（绑定会被检查器判为「没有一项能画」），
        // 所以和 badge.text 一样，在 view 里直接求值。
        const timelineItems = (snap.timeline || []).map(toTimelineItem)
        const checkTags = (snap.checks || []).map((c) => ({ type: 'tag', text: c.title, tone: c.tone }))
        return {
        v: 2,
        type: 'stack',
        title: 'root 桥 Pro',
        style: { gap: 'M' },
        children: [
          // ① 主状态卡：badge 定位 + 大标题 + 一句说明，一眼看出能不能用
          {
            type: 'stack',
            style: { card: 'tinted', padding: 'L', gap: 'S' },
            children: [
              {
                type: 'row',
                style: { align: 'center' },
                children: [
                  { type: 'badge', text: snap.state || (en ? 'Unknown' : '未知'), tone: { $: 'data.stateTone' } },
                  { type: 'spacer' },
                  { type: 'text', text: 'root_run', tone: 'muted', style: { size: 'mono' } },
                ],
              },
              { type: 'text', text: { $: 'data.headline' }, style: { size: 'title', weight: 'semibold' } },
              { type: 'text', text: { $: 'data.note' }, tone: 'muted', style: { size: 'caption', maxLines: 3 } },
            ],
          },

          // ② 指标：心跳单独一行（最常看），其余三项并排
          {
            type: 'row',
            style: { gap: 'M' },
            children: [
              { type: 'metric', label: '心跳', value: { $: 'data.age' }, caption: '守护存活' },
              { type: 'metric', label: '累计执行', value: { $: 'data.count' }, caption: '次' },
              { type: 'metric', label: '失败', value: { $: 'data.fail' }, tone: { $: 'data.failTone' }, caption: '次' },
            ],
          },

          // ③ 自检：正常时一行 tag 全绿，异常才展开明细
          {
            type: 'stack',
            style: { card: 'surface', padding: 'M', gap: 'S' },
            children: [
              {
                type: 'row',
                style: { align: 'center' },
                children: [
                  { type: 'text', text: { $: 'data.checkLabel' }, style: { size: 'caption', weight: 'medium' } },
                  { type: 'spacer' },
                  { type: 'text', text: { $: 'data.queue' }, tone: 'muted', style: { size: 'caption' } },
                  { type: 'text', text: ' 个排队', tone: 'muted', style: { size: 'caption' } },
                ],
              },
              { type: 'row', style: { gap: 'S' }, children: checkTags },
              {
                type: 'collapsible',
                label: '异常明细',
                expanded: { $: 'data.checkExpanded' },
                children: [{ type: 'list', items: { $: 'data.checks' } }],
              },
            ],
          },

          // ④ 最近事件：timeline 比 table 更像日志流，也更好看
          {
            type: 'collapsible',
            label: '最近事件',
            expanded: { $: 'data.recentExpanded' },
            children: [{ type: 'timeline', items: timelineItems }],
          },

          // ⑤ 技术细节：默认收起，路径用 codeBlock 可横向滚动
          {
            type: 'collapsible',
            label: '技术细节',
            expanded: false,
            children: [
              { type: 'keyValue', items: { $: 'data.info' } },
              { type: 'codeBlock', code: snap.enginePath || '—', language: 'text' },
            ],
          },

          // ⑥ 操作区
          {
            type: 'row',
            style: { gap: 'S' },
            children: [
              { type: 'actions', items: [
                { label: '刷新', action: 'refresh', style: 'primary', icon: 'refresh' },
                { label: '自检', action: 'selfcheck', icon: 'check' },
              ] },
            ],
          },
          { type: 'actions', items: [
            { label: '重建队列', action: 'rebuild', icon: 'retry' },
            { label: '存 base.conf', action: 'genbaseconf', icon: 'save' },
          ] },
          { type: 'confirm', id: 'restart', confirmLabel: '重启守护', cancelLabel: '取消' },
          { type: 'confirm', id: 'truncate-log', confirmLabel: '清空日志', cancelLabel: '取消' },
        ],
        }
      },
      data: (scope, emit, caps) => {
        const base = statusSnapshot(caps?.locale)
        emit(base)
        if (!isOnline()) return
        runRoot(PROBE, 12000)
          .then(({ code, output }) => {
            if (code !== 0) throw new Error(`exit ${code}`)
            const info = parseProbe(output)
            const detail = detailSnapshot(info, caps?.locale)
            // 版本握手检查
            const compat = moduleCompatible(readStat())
            if (!compat.ok) {
              detail.note = compat.reason
              detail.noteTone = 'warn'
            }
            emit(detail)
          })
          .catch(() => {
            emit({ ...base, recent: [['—', '查询失败']], note: '桥在线但查询失败，点刷新重试', noteTone: 'warn' })
          })
      },
      actions: {
        refresh: () => ({ refresh: true }),
        selfcheck: () => {
          const checks = localChecks()
          const total = checks.length
          const ok = checks.filter((c) => c.tone === 'good').length
          const bad = checks.filter((c) => c.tone === 'bad').length
          const note = bad > 0 ? `${ok}/${total} 项正常，${bad} 项有问题` : `${ok}/${total} 项正常`
          return {
            toast: note,
            patch: { checks, note, noteTone: bad > 0 ? 'warn' : 'good' },
          }
        },
        rebuild: async () => {
          await ensureQueue()
          let fifoOk = false
          try { fifoOk = fs.statSync(FIFO()).isFIFO() } catch {}
          if (!fifoOk) {
            try { fs.rmSync(FIFO(), { force: true }) } catch {}
            await new Promise((resolve) => {
              const child = spawn('mkfifo', [FIFO()])
              child.on('error', resolve)
              child.on('exit', resolve)
            })
          }
          return { toast: '队列已重建', refresh: true }
        },
        genbaseconf: () => genBaseConf(),
        restart: (_scope, event) => {
          if (!event?.value?.confirmed) return {}
          return restartDaemon()
        },
        'truncate-log': (_scope, event) => {
          if (!event?.value?.confirmed) return {}
          return truncateLog()
        },
      },
    })
  })
}
