# Plan: gate at the native HTTP boundary

**Status:** not implemented. This is a design note, kept so the idea does not
have to be re-derived. The plugin currently gates in `ctx.session.hook("context")`
and releases on `session.step.*` events.

## Why this would be better

The unit being limited is one inference attempt. `http.request` is exactly that
unit, so binding the slot to it removes a class of problems the step-event path
has to work around:

- **No late-release race.** The hold is keyed to the attempt, not the session,
  so there is nothing to arrive late and free the wrong slot. The whole
  `created`-timestamp filter in `GateManager.release` becomes unnecessary.
- **Retries per attempt.** A retry is a new HTTP request. If the hooks fire per
  attempt (see the probe below), each attempt acquires and releases on its own,
  instead of relying on `context` re-running after a failure.
- **Release matches reality.** The slot frees when the response body ends
  (success, error, abort, or client disconnect), not when a step event is
  emitted or lost.
- **Auxiliary traffic is visible by construction.** `event.kind` is `primary`,
  `compaction`, `title`, or `generate`, so gating `primary` while leaving the
  others alone is a one-line predicate instead of "the context hook only fires
  for the agent loop".

## What is unverified

1. **Does awaiting inside `http.request` delay the send?** The `context` hook is
   documented and was probed on OpenCode 2.4.5: awaiting there holds dispatch.
   The native HTTP hooks are described as able to modify requests and responses,
   but the docs do not say the request hook is awaited before the send. If it is
   fire-and-forget, the slot is acquired after the bytes are already on the
   wire and the gate does nothing.
2. **Can the response body be wrapped without disturbing the stream?** Bodies
   are one-shot streams (SSE for local models). Releasing on close means
   wrapping the stream; a mistake buffers tokens or drops the connection.
3. **Does "error before response" run a hook?** The step path gets this free
   from `step.failed`. On the HTTP path the slot must be released on connect
   failure, DNS failure, and provider errors, none of which produce a body.

## Probe before committing to the design

Do this in a throwaway plugin, not in `inference-gate`.

1. **Await holds the send.** Register `http.request` scoped to `nativ`,
   `kind === "primary"`, and await a promise the plugin resolves after N
   seconds. Timestamp: hook entry, promise resolution, and the model response's
   first token. Watch `http://127.0.0.1:8080/metrics` `in_flight` during the
   wait. Held send: `in_flight` is 0 until the promise resolves and TTFT rises
   by N. Not held: `in_flight` is 1 while the hook is still waiting.
2. **Body wrapping is transparent.** Wrap the response body in a pass-through
   that releases on `flush`/`close`, run a long streaming generation, and
   confirm tokens still arrive incrementally (compare TTFT and inter-token
   timing against an unwrapped run) and that the slot frees at the end.
3. **Error paths release.** Point a request at a closed port, and separately
   abort a generation mid-stream. Confirm the slot frees in both cases without
   waiting for the lease.

If (1) fails, do not migrate: the `context` hook is the only verified
"before the send" point. If (1) holds but (2) or (3) is unreliable, consider
acquiring at `http.request` and releasing on `http.response` headers instead of
body close, accepting that the slot is held for the visible part of the stream
only.

## Design sketch

- **Acquire** in `http.request` when `event.kind === "primary"` and the
  resolved provider has a budget. Key the hold on a per-attempt ID (the event
  has request/attempt identity) rather than `sessionID`.
- **Release** when the response body ends, and on the error/abort path. Keep the
  lease as the last-resort valve.
- **Provider scoping:** register the hook with `{ providerID }` where the
  config covers one provider; otherwise resolve from the request. The gate is
  still keyed on the resolved provider, not the agent or session.
- **Child-first ordering** stays on step events: ordering is about who goes
  next, not about holding the slot, so it still waits before the acquire. It
  keeps `StepTracker` and `childrenInStep`; only the release plumbing moves.
- **Compaction** stays ungated by default. Gating it on the primary budget is
  still a self-deadlock when compaction exists to retry a failed primary call.
  If it is ever gated, give it its own budget.

## What gets deleted

- `GATE_EVENTS` minus `step.started` / `step.ended` (the latter two remain only
  for child-first ordering).
- The `created`-timestamp stale filter in `GateManager.release` and its tests.
- The "Retries that do not re-run `context`" caveat, once retries are verified
  to fire the hook per attempt.

## What stays

- `Semaphore` and `GateManager` (config, groups, FIFO, lease, `state()`).
- `config.ts` unchanged.
- `children.ts` / `steps.ts` for ordering.
- One server per project: still true and still the only fix for two processes.

## Acceptance criteria

- Two same-provider sessions never overlap: the second request's first token
  arrives after the first request's body ends.
- A remote-provider session is never delayed by a local one.
- Aborting a generation frees the slot immediately; no lease wait.
- A retry after a failure acquires on the retry, and the backoff window is not
  held.
- Streaming is byte-for-byte incremental (TTFT and inter-token timing within
  noise of the current gate).
- The lease still recovers a slot if the process tears down a stream without an
  end event.

## Non-goals

- A queueing proxy in front of the inference server.
- A cross-process lock (shared SQLite row or lease file). If coordination
  across independent servers is ever needed, use an inference server that
  queues requests; it is the only reliable answer at that layer.
