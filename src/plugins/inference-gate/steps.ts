// Tracks which sessions are inside a model call. Child-first uses this to wait
// for a child's current call instead of its whole turn: tool execution does not
// decode, so it must not delay the parent.

export class StepTracker {
  private readonly active = new Set<string>()
  private readonly waiters = new Map<string, Set<() => void>>()

  started(sessionID: string): void {
    if (sessionID) this.active.add(sessionID)
  }

  ended(sessionID: string): void {
    if (!sessionID) return
    this.active.delete(sessionID)
    const pending = this.waiters.get(sessionID)
    if (!pending) return
    this.waiters.delete(sessionID)
    for (const resolve of pending) resolve()
  }

  isInStep(sessionID: string): boolean {
    return this.active.has(sessionID)
  }

  /** Resolves when the session's current model call ends; immediate if idle. */
  waitForStepEnd(sessionID: string): Promise<void> {
    if (!this.active.has(sessionID)) return Promise.resolve()
    return new Promise<void>((resolve) => {
      let pending = this.waiters.get(sessionID)
      if (!pending) {
        pending = new Set()
        this.waiters.set(sessionID, pending)
      }
      pending.add(resolve)
    })
  }

  /** Unblock every waiter when the plugin unloads. */
  clear(): void {
    this.active.clear()
    for (const pending of this.waiters.values()) for (const resolve of pending) resolve()
    this.waiters.clear()
  }
}
