// Provider-scoped concurrency limiter. Pure logic with injectable timers, so
// bun:test can drive leases and timeouts deterministically.
//
// One semaphore per resolved limit key. A request on provider A only ever
// waits on A's semaphore (or A's group), never on another provider's.

import { resolveLimit, type GateOptions, type ResolvedLimit } from "./config.ts"

export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export const realTimers: Timers = {
  setTimeout(fn, ms) {
    const handle = setTimeout(fn, ms)
    // A lease timer must never keep the server process alive.
    ;(handle as { unref?: () => void }).unref?.()
    return handle
  },
  clearTimeout(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>)
  },
}

type Waiter = {
  resolve: () => void
  reject: (error: Error) => void
  timer?: unknown
  settled: boolean
}

/** FIFO counting semaphore. `release` hands the slot to the oldest waiter. */
export class Semaphore {
  private activeCount = 0
  private readonly waiters: Waiter[] = []

  constructor(
    readonly max: number,
    private readonly timers: Timers = realTimers,
  ) {}

  get active(): number {
    return this.activeCount
  }

  get waiting(): number {
    return this.waiters.length
  }

  acquire(timeoutMs = 0): Promise<void> {
    if (this.activeCount < this.max) {
      this.activeCount++
      return Promise.resolve()
    }

    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = { resolve, reject, settled: false }
      this.waiters.push(waiter)

      if (timeoutMs > 0) {
        waiter.timer = this.timers.setTimeout(() => {
          if (waiter.settled) return
          const index = this.waiters.indexOf(waiter)
          if (index >= 0) this.waiters.splice(index, 1)
          waiter.settled = true
          reject(new Error(`timed out after ${timeoutMs}ms waiting for a slot`))
        }, timeoutMs)
      }
    })
  }

  release(): void {
    while (this.waiters.length > 0) {
      const next = this.waiters.shift()
      if (!next || next.settled) continue
      next.settled = true
      if (next.timer !== undefined) this.timers.clearTimeout(next.timer)
      // The active count is unchanged: the slot transfers to this waiter.
      next.resolve()
      return
    }
    if (this.activeCount > 0) this.activeCount--
  }

  /**
   * Unblock every waiter and forget held slots. Called when the plugin unloads
   * so an in-flight `context` hook cannot wait forever on a discarded gate.
   */
  drain(): void {
    while (this.waiters.length > 0) {
      const next = this.waiters.shift()
      if (!next || next.settled) continue
      next.settled = true
      if (next.timer !== undefined) this.timers.clearTimeout(next.timer)
      next.resolve()
    }
    this.activeCount = 0
  }
}

type Held = {
  key: string
  acquiredAt: number
  released: boolean
  release: () => void
}

type Pending = {
  cancelled: boolean
  requestedAt: number
}

export type GateManagerDeps = {
  timers?: Timers
  onWarn?: (message: string) => void
}

/**
 * Tracks one held slot per session. A session makes at most one primary model
 * call at a time, so the session ID is a sufficient slot key.
 */
export class GateManager {
  private readonly semaphores = new Map<string, Semaphore>()
  private readonly held = new Map<string, Held>()
  private readonly pending = new Map<string, Pending>()
  private readonly timers: Timers
  private readonly onWarn: (message: string) => void

  constructor(
    private readonly options: GateOptions,
    deps: GateManagerDeps = {},
  ) {
    this.timers = deps.timers ?? realTimers
    this.onWarn = deps.onWarn ?? (() => {})
  }

  resolve(providerID: string | undefined): ResolvedLimit | null {
    return resolveLimit(providerID, this.options)
  }

  private semaphore(limit: ResolvedLimit): Semaphore {
    let semaphore = this.semaphores.get(limit.key)
    if (!semaphore) {
      semaphore = new Semaphore(limit.max, this.timers)
      this.semaphores.set(limit.key, semaphore)
    }
    return semaphore
  }

  /**
   * Wait for a slot on the request's provider. Resolves when the caller may
   * dispatch; the matching `release(sessionID)` frees the slot.
   */
  async acquire(providerID: string | undefined, sessionID: string | undefined): Promise<void> {
    // Without a session ID there is nothing to key the hold on; never gate it.
    if (!sessionID) return

    const limit = this.resolve(providerID)
    if (!limit) return

    const existing = this.held.get(sessionID)
    if (existing) {
      // Same provider: the slot is already held (a retry, or a repeated hook).
      if (existing.key === limit.key) return
      // The session switched providers between steps; free the old slot first.
      existing.release()
    }

    const semaphore = this.semaphore(limit)
    const ticket: Pending = { cancelled: false, requestedAt: Date.now() }
    this.pending.set(sessionID, ticket)

    try {
      await semaphore.acquire(this.options.acquireTimeoutMs)
    } catch (error) {
      this.pending.delete(sessionID)
      // Better to dispatch ungated than to wedge the session forever.
      this.onWarn(`proceeding ungated for ${limit.key}: ${(error as Error).message} — ${this.describe()}`)
      return
    }

    this.pending.delete(sessionID)

    if (ticket.cancelled) {
      semaphore.release()
      return
    }

    let lease: unknown
    const held: Held = {
      key: limit.key,
      acquiredAt: Date.now(),
      released: false,
      release: () => {
        if (held.released) return
        held.released = true
        if (lease !== undefined) this.timers.clearTimeout(lease)
        semaphore.release()
        if (this.held.get(sessionID) === held) this.held.delete(sessionID)
      },
    }

    if (this.options.leaseMs > 0) {
      lease = this.timers.setTimeout(() => {
        this.onWarn(`lease expired for ${limit.key} (${sessionID}); releasing — ${this.describe()}`)
        held.release()
      }, this.options.leaseMs)
    }

    this.held.set(sessionID, held)
  }

  /**
   * Free the session's slot (no-op when it holds none). When `eventCreatedAt`
   * is supplied, an event created before the request was admitted is stale:
   * a delayed step-end from the previous step must not free the current hold
   * or cancel the current wait. Returns whether anything was freed.
   */
  release(sessionID: string | undefined, eventCreatedAt?: number): boolean {
    if (!sessionID) return false
    let freed = false
    const ticket = this.pending.get(sessionID)
    if (ticket && (eventCreatedAt === undefined || eventCreatedAt >= ticket.requestedAt)) {
      ticket.cancelled = true
      freed = true
    }
    const held = this.held.get(sessionID)
    if (held && (eventCreatedAt === undefined || eventCreatedAt >= held.acquiredAt)) {
      held.release()
      freed = true
    }
    return freed
  }

  releaseAll(): void {
    // Cancel queued acquires first so a drained waiter releases its slot.
    for (const ticket of this.pending.values()) ticket.cancelled = true
    for (const held of [...this.held.values()]) held.release()
    // Drain anything still waiting (more waiters than held slots).
    for (const semaphore of this.semaphores.values()) semaphore.drain()
    this.held.clear()
    this.pending.clear()
  }

  /**
   * Diagnostics for tests and a status surface. `heldMs` is wall-clock, so a
   * stuck slot is visible instead of silent.
   */
  state(): { active: number; waiting: number; held: { sessionID: string; key: string; heldMs: number }[] } {
    let active = 0
    let waiting = 0
    for (const semaphore of this.semaphores.values()) {
      active += semaphore.active
      waiting += semaphore.waiting
    }
    const now = Date.now()
    const held = [...this.held.entries()].map(([sessionID, entry]) => ({
      sessionID,
      key: entry.key,
      heldMs: Math.max(0, now - entry.acquiredAt),
    }))
    return { active, waiting, held }
  }

  /** One-line snapshot for logs. */
  describe(): string {
    const { active, waiting, held } = this.state()
    const heldText =
      held.length === 0
        ? ""
        : ` held=[${held.map((entry) => `${entry.sessionID}@${entry.key} ${Math.round(entry.heldMs / 1000)}s`).join(", ")}]`
    return `active=${active} waiting=${waiting}${heldText}`
  }
}
