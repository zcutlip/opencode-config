import { describe, expect, test } from "bun:test"
import { isBusy, runningChildren, sameGate, type SessionLike } from "./children.ts"
import { parseGateOptions } from "./config.ts"

const options = parseGateOptions({ providers: { nativ: 1, "opencode-go": 1 } })

describe("isBusy", () => {
  test("busy after idle is running", () => {
    expect(isBusy({ id: "s", time: { busy: 20, idle: 10 } })).toBe(true)
  })

  test("idle after busy is not running", () => {
    expect(isBusy({ id: "s", time: { busy: 10, idle: 20 } })).toBe(false)
  })

  test("never run is not running", () => {
    expect(isBusy({ id: "s" })).toBe(false)
    expect(isBusy({ id: "s", time: {} })).toBe(false)
  })

  test("a first turn with no idle timestamp is running", () => {
    expect(isBusy({ id: "s", time: { busy: 10 } })).toBe(true)
  })
})

describe("sameGate", () => {
  test("same provider shares a gate", () => {
    expect(sameGate("nativ", "provider:nativ", options)).toBe(true)
  })

  test("a different gated provider does not", () => {
    expect(sameGate("opencode-go", "provider:nativ", options)).toBe(false)
  })

  test("an unlimited provider does not", () => {
    expect(sameGate("remote-only", "provider:nativ", options)).toBe(false)
  })
})

function child(overrides: Partial<SessionLike> = {}): SessionLike {
  return {
    id: "child",
    parentID: "parent",
    model: { providerID: "nativ" },
    time: { busy: 20, idle: 10 },
    ...overrides,
  }
}

describe("runningChildren", () => {
  test("keeps a running child on the same budget", () => {
    expect(runningChildren([child()], "parent", "provider:nativ", options).map((c) => c.id)).toEqual(["child"])
  })

  test("drops idle children", () => {
    const idle = child({ id: "idle", time: { busy: 10, idle: 20 } })
    expect(runningChildren([idle], "parent", "provider:nativ", options)).toEqual([])
  })

  test("drops children on another provider", () => {
    const remote = child({ id: "remote", model: { providerID: "remote-only" } })
    const other = child({ id: "other", model: { providerID: "opencode-go" } })
    expect(runningChildren([remote, other], "parent", "provider:nativ", options)).toEqual([])
  })

  test("drops grandchildren, which the parent did not spawn", () => {
    const grandchild = child({ id: "grandchild", parentID: "child" })
    expect(runningChildren([grandchild], "parent", "provider:nativ", options)).toEqual([])
  })

  test("children in the same group share the parent's budget", () => {
    const grouped = parseGateOptions({
      groups: [{ name: "gpu", providers: ["nativ", "other"], maxConcurrent: 1 }],
    })
    const sibling = child({ id: "sibling", model: { providerID: "other" } })
    expect(runningChildren([sibling], "parent", "group:gpu", grouped).map((c) => c.id)).toEqual(["sibling"])
  })
})
