// Pure configuration parsing for the inference gate. No SDK imports, so
// bun:test can run it headless and no test needs a live server.
//
// The gate is keyed by the *resolved request provider*, not by agent or
// session. That is what keeps a local build agent and a remote commit agent
// from blocking each other: they land in different semaphores.

export type ResolvedLimit = { key: string; max: number }

export type GateGroup = {
  name: string
  providers: readonly string[]
  maxConcurrent: number
}

export type GateOptions = {
  /** providerID -> max in-flight primary model calls. */
  providers: Readonly<Record<string, number>>
  /** Max in-flight calls for providers not listed; undefined = unlimited. */
  defaultMax: number | undefined
  /** Several providers that share one physical budget (e.g. one GPU). */
  groups: readonly GateGroup[]
  /** Safety valve: auto-release a held slot after this many ms (0 = off). */
  leaseMs: number
  /** Max wait for a slot before proceeding ungated (0 = wait forever). */
  acquireTimeoutMs: number
  /** Yield to running children on the same budget before acquiring. */
  childFirst: boolean
  /** Max time to wait for a child's current model call (0 = wait forever). */
  childWaitMs: number
  /** Append acquisition/release diagnostics to this file (undefined = off). */
  debugLog: string | undefined
  /** Non-fatal problems found while parsing. */
  warnings: readonly string[]
  /** False when nothing is limited, so setup can skip the machinery. */
  active: boolean
}

export const GATE_DEFAULTS = {
  leaseMs: 15 * 60_000,
  // Waiters wait for the lease to break a stuck holder; a shorter acquire
  // timeout would admit a second request *before* the lease frees the first,
  // which is exactly the overlap the gate exists to prevent.
  acquireTimeoutMs: 0,
  childFirst: true,
  childWaitMs: 10 * 60_000,
} as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * A positive integer is a finite budget. 0, null, "unlimited" and absence all
 * mean "no gate". Anything else is reported and ignored.
 */
function parseLimit(value: unknown, where: string, warnings: string[]): number | undefined {
  if (value === undefined) return undefined
  if (value === null || value === "unlimited" || value === 0) return undefined
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return value
  warnings.push(`${where}: expected a positive integer, 0, null, or "unlimited"; ignoring`)
  return undefined
}

function parseNonNegative(value: unknown, where: string, warnings: string[], fallback: number): number {
  if (value === undefined) return fallback
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value
  warnings.push(`${where}: expected a non-negative number; using ${fallback}`)
  return fallback
}

function parseBoolean(value: unknown, where: string, warnings: string[], fallback: boolean): boolean {
  if (value === undefined) return fallback
  if (typeof value === "boolean") return value
  warnings.push(`${where}: expected a boolean; using ${fallback}`)
  return fallback
}

/** Normalize whatever `opencode.jsonc` (or a config file) supplied. */
export function parseGateOptions(raw: unknown): GateOptions {
  const warnings: string[] = []
  const providers: Record<string, number> = {}
  const groups: GateGroup[] = []

  if (raw !== undefined && raw !== null && !isRecord(raw)) {
    warnings.push("options must be an object; treating every provider as unlimited")
    return {
      providers,
      defaultMax: undefined,
      groups,
      leaseMs: GATE_DEFAULTS.leaseMs,
      acquireTimeoutMs: GATE_DEFAULTS.acquireTimeoutMs,
      childFirst: GATE_DEFAULTS.childFirst,
      childWaitMs: GATE_DEFAULTS.childWaitMs,
      debugLog: undefined,
      warnings,
      active: false,
    }
  }

  const input = isRecord(raw) ? raw : {}

  if (input.providers !== undefined) {
    if (!isRecord(input.providers)) {
      warnings.push("providers must be an object")
    } else {
      for (const [providerID, value] of Object.entries(input.providers)) {
        const limit = parseLimit(value, `providers.${providerID}`, warnings)
        if (limit !== undefined) providers[providerID] = limit
      }
    }
  }

  const defaultMax = parseLimit(input.default, "default", warnings)

  if (input.groups !== undefined) {
    if (!Array.isArray(input.groups)) {
      warnings.push("groups must be an array")
    } else {
      const usedNames = new Set<string>()
      const groupOfProvider = new Map<string, string>()
      input.groups.forEach((group, index) => {
        if (!isRecord(group)) {
          warnings.push(`groups[${index}] must be an object`)
          return
        }
        let name = typeof group.name === "string" && group.name.trim() ? group.name.trim() : `group-${index}`
        if (usedNames.has(name)) {
          const unique = `${name}-${index}`
          warnings.push(`groups[${index}]: duplicate name "${name}" renamed to "${unique}"`)
          name = unique
        }
        usedNames.add(name)
        const rawList = Array.isArray(group.providers)
          ? group.providers.filter((provider): provider is string => typeof provider === "string" && provider.length > 0)
          : []
        const list = rawList.filter((provider) => {
          const owner = groupOfProvider.get(provider)
          if (owner !== undefined) {
            warnings.push(`groups[${index}] (${name}): provider "${provider}" already in group "${owner}"; ignoring`)
            return false
          }
          return true
        })
        if (list.length === 0) {
          warnings.push(`groups[${index}] (${name}) has no providers; ignoring`)
          return
        }
        const maxConcurrent = parseLimit(group.maxConcurrent, `groups[${index}].maxConcurrent`, warnings)
        if (maxConcurrent === undefined) return
        for (const provider of list) groupOfProvider.set(provider, name)
        groups.push({ name, providers: list, maxConcurrent })
      })
    }
  }

  const leaseMs = parseNonNegative(input.leaseMs, "leaseMs", warnings, GATE_DEFAULTS.leaseMs)
  const acquireTimeoutMs = parseNonNegative(
    input.acquireTimeoutMs,
    "acquireTimeoutMs",
    warnings,
    GATE_DEFAULTS.acquireTimeoutMs,
  )
  const childFirst = parseBoolean(input.childFirst, "childFirst", warnings, GATE_DEFAULTS.childFirst)
  const childWaitMs = parseNonNegative(input.childWaitMs, "childWaitMs", warnings, GATE_DEFAULTS.childWaitMs)

  let debugLog: string | undefined
  if (input.debugLog !== undefined) {
    if (typeof input.debugLog === "string" && input.debugLog.trim().length > 0) debugLog = input.debugLog
    else warnings.push("debugLog: expected a non-empty path; ignoring")
  }

  const active = Object.keys(providers).length > 0 || defaultMax !== undefined || groups.length > 0

  return {
    providers,
    defaultMax,
    groups,
    leaseMs,
    acquireTimeoutMs,
    childFirst,
    childWaitMs,
    debugLog,
    warnings,
    active,
  }
}

/**
 * Which budget (if any) a request belongs to.
 *
 * Groups are checked first, so two local providers on one GPU can share a
 * single slot. Otherwise the provider's own entry wins, then the default.
 * An unlisted provider with no default is unlimited.
 */
export function resolveLimit(providerID: string | undefined, options: GateOptions): ResolvedLimit | null {
  if (!providerID) return null

  for (const group of options.groups) {
    if (group.providers.includes(providerID)) {
      return { key: `group:${group.name}`, max: group.maxConcurrent }
    }
  }

  const max = options.providers[providerID] ?? options.defaultMax
  if (max === undefined) return null
  return { key: `provider:${providerID}`, max }
}
