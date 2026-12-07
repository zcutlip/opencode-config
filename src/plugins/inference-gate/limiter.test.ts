import { describe, expect, test } from "bun:test"
import { parseGateOptions } from "./config.ts"
import { GateManager, type Timers } from "./limiter.ts"

const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

/** Manually advanced clock, so lease and acquire-timeout tests are instant. */
function fakeTimers() {
  let now = 0
  let nextID = 0
  const pending = new Map<number, { at: number; fn: () => void }>()

  const timers: Timers = {
    setTimeout(fn, ms) {
      const id = ++nextID
      pending.set(id, { at: now + ms, fn })
      return id
    },
    clearTimeout(handle) {
      pending.delete(handle as number)
    },
  }

  const tick = (ms: number) => {
    now += ms
    let ran = true
    while (ran) {
      ran = false
      for (const [id, entry] of [...pending]) {
        if (entry.at <= now) {
          pending.delete(id)
          entry.fn()
          ran = true
        }
      }
    }
  }

  return { timers, tick }
}

describe("same provider", () => {
  test("a second session waits for the first to release", async () => {
    const gate = new GateManager(parseGateOptions({ providers: { nativ: 1 } }))
    await gate.acquire("nativ", "build")

    let acquired = false
    const second = gate.acquire("nativ", "commit").then(() => {
      acquired = true
    })
    await flush()
    expect(acquired).toBe(false)
    expect(gate.state().waiting).toBe(1)

    gate.release("build")
    await second
    expect(acquired).toBe(true)
    expect(gate.state().active).toBe(1)

    gate.release("commit")
    expect(gate.state().active).toBe(0)
  })

  test("a limit above one admits that many concurrently", async () => {
    const gate = new GateManager(parseGateOptions({ providers: { nativ: 2 } }))
    await gate.acquire("nativ", "a")
    await gate.acquire("nativ", "b")
    expect(gate.state().active).toBe(2)

    let third = false
    void gate.acquire("nativ", "c").then(() => {
      third = true
    })
    await flush()
    expect(third).toBe(false)
  })

  test("re-acquiring the same session and provider is idempotent", async () => {
    const gate = new GateManager(parseGateOptions({ providers: { nativ: 1 } }))
    await gate.acquire("nativ", "build")
    await gate.acquire("nativ", "build")
    expect(gate.state().active).toBe(1)
    expect(gate.state().held.map((entry) => entry.sessionID)).toEqual(["build"])
  })
})

describe("provider isolation", () => {
  test("an unlisted provider never waits behind a gated one", async () => {
    const gate = new GateManager(parseGateOptions({ providers: { nativ: 1 } }))
    await gate.acquire("nativ", "build")

    let acquired = false
    const remote = gate.acquire("opencode-go", "commit").then(() => {
      acquired = true
    })
    await flush()
    expect(acquired).toBe(true)
    await remote
    expect(gate.state().held.map((entry) => entry.sessionID)).toEqual(["build"])
  })

  test("two listed providers get independent budgets", async () => {
    const gate = new GateManager(parseGateOptions({ providers: { nativ: 1, "opencode-go": 1 } }))
    await gate.acquire("nativ", "build")
    await gate.acquire("opencode-go", "commit")
    expect(gate.state().active).toBe(2)
    expect(gate.state().waiting).toBe(0)
  })

  test("a group shares one budget across its providers", async () => {
    const gate = new GateManager(
      parseGateOptions({ groups: [{ name: "local-gpu", providers: ["nativ", "other-mlx"], maxConcurrent: 1 }] }),
    )
    await gate.acquire("nativ", "build")

    let acquired = false
    const sibling = gate.acquire("other-mlx", "commit").then(() => {
      acquired = true
    })
    await flush()
    expect(acquired).toBe(false)

    gate.release("build")
    await sibling
    expect(acquired).toBe(true)
  })

  test("a session that switches providers releases its old slot", async () => {
    const gate = new GateManager(parseGateOptions({ providers: { nativ: 1, "opencode-go": 1 } }))
    await gate.acquire("nativ", "build")
    expect(gate.state().active).toBe(1)

    await gate.acquire("opencode-go", "build")
    expect(gate.state().active).toBe(1)
    expect(gate.state().held.map((entry) => entry.sessionID)).toEqual(["build"])
  })
})

describe("safety valves", () => {
  test("a lease releases a slot that was never freed", async () => {
    const { timers, tick } = fakeTimers()
    const gate = new GateManager(parseGateOptions({ providers: { nativ: 1 }, leaseMs: 1000 }), { timers })
    await gate.acquire("nativ", "build")

    let acquired = false
    const second = gate.acquire("nativ", "commit").then(() => {
      acquired = true
    })
    await flush()
    expect(acquired).toBe(false)

    tick(1000)
    await second
    expect(acquired).toBe(true)
  })

  test("an acquire timeout proceeds ungated with a warning", async () => {
    const { timers, tick } = fakeTimers()
    const warnings: string[] = []
    const gate = new GateManager(parseGateOptions({ providers: { nativ: 1 }, acquireTimeoutMs: 50 }), {
      timers,
      onWarn: (message) => warnings.push(message),
    })
    await gate.acquire("nativ", "build")

    let acquired = false
    const second = gate.acquire("nativ", "commit").then(() => {
      acquired = true
    })
    await flush()
    expect(acquired).toBe(false)

    tick(50)
    await second
    expect(acquired).toBe(true)
    expect(warnings.some((warning) => warning.includes("ungated"))).toBe(true)
  })

  test("an acquire without a session id is a no-op", async () => {
    const gate = new GateManager(parseGateOptions({ providers: { nativ: 1 } }))
    await gate.acquire("nativ", undefined)
    expect(gate.state().active).toBe(0)
    expect(gate.state().held).toEqual([])
    gate.release(undefined)
  })

  test("releaseAll unblocks queued acquires", async () => {
    const gate = new GateManager(parseGateOptions({ providers: { nativ: 1 } }))
    await gate.acquire("nativ", "a")
    let acquired = false
    const second = gate.acquire("nativ", "b").then(() => {
      acquired = true
    })
    await flush()
    expect(acquired).toBe(false)

    gate.releaseAll()
    await second
    expect(acquired).toBe(true)
    expect(gate.state().active).toBe(0)
    expect(gate.state().held).toEqual([])
  })

  test("releaseAll frees everything", async () => {
    const gate = new GateManager(parseGateOptions({ providers: { nativ: 2 } }))
    await gate.acquire("nativ", "a")
    await gate.acquire("nativ", "b")
    expect(gate.state().active).toBe(2)

    gate.releaseAll()
    expect(gate.state().active).toBe(0)
    expect(gate.state().held).toEqual([])
  })

  test("an unlimited provider is never tracked", async () => {
    const gate = new GateManager(parseGateOptions({ providers: { nativ: 1 } }))
    await gate.acquire("opencode-go", "commit")
    expect(gate.state().held).toEqual([])
    expect(gate.state().active).toBe(0)
  })
})

describe("stale release events", () => {
  test("an event created before the hold cannot free it", async () => {
    const gate = new GateManager(parseGateOptions({ providers: { nativ: 1 } }))
    await gate.acquire("nativ", "build")
    const acquiredAt = Date.now()

    // A delayed step-end from the *previous* step, older than the acquire.
    expect(gate.release("build", acquiredAt - 1)).toBe(false)
    expect(gate.state().held.map((entry) => entry.sessionID)).toEqual(["build"])

    // A step-end that is newer than the acquire does free it.
    expect(gate.release("build", acquiredAt + 1)).toBe(true)
    expect(gate.state().held).toEqual([])
  })

  test("an event created at the acquire time frees the hold", async () => {
    const gate = new GateManager(parseGateOptions({ providers: { nativ: 1 } }))
    await gate.acquire("nativ", "build")
    const acquiredAt = Date.now()

    gate.release("build", acquiredAt)
    expect(gate.state().held).toEqual([])
  })

  test("an event created before a queued wait cannot cancel it", async () => {
    const gate = new GateManager(parseGateOptions({ providers: { nativ: 1 } }))
    await gate.acquire("nativ", "build")

    let acquired = false
    const second = gate.acquire("nativ", "commit").then(() => {
      acquired = true
    })
    await flush()
    expect(acquired).toBe(false)

    // Stale: created before the commit's acquire request. Must not cancel it.
    expect(gate.release("commit", Date.now() - 60_000)).toBe(false)
    expect(gate.state().waiting).toBe(1)

    gate.release("build")
    await second
    expect(acquired).toBe(true)
  })
})
