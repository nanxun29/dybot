import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { DouyinConfig } from './schema.ts'
import { DEFAULT_CONFIG, SCHEMA_VERSION } from './schema.ts'
import { validateConfig, type ValidationResult } from './validate.ts'
import { migrateConfig } from './migrate.ts'

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** 深合并：数组整体替换；对象递归；标量覆盖 */
export function deepMerge<T>(base: T, patch: unknown): T {
  if (!isPlainObject(patch)) return base
  if (!isPlainObject(base)) return patch as T
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) }
  for (const [k, v] of Object.entries(patch)) {
    const cur = out[k]
    out[k] = isPlainObject(cur) && isPlainObject(v) ? deepMerge(cur, v) : v
  }
  return out as T
}

export interface LoadResult extends ValidationResult {
  path: string
  created: boolean
}

export function defaultConfigPath(dshHome: string): string {
  return join(dshHome, 'plugins-data', 'dsh-aurabot-douyin', 'config.json')
}

/**
 * 读取配置：
 * - 文件不存在 → 用默认值（出厂 Observe），不写盘（由 UI 首次保存时才落盘）
 * - 存在但校验失败 → 保留文件、返回 errors，调用方应继续使用旧配置
 */
export function loadConfig(path?: string): LoadResult {
  if (!path || !existsSync(path)) {
    return { ...validateConfig(structuredClone(DEFAULT_CONFIG)), path: path ?? '', created: true }
  }
  let raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
  if (typeof raw.schemaVersion === 'number' && raw.schemaVersion < SCHEMA_VERSION) {
    raw = migrateConfig(raw)
  }
  const merged = deepMerge(structuredClone(DEFAULT_CONFIG), raw)
  merged.schemaVersion = SCHEMA_VERSION
  const result = validateConfig(merged)
  return { ...result, path, created: false }
}

export function saveConfig(path: string, cfg: DouyinConfig): ValidationResult {
  const result = validateConfig(cfg)
  if (!result.ok) return result
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify({ ...result.config, schemaVersion: SCHEMA_VERSION }, null, 2)}\n`, {
    mode: 0o600,
  })
  return result
}
