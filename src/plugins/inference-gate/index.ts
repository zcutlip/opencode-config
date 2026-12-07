import { appendFileSync, readFileSync } from "node:fs"
import { Plugin } from "@opencode/plugin"
import { childrenInStep, type SessionLike } from "./children.ts"
import { parseGateOptions, resolveLimit, type GateOptions } from "./config.ts"
import { GateManager } from "./limiter.ts"
import { StepTracker } from "./steps.ts"

// Serialize primary model calls per provider (or per configured group) so one
// local GPU is not asked to decode several requests at once.
//
// Acquire happens in the `context` hook, which runs immediately before a model
// request is dispatched; the callback is awaited, so a full semaphore holds the
// request. Release arrives when the matching model call ends, as a step event.
//
// Requests are grouped by their *resolved provider*, not by agent or session.
// A commit agent on a remote provider therefore never waits behind a local
// build agent, and vice versa.
//
// Child-first is an ordering rule, not a second lock: before acquiring, a
// session with children in a model call on the same budget waits for those
// calls to end. The wait happens *before* the acquire, so the parent never
// holds a slot while waiting. That is what keeps deadlock structurally
// impossible. Tool execution is not a model call, so it does not delay the
// parent.

type PluginContext = {
  options?: unknown
  location?: { directory?: string }
  session: {
    hook(name: string, callback: (event: any) => Promise<void> | void): Promise<unknown>
    list(input: { parentID?: string; directory?: string; limit?: number }): Promise<{ data?: SessionLike[] }>
  }
  event?: { subscribe(input: { types: string[]; signal?: AbortSignal }): AsyncIterable<any> }
}

/**
 * Options come from the `plugins` entry in `opencode.jsonc`:
 *
 *   { "package": "./plugins/inference-gate", "options": { ... } }
 *
 * A sibling `config.json` is the fallback, so the plugin can be configured
 * without editing the fenced global config. No options at all = inert.
 */
function readOptions(ctx: PluginContext): unknown {
  const direct = ctx.options
  if (direct && typeof direct === "object" && Object.keys(direct as object).length > 0) return direct

  try {
    return JSON.parse(readFileSync(new URL("./config.json", import.meta.url), "utf8"))
  } catch (error) {
    // A missing file is the normal inert case; a malformed one is not.
    if ((error as { code?: string }).code !== "ENOENT") {
      console.warn(`[inference-gate] could not read config.json: ${(error as Error).message}`)
    }
    return undefined
  }
}

function describe(options: GateOptions): string {
  const parts: string[] = []
  for (const [providerID, max] of Object.entries(options.providers)) parts.push(`${providerID}=${max}`)
  for (const group of options.groups) parts.push(`${group.name}{${group.providers.join(",")}}=${group.maxConcurrent}`)
  if (options.defaultMax !== undefined) parts.push(`default=${options.defaultMax}`)
  parts.push(`childFirst=${options.childFirst}`)
  parts.push(`lease=${Math.round(options.leaseMs / 1000)}s`)
  return parts.join(", ")
}

/** Resolve `promise`, or `undefined` once `ms` elapses (0 = unbounded). */
function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout: () => void): Promise<T | undefined> {
  if (ms <= 0) return promise
  return new Promise<T | undefined>((resolve, reject) => {
    const timer = setTimeout(() => {
      onTimeout()
      resolve(undefined)
    }, ms)
    ;(timer as { unref?: () => void }).unref?.()
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

/**
 * Yield to children that are inside a model call on the same budget. Called
 * before the parent acquires, so no slot is held while waiting. A child that
 * is only running tools is not decoding, so it does not block the parent.
 */
async function yieldToChildren(
  ctx: PluginContext,
  options: GateOptions,
  event: any,
  steps: StepTracker,
  warn: (message: string) => void,
  debug: (line: string) => void,
): Promise<void> {
  const parentID: string | undefined = event?.sessionID
  if (!parentID) return

  const parentLimit = resolveLimit(event?.model?.providerID, options)
  if (!parentLimit) return

  let children: SessionLike[] = []
  try {
    const page: any = await ctx.session.list({ parentID, limit: 100 })
    // The SDK returns { data, cursor }; tolerate a bare array too.
    children = Array.isArray(page) ? page : (page?.data ?? [])
  } catch (error) {
    // Ordering is an optimization; never fail the request over it.
    warn(`could not list children for ${parentID}: ${(error as Error).message}`)
    debug(`child-first parent=${parentID} key=${parentLimit.key} list-error=${(error as Error).message}`)
    return
  }

  const decoding = childrenInStep(children, parentID, parentLimit.key, options, (id) => steps.isInStep(id))
  debug(
    `child-first parent=${parentID} key=${parentLimit.key} listed=${children.length} decoding=[${decoding.map((c) => c.id).join(",")}]`,
  )
  if (decoding.length === 0) return

  await Promise.all(
    decoding.map(async (child) => {
      try {
        await withTimeout(steps.waitForStepEnd(child.id), options.childWaitMs, () => {
          warn(`child ${child.id} still in a model call after ${options.childWaitMs}ms; proceeding`)
          debug(`child-first-timeout parent=${parentID} child=${child.id} after=${options.childWaitMs}ms`)
        })
        debug(`child-first-wait-done parent=${parentID} child=${child.id}`)
      } catch (error) {
        warn(`wait on child ${child.id} failed: ${(error as Error).message}`)
        debug(`child-first-wait-error parent=${parentID} child=${child.id} ${(error as Error).message}`)
      }
    }),
  )
}

// A step starts when its model call begins and ends when that call is over.
// `step.ended` is one agent-loop model call; the rest are failure/idle safety
// nets. The event's `created` timestamp lets a delayed event for an old step
// be ignored instead of freeing a newer hold.
const GATE_EVENTS = [
  "session.step.started",
  "session.step.ended",
  "session.step.failed",
  "session.retry.scheduled",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.idle",
]

export default Plugin.define({
  id: "local.inference-gate",
  async setup(ctx: PluginContext) {
    const options = parseGateOptions(readOptions(ctx))
    for (const warning of options.warnings) console.warn(`[inference-gate] ${warning}`)

    if (!options.active) {
      console.info("[inference-gate] inactive: no limits configured")
      return
    }

    const warn = (message: string) => console.warn(`[inference-gate] ${message}`)
    const debug = options.debugLog
      ? (line: string) => {
          try {
            appendFileSync(options.debugLog!, `${Date.now()} ${line}\n`)
          } catch {
            // Diagnostics must never break the gate.
          }
        }
      : () => {}
    const gate = new GateManager(options, { onWarn: warn })
    const steps = new StepTracker()

    console.info(`[inference-gate] active: ${describe(options)}`)
    debug(`setup active location=${ctx.location?.directory} ${describe(options)}`)

    await ctx.session.hook("context", async (event: any) => {
      const sessionID: string | undefined = event?.sessionID
      const providerID: string | undefined = event?.model?.providerID
      debug(`context session=${sessionID} provider=${providerID}`)
      // A new dispatch means the previous step is over. Clear any hold left
      // behind by a missed step-end before waiting or acquiring, so a stale
      // slot can never pair with a child-first wait into a stall.
      if (typeof sessionID === "string") gate.release(sessionID)
      if (options.childFirst) await yieldToChildren(ctx, options, event, steps, warn, debug)
      const started = Date.now()
      await gate.acquire(providerID, sessionID)
      debug(
        `acquire session=${sessionID} provider=${providerID} waited=${Date.now() - started}ms ${gate.describe()}`,
      )
    })

    const controller = new AbortController()
    if (ctx.event) {
      void (async () => {
        try {
          for await (const event of ctx.event!.subscribe({ types: GATE_EVENTS, signal: controller.signal })) {
            const sessionID = event?.data?.sessionID
            if (typeof sessionID !== "string") continue
            if (event.type === "session.step.started") {
              steps.started(sessionID)
              debug(`step-started session=${sessionID}`)
              continue
            }
            steps.ended(sessionID)
            const created = typeof event.created === "number" ? event.created : undefined
            const freed = gate.release(sessionID, created)
            debug(
              `release-event type=${event.type} session=${sessionID} created=${created} freed=${freed}${freed ? "" : " (stale or no hold)"}`,
            )
          }
        } catch (error) {
          if (!controller.signal.aborted) console.warn("[inference-gate] event stream ended", error)
        }
      })()
    } else {
      console.warn("[inference-gate] no event stream; slots will only free on lease expiry")
    }

    return () => {
      controller.abort()
      steps.clear()
      gate.releaseAll()
    }
  },
})
