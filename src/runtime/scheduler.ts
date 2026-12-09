/**
 * 调度器：同 Key 严格串行，跨 Key 受限并发。
 * 语义对照架构 §9：同一联系人连发不能并发回；浏览器能力有限，全局只开 2 条。
 */
export class Scheduler {
  private tails = new Map<string, Promise<void>>()
  private running = 0
  private waiting: Array<() => void> = []
  private readonly maxConcurrent: number

  constructor(opts: { maxConcurrent?: number } = {}) {
    this.maxConcurrent = Math.max(1, opts.maxConcurrent ?? 2)
  }

  get stats(): { running: number; waiting: number; keys: number } {
    return { running: this.running, waiting: this.waiting.length, keys: this.tails.size }
  }

  private async acquire(): Promise<void> {
    if (this.running < this.maxConcurrent) {
      this.running += 1
      return
    }
    await new Promise<void>((resolve) => this.waiting.push(resolve))
    this.running += 1
  }

  private release(): void {
    this.running -= 1
    const next = this.waiting.shift()
    if (next) next()
  }

  private async withSlot<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire()
    try {
      return await fn()
    } finally {
      this.release()
    }
  }

  /** 同 key 串行；不同 key 受全局并发限制 */
  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve()
    const current: Promise<T> = prev.then(
      () => this.withSlot(fn),
      () => this.withSlot(fn),
    )
    const settled: Promise<void> = current.then(
      () => undefined,
      () => undefined,
    )
    this.tails.set(key, settled)
    void settled.then(() => {
      if (this.tails.get(key) === settled) this.tails.delete(key)
    })
    return current
  }
}
