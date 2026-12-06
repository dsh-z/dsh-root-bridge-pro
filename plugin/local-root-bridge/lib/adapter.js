// DSH Root Bridge Pro — 路径适配层
// 把「引擎根 / 队列目录 / 模块目录」的定位集中在这里。
// 后续 dsh-go 更新若改了目录结构或包名，只改这个文件即可。
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'

export const MODULE_ID = 'dsh_root_bridge_pro'
export const CTL_DIR = 'rootctl'

// 引擎根（proot 视角）：~ 就是宿主侧的 rootfs/root
export function engineRoot () {
  return process.env.HOME || '/root'
}

// 队列根目录
export function ctlBase () {
  return path.join(engineRoot(), CTL_DIR)
}

export const IN = () => path.join(ctlBase(), 'in')
export const OUT = () => path.join(ctlBase(), 'out')
export const ST = () => path.join(ctlBase(), 'status')
export const FIFO = () => path.join(ctlBase(), 'wake')

// 模块目录（宿主侧绝对路径，root 视角）
export const MODULE_DIR = `/data/adb/modules/${MODULE_ID}`
export const LOG_PATH = '/data/adb/dsh_root_bridge.log'
export const AUDIT_PATH = '/data/adb/dsh_root_bridge.audit.jsonl'

// 探测引擎根目录（宿主侧路径）：供模块侧 base.conf 自动生成时参考
// 返回宿主侧的 <pkg>/files/runtime/rootfs/root，找不到返回 null
export function detectHostEngineRoot () {
  const candidates = []
  const userDirs = []
  try {
    for (const d of fs.readdirSync('/data/user')) {
      userDirs.push(`/data/user/${d}`)
    }
  } catch {}
  for (const u of userDirs) {
    try {
      const files = fs.readdirSync(`${u}`)
      for (const pkg of files) {
        const p = path.join(u, pkg, 'files', 'runtime', 'rootfs', 'root')
        if (fs.existsSync(p)) candidates.push(p)
      }
    } catch {}
  }
  return candidates[0] || null
}

// 判断 FIFO 是否正常
export function fifoOk () {
  try { return fs.statSync(FIFO()).isFIFO() } catch { return false }
}

// 唤醒（写一个字节）；守护不在时由 timeout 兜住
export async function wake (timeoutSec = 5) {
  await ensureQueue()
  await new Promise((resolve, reject) => {
    const child = spawn('timeout', [String(timeoutSec), 'sh', '-c', 'printf "w\\n" > "$1"', 'sh', FIFO()], { stdio: 'ignore' })
    child.on('error', reject)
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error('offline'))))
  })
}

export async function ensureQueue () {
  await import('node:fs/promises').then(async (fsp) => {
    await fsp.mkdir(IN(), { recursive: true })
    await fsp.mkdir(OUT(), { recursive: true })
    await fsp.mkdir(ST(), { recursive: true })
  })
  if (!fifoOk()) {
    await new Promise((resolve) => {
      const child = spawn('mkfifo', [FIFO()])
      child.on('error', resolve)
      child.on('exit', resolve)
    })
  }
}

export function readText (file) {
  try { return fs.readFileSync(file, 'utf8').trim() } catch { return '' }
}

export function heartbeatAge () {
  const t = Number(readText(path.join(ST(), 'alive')))
  if (!Number.isFinite(t) || t <= 0) return null
  return Math.max(0, Math.floor(Date.now() / 1000) - t)
}

export function isOnline (maxAge = 180) {
  const age = heartbeatAge()
  return age !== null && age <= maxAge
}
