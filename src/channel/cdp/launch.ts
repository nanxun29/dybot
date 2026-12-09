export type DeployMode = 'headless' | 'xvfb' | 'remote-cdp'

export interface LaunchInput {
  mode: DeployMode
  profileDir: string
  cdpPort: number
  display?: string
  binary?: string
  /** remote-cdp 模式下要连的端点 */
  endpoint?: string
}

export interface LaunchPlan {
  mode: DeployMode
  /** remote-cdp 不启动本地浏览器 */
  spawn: boolean
  binary?: string
  args: string[]
  display?: string
  cdpPort?: number
  requiresXvfb: boolean
  connectTo?: string
  notes: string[]
}

/**
 * 三种运行模式的启动计划（纯函数，便于测试与在 Linux/容器里复用）。
 *
 * - headless：无显示服务器，靠 `--headless=new`。注意：无头下扫码/过验证码需要另想办法。
 * - xvfb：占位虚拟显示，有头 Chromium 跑在里面，配合 noVNC 人工登录。
 * - remote-cdp：浏览器在别处（sidecar 容器），本地只连 CDP，不启动进程。
 */
export function planLaunch(input: LaunchInput): LaunchPlan {
  const { mode, profileDir, cdpPort } = input
  const baseArgs = [
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-dev-shm-usage',
    '--disable-features=Translate,MediaRouter',
  ]

  if (mode === 'remote-cdp') {
    if (!input.endpoint) {
      throw new Error('remote-cdp 模式必须提供 CDP endpoint（例如 http://browser-avatar:9222）')
    }
    return {
      mode,
      spawn: false,
      args: [],
      requiresXvfb: false,
      connectTo: input.endpoint,
      notes: ['浏览器由 sidecar 提供；本进程只连 CDP', 'CDP 不应暴露公网'],
    }
  }

  const notes: string[] = []
  const args = [...baseArgs]

  if (mode === 'headless') {
    args.unshift('--headless=new')
    args.unshift('--disable-gpu')
    notes.push('无头模式无法人工扫码；登录需预先导入 Profile 或用 noVNC 走 xvfb 模式')
  } else {
    const display = input.display ?? ':99'
    notes.push(`需要 Xvfb 提供 ${display}`)
    notes.push('人工登录走 noVNC，只绑 127.0.0.1')
  }

  args.push(`--remote-debugging-port=${cdpPort}`, '--remote-debugging-address=127.0.0.1', 'about:blank')

  return {
    mode,
    spawn: true,
    binary: input.binary,
    args,
    display: mode === 'xvfb' ? (input.display ?? ':99') : undefined,
    cdpPort,
    requiresXvfb: mode === 'xvfb',
    notes,
  }
}
