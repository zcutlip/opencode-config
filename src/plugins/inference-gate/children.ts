// Child-session selection for the child-first yield. Pure, so the ordering
// rules are testable without a server.
//
// "Child first" means: before a session acquires a slot, if it has children
// that are inside a model call and would compete for the *same* budget, it
// waits for those calls to end. Waiting happens before the acquire, so the
// parent never holds a slot while waiting — no hold-and-wait, no cycle.
//
// Whether a child is decoding comes from the step tracker (step.started /
// step.ended), not the session's busy flag: busy stays set while tools run,
// and tool execution does not use the GPU.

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
 * Direct children currently inside a model call that share the parent's
 * budget. Children on a different (or unlimited) provider are deliberately
 * excluded: a remote subagent must not make a local parent yield.
 */
export function childrenInStep(
  children: readonly SessionLike[],
  parentID: string,
  parentKey: string,
  options: GateOptions,
  inStep: (sessionID: string) => boolean,
): SessionLike[] {
  return children.filter(
    (child) =>
      child.id !== parentID &&
      child.parentID === parentID &&
      inStep(child.id) &&
      sameGate(child.model?.providerID, parentKey, options),
  )
}
