// DSH Root Bridge Pro — 客户端：root 执行、状态读取、审计解析
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import {
  IN, OUT, ST, FIFO, MODULE_DIR, LOG_PATH, AUDIT_PATH,
  ensureQueue, wake, readText, heartbeatAge, isOnline
} from './adapter.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// 读状态文件（模块 2.0.0 起：count/fail/busy/last/jobs/version/engine/rss_kb）
export function readStat () {
  const out = { count: null, fail: null, busy: '', last: null, jobs: null, version: '', engine: '', rss: null }
  for (const line of readText(path.join(ST(), 'stat')).split('\n')) {
    const m = line.match(/^([a-z_]+)=(.*)$/)
    if (!m) continue
    const k = m[1]; const v = m[2]
    if (k === 'busy') { out.busy = v === '1' || v === '1.0' || v === 'true' ? true : false; continue }
    if (k === 'last') { out.last = v === '-' ? null : Number(v); continue }
    if (k === 'version' || k === 'engine') { out[k] = v; continue }
    const n = Number(v)
    if (Number.isFinite(n)) out[k] = n
  }
  return out
}

export function queuePending () {
  try { return fs.readdirSync(IN()).filter((f) => f.endsWith('.sh')).length } catch { return null }
}

// 守护阶段：ready = 正常工作；waiting-fifo = 在等 App 建目录/FIFO（解锁前）
export function readPhase () {
  const v = readText(path.join(ST(), 'phase'))
  return v.includes('phase=') ? v.split('phase=')[1].trim() : ''
}

// 核心：以 root 执行一条命令
export async function runRoot (script, timeoutMs = 15000, signal) {
  await ensureQueue()
  const id = `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const request = path.join(IN(), `${id}.sh`)
  await fsp.writeFile(path.join(IN(), `.${id}.tmp`), `${script}\n`)
  await fsp.rename(path.join(IN(), `.${id}.tmp`), request)
  try {
    await wake()
  } catch {
    await fsp.rm(request, { force: true })
    throw new Error('offline')
  }
  const codeFile = path.join(ST(), `${id}.code`)
  const outFile = path.join(OUT(), `${id}.out`)
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (signal?.aborted) {
      await fsp.rm(request, { force: true }).catch(() => {})
      throw new Error('aborted')
    }
    if (fs.existsSync(codeFile)) {
      const code = Number(readText(codeFile)) || 0
      const output = readText(outFile)
      await fsp.rm(outFile, { force: true }).catch(() => {})
      await fsp.rm(codeFile, { force: true }).catch(() => {})
      return { code, output }
    }
    await sleep(50)
  }
  await fsp.rm(request, { force: true }).catch(() => {})
  throw new Error('timeout')
}

// 探测脚本：一次请求拿齐模块信息
export const PROBE = [
  `P=$(cat ${MODULE_DIR}/pid 2>/dev/null)`,
  'echo "PID=$P"',
  `echo "VER=$(sed -n 's/^version=//p' ${MODULE_DIR}/module.prop 2>/dev/null | head -1)"`,
  'echo "UIDR=$(id -u)"',
  'echo "SE=$(getenforce 2>/dev/null)"',
  `echo "CNT=$(grep -c '	{"id"' ${AUDIT_PATH} 2>/dev/null)"`,
  `echo "FAILC=$(grep -c '"code":[1-9]' ${AUDIT_PATH} 2>/dev/null)"`,
  'echo "---LOG---"',
  `tail -n 6 ${LOG_PATH} 2>/dev/null`,
].join('\n')

// 解析探测输出
export function parseProbe (output) {
  const mark = output.indexOf('---LOG---')
  const head = mark >= 0 ? output.slice(0, mark) : output
  const log = mark >= 0 ? output.slice(mark + 9) : ''
  const info = { version: '—', pid: '—', count: '—', failc: '—', uid: '—', se: '—' }
  for (const line of head.split('\n')) {
    const m = line.match(/^(PID|VER|UIDR|SE|CNT|FAILC)=(.*)$/)
    if (!m) continue
    const value = m[2].trim()
    if (m[1] === 'PID' && value) info.pid = value
    if (m[1] === 'VER' && value) info.version = value
    if (m[1] === 'CNT' && value) info.count = value
    if (m[1] === 'FAILC' && value) info.failc = value
    if (m[1] === 'UIDR' && value) info.uid = value
    if (m[1] === 'SE' && value) info.se = value
  }
  const recent = log.split('\n').filter(Boolean).slice(-5).map(summarize)
  if (recent.length === 0) recent.push(['—', '暂无记录'])
  return { ...info, recent }
}

// 日志行 → [时间, 事件] 摘要
function summarize (line) {
  const m = line.match(/^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d)\t(.*)$/)
  if (!m) return ['—', line.slice(0, 14)]
  const ev = m[3]
  if (ev.startsWith('守护启动')) return [m[2].slice(0, 5), '守护启动']
  if (ev.startsWith('检测到 FIFO')) return [m[2].slice(0, 5), 'FIFO 重建']
  if (ev.startsWith('就绪')) return [m[2].slice(0, 5), '就绪']
  return [m[2].slice(0, 5), ev.slice(0, 14)]
}

// 本地自检（不发 root 请求）
export function localChecks () {
  const checks = []
  const dirsOk = [IN(), OUT(), ST()].every((d) => fs.existsSync(d))
  checks.push({ title: '队列目录', subtitle: dirsOk ? 'in / out / status 齐全' : '目录缺失', tone: dirsOk ? 'good' : 'bad' })
  let fifoOk = false
  try { fifoOk = fs.statSync(FIFO()).isFIFO() } catch {}
  checks.push({ title: '唤醒管道', subtitle: fifoOk ? 'FIFO 正常' : 'FIFO 缺失', tone: fifoOk ? 'good' : 'bad' })
  const age = heartbeatAge()
  checks.push({ title: '心跳', subtitle: age === null ? '从未收到' : `${age}s 前`, tone: age !== null && age <= 180 ? 'good' : 'bad' })
  const stat = readStat()
  checks.push({ title: '状态文件', subtitle: stat.count === null ? '无（模块 <2.0.0）' : `count=${stat.count} fail=${stat.fail}`, tone: stat.count === null ? 'warn' : 'good' })
  const queue = queuePending()
  checks.push({ title: '排队请求', subtitle: queue === null ? '未知' : `${queue} 个`, tone: queue > 0 ? 'warn' : 'good' })
  return checks
}

export { isOnline, heartbeatAge, sleep }
