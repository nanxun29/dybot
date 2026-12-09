/**
 * 环境探针：一次性把「能不能跑 P2」的前提条件查清。
 * 用法：node --experimental-strip-types probes/env-probe.ts [--json]
 */
import { existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'

interface ProbeResult {
  name: string
  status: 'ok' | 'missing' | 'error'
  detail: string
}

function which(bin: string): string | undefined {
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which'
    const out = execFileSync(cmd, [bin], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\n')[0]
    return out?.trim() || undefined
  } catch {
    return undefined
  }
}

function findBrowser(): string | undefined {
  const candidates =
    process.platform === 'win32'
      ? [
          'C:/Program Files/Google/Chrome/Application/chrome.exe',
          'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
          'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
          'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
        ]
      : ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/snap/bin/chromium']
  return candidates.find((p) => existsSync(p))
}

const results: ProbeResult[] = []

results.push({ name: 'platform', status: 'ok', detail: `${process.platform} ${process.arch}` })
results.push({
  name: 'node',
  status: 'ok',
  detail: `${process.version}（需要 ≥22.13 才有 node:sqlite）`,
})

try {
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE t(a)')
  db.exec('CREATE VIRTUAL TABLE fts USING fts5(x)')
  db.close()
  results.push({ name: 'node:sqlite', status: 'ok', detail: 'DatabaseSync + FTS5 可用（本项目只用普通表 + 自研 BM25）' })
} catch (e) {
  results.push({ name: 'node:sqlite', status: 'error', detail: String((e as Error).message) })
}

const ffmpeg = which('ffmpeg')
const ffprobe = which('ffprobe')
results.push({
  name: 'ffmpeg',
  status: ffmpeg ? 'ok' : 'missing',
  detail: ffmpeg ? `${ffmpeg} / ${ffprobe ?? 'ffprobe 缺失'}` : 'PATH 中找不到 ffmpeg（P3 媒体管线会被降级）',
})

const browser = process.env.CHROME_PATH ?? findBrowser()
results.push({
  name: 'browser',
  status: browser ? 'ok' : 'missing',
  detail: browser ?? '未找到 Chrome/Chromium（可用 CHROME_PATH 指定）',
})

const docker = which('docker')
let dockerDetail = docker ?? '未安装'
if (docker) {
  try {
    const v = execFileSync('docker', ['version', '--format', '{{.Server.Version}}'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 8000,
    }).trim()
    dockerDetail = `client ✓ / daemon ${v}`
    results.push({ name: 'docker', status: 'ok', detail: dockerDetail })
  } catch (error) {
    const e = error as Error & { stderr?: Buffer | string }
    const detail = String(e.stderr ?? e.message).slice(0, 500)
    results.push({ name: 'docker', status: 'error', detail: `client 存在但无法访问 daemon（可能未启动或 IPC 权限受限）：${detail}` })
  }
} else {
  results.push({ name: 'docker', status: 'missing', detail: dockerDetail })
}

results.push({
  name: 'display',
  status: process.env.DISPLAY || process.env.WAYLAND_DISPLAY ? 'ok' : 'missing',
  detail: `DISPLAY=${process.env.DISPLAY ?? ''} WAYLAND_DISPLAY=${process.env.WAYLAND_DISPLAY ?? ''}`,
})

const wsl = process.platform === 'win32'
results.push({
  name: 'linux-runtime',
  status: process.platform === 'linux' ? 'ok' : 'missing',
  detail: wsl ? '当前是 Windows；Linux 结论需在目标机（容器或服务器）上复跑本探针' : '非 Linux',
})

for (const r of results) {
  const mark = r.status === 'ok' ? '✓' : r.status === 'missing' ? '—' : '✗'
  console.log(`${mark} ${r.name.padEnd(14)} ${r.detail}`)
}

if (process.argv.includes('--json')) {
  console.log('\n' + JSON.stringify(results, null, 2))
}
