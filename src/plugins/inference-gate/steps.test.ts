import { describe, expect, test } from "bun:test"
import { StepTracker } from "./steps.ts"

const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

describe("StepTracker", () => {
  test("a session is not in a step before it starts", async () => {
    const steps = new StepTracker()
    expect(steps.isInStep("s")).toBe(false)
    // Waiting on an idle session resolves immediately.
    await steps.waitForStepEnd("s")
  })

  test("started marks the session and ended clears it", () => {
    const steps = new StepTracker()
    steps.started("s")
    expect(steps.isInStep("s")).toBe(true)
    steps.ended("s")
    expect(steps.isInStep("s")).toBe(false)
  })

  test("a waiter resolves when the step ends", async () => {
    const steps = new StepTracker()
    steps.started("s")
    let done = false
    const waiting = steps.waitForStepEnd("s").then(() => {
      done = true
    })
    await flush()
    expect(done).toBe(false)

    steps.ended("s")
    await waiting
    expect(done).toBe(true)
  })

  test("several waiters on one session all resolve", async () => {
    const steps = new StepTracker()
    steps.started("s")
    let done = 0
    const a = steps.waitForStepEnd("s").then(() => {
      done += 1
    })
    const b = steps.waitForStepEnd("s").then(() => {
      done += 1
    })
    await flush()
    expect(done).toBe(0)

    steps.ended("s")
    await Promise.all([a, b])
    expect(done).toBe(2)
  })

  test("a waiter added after the step ended resolves immediately", async () => {
    const steps = new StepTracker()
    steps.started("s")
    steps.ended("s")
    await steps.waitForStepEnd("s")
  })

  test("clear releases every waiter", async () => {
    const steps = new StepTracker()
    steps.started("a")
    steps.started("b")
    let done = 0
    const waiting = Promise.all([
      steps.waitForStepEnd("a").then(() => {
        done += 1
      }),
      steps.waitForStepEnd("b").then(() => {
        done += 1
      }),
    ])
    await flush()
    expect(done).toBe(0)

    steps.clear()
    await waiting
    expect(done).toBe(2)
    expect(steps.isInStep("a")).toBe(false)
    expect(steps.isInStep("b")).toBe(false)
  })

  test("a new step after a wait is tracked independently", async () => {
    const steps = new StepTracker()
    steps.started("s")
    const first = steps.waitForStepEnd("s")
    steps.ended("s")
    await first

    steps.started("s")
    let done = false
    const second = steps.waitForStepEnd("s").then(() => {
      done = true
    })
    await flush()
    expect(done).toBe(false)
    steps.ended("s")
    await second
    expect(done).toBe(true)
  })
})
