import { describe, expect, test } from "bun:test"
import { parseGateOptions, resolveLimit } from "./config.ts"

describe("parseGateOptions", () => {
  test("is inert with no options but keeps safe defaults", () => {
    const options = parseGateOptions(undefined)
    expect(options.active).toBe(false)
    expect(options.providers).toEqual({})
    expect(options.defaultMax).toBeUndefined()
    expect(options.leaseMs).toBe(15 * 60_000)
    expect(options.acquireTimeoutMs).toBe(0)
    expect(options.childFirst).toBe(true)
    expect(options.childWaitMs).toBe(10 * 60_000)
    expect(resolveLimit("nativ", options)).toBeNull()
  })

  test("treats a non-object as inert with a warning", () => {
    const options = parseGateOptions("nativ=1")
    expect(options.active).toBe(false)
    expect(options.warnings.length).toBe(1)
  })

  test("reads finite provider limits", () => {
    const options = parseGateOptions({ providers: { nativ: 1, "opencode-go": 2 } })
    expect(options.active).toBe(true)
    expect(options.providers).toEqual({ nativ: 1, "opencode-go": 2 })
    expect(resolveLimit("nativ", options)).toEqual({ key: "provider:nativ", max: 1 })
    expect(resolveLimit("opencode-go", options)).toEqual({ key: "provider:opencode-go", max: 2 })
    expect(resolveLimit("unlisted", options)).toBeNull()
  })

  test("reads 0, null and unlimited as no limit", () => {
    const options = parseGateOptions({
      providers: { a: 0, b: null, c: "unlimited" },
      default: 0,
    })
    expect(options.active).toBe(false)
    expect(options.providers).toEqual({})
    expect(options.defaultMax).toBeUndefined()
  })

  test("warns and ignores invalid values", () => {
    const options = parseGateOptions({ providers: { nativ: -1, other: 1.5, third: "two" } })
    expect(options.providers).toEqual({})
    expect(options.warnings.length).toBe(3)
  })

  test("default applies per unlisted provider", () => {
    const options = parseGateOptions({ providers: { nativ: 1 }, default: 2 })
    expect(resolveLimit("nativ", options)).toEqual({ key: "provider:nativ", max: 1 })
    expect(resolveLimit("opencode-go", options)).toEqual({ key: "provider:opencode-go", max: 2 })
    expect(resolveLimit("anthropic", options)).toEqual({ key: "provider:anthropic", max: 2 })
  })

  test("groups win over provider entries and share one key", () => {
    const options = parseGateOptions({
      providers: { nativ: 3, other: 3 },
      groups: [{ name: "local-gpu", providers: ["nativ", "other"], maxConcurrent: 1 }],
    })
    expect(resolveLimit("nativ", options)).toEqual({ key: "group:local-gpu", max: 1 })
    expect(resolveLimit("other", options)).toEqual({ key: "group:local-gpu", max: 1 })
  })

  test("ignores a group without providers", () => {
    const options = parseGateOptions({ groups: [{ name: "empty", providers: [], maxConcurrent: 1 }] })
    expect(options.groups).toEqual([])
    expect(options.active).toBe(false)
    expect(options.warnings.length).toBe(1)
  })

  test("reads timing and ordering options, falling back on invalid ones", () => {
    const options = parseGateOptions({
      providers: { nativ: 1 },
      leaseMs: 5000,
      acquireTimeoutMs: -1,
      childFirst: false,
      childWaitMs: 1234,
    })
    expect(options.leaseMs).toBe(5000)
    expect(options.acquireTimeoutMs).toBe(0)
    expect(options.childFirst).toBe(false)
    expect(options.childWaitMs).toBe(1234)
    expect(options.warnings.length).toBe(1)
  })

  test("rejects non-boolean childFirst and negative childWaitMs", () => {
    const options = parseGateOptions({ providers: { nativ: 1 }, childFirst: "no", childWaitMs: -5 })
    expect(options.childFirst).toBe(true)
    expect(options.childWaitMs).toBe(10 * 60_000)
    expect(options.warnings.length).toBe(2)
  })

  test("renames duplicate group names so budgets cannot collide", () => {
    const options = parseGateOptions({
      groups: [
        { name: "gpu", providers: ["a"], maxConcurrent: 1 },
        { name: "gpu", providers: ["b"], maxConcurrent: 2 },
      ],
    })
    expect(options.groups.map((group) => group.name)).toEqual(["gpu", "gpu-1"])
    expect(resolveLimit("a", options)).toEqual({ key: "group:gpu", max: 1 })
    expect(resolveLimit("b", options)).toEqual({ key: "group:gpu-1", max: 2 })
    expect(options.warnings.length).toBe(1)
  })

  test("drops a provider listed in two groups", () => {
    const options = parseGateOptions({
      groups: [
        { name: "one", providers: ["a", "shared"], maxConcurrent: 1 },
        { name: "two", providers: ["shared", "b"], maxConcurrent: 2 },
      ],
    })
    expect(options.groups[1].providers).toEqual(["b"])
    expect(resolveLimit("shared", options)).toEqual({ key: "group:one", max: 1 })
    expect(options.warnings.some((warning) => warning.includes("already in group"))).toBe(true)
  })

  test("reads debugLog and rejects an empty one", () => {
    expect(parseGateOptions({ providers: { nativ: 1 }, debugLog: "/tmp/gate.log" }).debugLog).toBe("/tmp/gate.log")
    const bad = parseGateOptions({ providers: { nativ: 1 }, debugLog: "  " })
    expect(bad.debugLog).toBeUndefined()
    expect(bad.warnings.length).toBe(1)
  })
})
