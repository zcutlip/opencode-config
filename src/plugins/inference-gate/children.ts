// Child-session selection for the child-first yield. Pure, so the ordering
// rules are testable without a server.
//
// "Child first" means: before a session acquires a slot, if it has running
// children that would compete for the *same* budget, it waits for them to go
// idle. Waiting happens before the acquire, so the parent never holds a slot
// while waiting — no hold-and-wait, no cycle.

import { resolveLimit, type GateOptions } from "./config.ts"

export type SessionLike = {
  id: string
  parentID?: string
  model?: { providerID?: string }
  time?: { busy?: number; idle?: number }
}

/**
 * `busy` and `idle` are timestamps of the last transition. A session is
 * running when it last went busy after it last went idle.
 */
export function isBusy(session: SessionLike): boolean {
  const busy = session.time?.busy ?? 0
  const idle = session.time?.idle ?? 0
  return busy > idle
}

/** Does this provider land in the same semaphore as the parent's request? */
export function sameGate(providerID: string | undefined, parentKey: string, options: GateOptions): boolean {
  return resolveLimit(providerID, options)?.key === parentKey
}

/**
 * Direct children that are still running and share the parent's budget.
 * Children on a different (or unlimited) provider are deliberately excluded:
 * a remote subagent must not make a local parent yield.
 */
export function runningChildren(
  children: readonly SessionLike[],
  parentID: string,
  parentKey: string,
  options: GateOptions,
): SessionLike[] {
  return children.filter(
    (child) =>
      child.id !== parentID &&
      child.parentID === parentID &&
      isBusy(child) &&
      sameGate(child.model?.providerID, parentKey, options),
  )
}
