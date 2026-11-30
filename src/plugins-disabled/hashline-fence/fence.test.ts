import { describe, expect, test } from "bun:test"
import { externalDirectory, mutationPaths, resourcePath } from "./fence.ts"

const repo = "/Users/me/project"

describe("mutationPaths", () => {
  test("an edit mutates its target", () => {
    expect(mutationPaths({ filePath: `${repo}/a.ts`, edits: [] })).toEqual([`${repo}/a.ts`])
  })

  test("a rename mutates source and destination", () => {
    expect(mutationPaths({ filePath: `${repo}/a.ts`, rename: `${repo}/b.ts` })).toEqual([`${repo}/a.ts`, `${repo}/b.ts`])
  })

  test("a rename to the same path is one target", () => {
    expect(mutationPaths({ filePath: `${repo}/a.ts`, rename: `${repo}/a.ts` })).toEqual([`${repo}/a.ts`])
  })

  test("a delete is checked like an edit", () => {
    expect(mutationPaths({ filePath: `${repo}/a.ts`, delete: true, edits: [] })).toEqual([`${repo}/a.ts`])
  })

  test("malformed input mutates nothing", () => {
    expect(mutationPaths(undefined)).toEqual([])
    expect(mutationPaths({ filePath: 42 })).toEqual([])
  })
})

describe("resourcePath", () => {
  test("an internal path is reported relative, the form rules are written in", () => {
    expect(resourcePath(`${repo}/.opencode/workflow-state/x.json`, repo)).toBe(".opencode/workflow-state/x.json")
    expect(resourcePath(`${repo}/src/agents/build.md`, repo)).toBe("src/agents/build.md")
  })

  test("a path outside the location stays absolute", () => {
    expect(resourcePath("/Users/me/elsewhere/a.ts", repo)).toBe("/Users/me/elsewhere/a.ts")
  })

  test("a sibling sharing the name prefix is outside", () => {
    expect(resourcePath(`${repo}-other/a.ts`, repo)).toBe(`${repo}-other/a.ts`)
  })

  test("no location leaves the path untouched", () => {
    expect(resourcePath("/abs/a.ts", undefined)).toBe("/abs/a.ts")
  })
})

describe("externalDirectory", () => {
  test("inside the location there is no boundary", () => {
    expect(externalDirectory(`${repo}/src/a.ts`, repo)).toBeUndefined()
  })

  test("outside the location the boundary is the parent directory", () => {
    expect(externalDirectory("/Users/me/elsewhere/a.ts", repo)).toBe("/Users/me/elsewhere/*")
  })

  test("a sibling that shares the prefix is still external", () => {
    expect(externalDirectory(`${repo}-other/a.ts`, repo)).toBe(`${repo}-other/*`)
  })

  test("no location leaves the boundary to the host", () => {
    expect(externalDirectory("/abs/a.ts", undefined)).toBeUndefined()
  })
})
