# inference-gate

Serialize primary model calls **per provider** so one local GPU is not asked
to decode several requests at once. Requests are grouped by the *resolved
provider of the request*, not by agent or session, so a commit agent on a
remote provider never waits behind a local build agent (and vice versa).

This exists because background subagents let the primary keep generating while
a child runs. On a single local model that halves or worse the decode rate for
both; see the session analysis that motivated it: overlap windows decoded at
~5–11 tok/s versus ~32–47 tok/s solo.

## Activation

The plugin is inert until a limit is configured. Two ways:

1. **Sibling config (no fenced-config edit):**

   ```sh
   cp src/plugins/inference-gate/config.example.json src/plugins/inference-gate/config.json
   # edit config.json, then /reload
   ```

   Reload while sessions are idle: a location reload aborts in-flight
   interactions (including subagents).

2. **Plugin options** in `opencode.jsonc`:

   ```jsonc
   {
     "plugins": [
       {
         "package": "./plugins/inference-gate",
         "options": { "providers": { "nativ": 1 } }
       }
     ]
   }
   ```

   `options` wins over `config.json`.

## Options

```jsonc
{
  // providerID -> max in-flight primary model calls.
  // 0, null, "unlimited", or omission = no gate.
  "providers": {
    "nativ": 1,
    "opencode-go": 2
  },

  // Providers not listed above. Undefined = unlimited.
  "default": "unlimited",

  // Several providers that share one physical budget (e.g. one GPU).
  // A group wins over that provider's own entry.
  "groups": [
    { "name": "local-gpu", "providers": ["nativ", "other-mlx"], "maxConcurrent": 1 }
  ],

  // Safety valve: auto-release a held slot after this many ms (0 = off).
  "leaseMs": 900000,

  // Max wait for a slot before proceeding ungated (0 = wait forever).
  // Keep this at 0: a shorter value admits a second request *before* the
  // lease frees a stuck holder — the overlap the gate exists to prevent.
  "acquireTimeoutMs": 0,

  // Yield to running children on the same budget before acquiring.
  "childFirst": true,

  // Max time to wait for a child's current model call (0 = wait forever).
  "childWaitMs": 600000,

  // Diagnostics: append acquire/release lines to this file (omit = off).
  // "debugLog": "/Users/zach/.cache/opencode/tmp/opencode/inference-gate.jsonl"
}
```

Resolution order for a request: `groups` → `providers[providerID]` →
`default`. Unlisted providers with no default are unlimited and cost nothing.

## How it works

- **Acquire** in `ctx.session.hook("context", …)`, which runs immediately
  before a model request is dispatched. The callback is awaited, so a full
  semaphore holds the request.
- **Release** on `session.step.ended` (one agent-loop model call), with
  `session.step.failed`, `session.retry.scheduled`,
  `session.execution.succeeded`, `session.execution.failed`,
  `session.execution.interrupted`, and `session.idle` as safety nets.
- **Stale events are ignored.** Each release event carries a `created`
  timestamp. An event created before the slot was acquired (or before the
  queued acquire was requested) belongs to an earlier step, so it cannot free
  a newer hold or cancel a newer wait. Without this, a step-end delayed past
  the next dispatch would free the new request's slot and let a second session
  in — the overlap the gate exists to prevent.
- A slot is held only for the model call, not during tool execution. The
  subagent tool returns before the child runs, so the parent has already
  released its slot when the child acquires on its own provider.
- One slot per session; re-acquiring the same provider for the same session is
  idempotent, and switching providers between steps frees the old slot first.

### Child-first ordering

With a budget of one, the child and the parent's next step race for the slot.
Normally the child wins (it starts during the subagent tool call) and the
parent waits; sometimes the parent wins and the child waits for one parent
step.

`childFirst: true` removes that race: before acquiring, a session lists its
direct children and, if any are **decoding on the same budget**, waits for that
model call to end. Children on a different or unlimited provider are ignored,
so a remote subagent never makes a local parent yield.

Whether a child is decoding comes from `session.step.started` /
`session.step.ended`, not from the session's busy flag. A child that is only
running tools (a build, a test run) is not using the GPU, so it does not make
the parent wait. Sessions already mid-step when the plugin loads are not
tracked until their next step starts; the semaphore still serializes them.

The wait happens **before** the acquire. That ordering is load-bearing: the
parent never holds a slot while waiting, so there is no hold-and-wait and no
cycle. If `childWaitMs` expires, the parent proceeds to acquire, but the
semaphore still makes it wait for the child's current step — the timeout only
relaxes the hierarchy ordering, never the GPU serialization.

## Deadlock and head-of-line blocking

- **No cyclic deadlock** in this design. Each request acquires exactly one
  budget, and a slot is held only during a model call, when the session cannot
  wait on another session. Tools (and therefore child launches/waits) run after
  the slot is released.
- **Do not hold a slot across tools or a turn.** Moving acquire to turn start
  and release to turn end would let a parent hold the only slot while waiting
  for a synchronous child — the classic deadlock.
- **Do not gate compaction on the primary's budget.** Context-overflow
  recovery compacts in order to retry; if it must wait on the failed primary's
  slot, the session waits on itself. Auxiliary requests stay ungated.
- **Head-of-line blocking** — the colloquial "inversion" — is a child waiting
  behind a parent's step. It is possible only with `childFirst: false`, or as a
  race before the child is visible. It is a latency problem, not a deadlock;
  FIFO means the child gets the next slot.
- **Stuck slots:** `leaseMs` auto-releases a held slot and logs the full state.
  `acquireTimeoutMs` is an optional escape hatch, but keep it at 0 — a value
  shorter than `leaseMs` admits a second request *before* the lease frees the
  first. `state()` exposes `active`, `waiting`, and held sessions with ages.

## Scope and caveats

- **Per location, one server per project.** The plugin instance is per
  project/location. Child sessions inherit the parent's location, so build +
  its subagents are covered. But each OpenCode *server process* gets its own
  gate: a second server for the same project (for example `opencode
  --standalone` while a TUI server is live) has a separate semaphore, and the
  two will decode concurrently on one GPU despite the config. Run one server
  per project. Two TUI windows/projects on the same GPU likewise do not
  coordinate; use an inference server that queues requests for a global limit.
- **Agent loop only.** Title, compaction, and transient generate requests are
  not gated. With `compaction.auto: false` this is usually fine; see the
  deadlock note before adding them.
- **Retries.** The slot is released on a failed step and re-acquired when the
  retry dispatches (retries appear as a new assistant record). If a provider
  retries internally without re-running `context`, that attempt can run
  ungated; there is no second lock behind the hook.
- **Generations longer than `leaseMs`.** The lease is a safety valve, not a
  maximum request length. A legitimate request that outlives it can have its
  slot released and another request admitted. Raise `leaseMs` if your maximum
  generation can exceed the default 15 minutes.
- **Children page.** The child-first lookup reads one page of up to 100 direct
  children; a parent with more can miss a running one. The semaphore still
  serializes that child's step, it just may not get the hierarchy wait.
- **Reload during a held slot.** A plugin reload starts a fresh gate; an
  in-flight request from the old instance is not counted until it ends, so a
  new request can overlap briefly. Reload while idle.
- **Verify after upgrades.** Awaiting in `context` was verified on 2.4.5 with a
  two-session probe (each waited exactly the other's step). Re-probe after an
  OpenCode upgrade; if it stops holding, move the acquire to `http.request`
  (which definitely precedes the send) and release when the response body ends.
  The design, open questions, and probe steps for that migration are in
  `PLAN-http-request.md`.

## Tests

Pure logic (config parsing, child selection, step tracking, semaphores,
provider isolation, stale releases, leases):

```sh
bun test src/plugins/inference-gate
```
