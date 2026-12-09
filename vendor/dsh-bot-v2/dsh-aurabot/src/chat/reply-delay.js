export function createReplyDelayCoordinator() {
  const waits = new Map()
  let disposed = false
  const finish = (key) => {
    const entry = waits.get(key)
    if (!entry) return false
    clearTimeout(entry.timer)
    waits.delete(key)
    entry.resolve()
    return true
  }
  return {
    wait(key, delayMs) {
      const id = String(key)
      if (disposed || !(Number(delayMs) > 0)) return Promise.resolve()
      const existing = waits.get(id)
      if (existing) return existing.promise
      let resolve
      const promise = new Promise((done) => { resolve = done })
      const timer = setTimeout(() => finish(id), Math.min(6 * 60 * 60_000, Math.ceil(Number(delayMs))))
      timer.unref?.()
      waits.set(id, { timer, resolve, promise })
      return promise
    },
    settle(key) { return finish(String(key)) },
    cancel(key) { return finish(String(key)) },
    pending(key) { return waits.has(String(key)) },
    settleAll() { for (const key of waits.keys()) finish(key) },
    dispose() {
      disposed = true
      for (const key of waits.keys()) finish(key)
    },
  }
}
