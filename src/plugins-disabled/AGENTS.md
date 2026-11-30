# src/plugins-disabled

Park here for plugins that are written and may return, but are not currently
loaded: nothing under this directory is discovered by OpenCode, so moving a
directory in or out of `src/plugins/` is the enable/disable switch.

## matrix-rain (`matrix-rain/`)

Disabled 2026-10-27, after completing v1 (strip, sidebar widget with
clickable disclosure, full-screen screensaver + auto-activate, session
telemetry: tool-name bursts and permission-glitch).

- `engine.ts` is pure (no JSX/renderer) — surface code lives in `tui.tsx`
- Trail arrays are pre-populated at spawn, never `unshift`ed per step
- One `Rain` engine + frame signal per `sessionID`, never shared across tabs
- Full-width glyphs (2 cells) everywhere except the sidebar block
  (`GLYPHS_HALF`)
- While disabled, edits do NOT hot-reload anywhere — re-enable first
- Re-enable: `mv src/plugins-disabled/matrix-rain src/plugins/`; then edits
  hot-reload in running TUI windows again
- `dev/` harnesses run against `engine.ts` even while the plugin is disabled;
  their no-ask allow rules in the repo-root `opencode.jsonc` were migrated
  along with the directory

## hashline-fence (`hashline-fence/`)

Parked 2026-11-29, same day it was written. It was meant to put the
`hashline_edit` tool (`@vasilvestre/opencode-hashline-edit`) under the config's
`edit` permission rules: that plugin's executor writes through `node:fs` and
never calls `ctx.permission.assert`, and a rule is only consulted when a tool
asks for it, so no rule reached it.

- Not reliable: with the fence loaded, the same call shape was denied on some
  requests and executed on others. The trace shows `execute.before` firing for
  two of six `hashline_edit` calls. The upstream package has since been removed
  from `opencode.jsonc`, so the tool no longer exists in the running config
- Seams, all probed — keep these before rebuilding this elsewhere:
  - `ctx.tool.transform` registered during setup replays against 28 core tools
    only; `hashline_edit` is absent (local plugins are set up before configured
    ones, so the upstream registration lands after it) — the update no-ops
  - the same transform registered later, from a context hook, sees 107 tools
    including `hashline_edit`, and the update applies — but Code Mode keeps
    running the original executor, so the replacement never executes
  - the context hook's request tool list has no `hashline_edit` entry at all:
    the tool is Code Mode-only, so only `execute` appears
  - `execute.before` is the only seam that reaches the call, and it is the one
    that misses requests
- Two details worth keeping if it is revived: internal targets must be reported
  location-relative (`resourcePath`), because absolute paths match none of the
  rules; and `delete` needs no special case while `rename` mutates a second path
- Re-enable: re-add `@vasilvestre/opencode-hashline-edit@latest` to `plugins` in
  `src/opencode.jsonc`, then `mv src/plugins-disabled/hashline-fence
  src/plugins/` (nothing under this directory is discovered or hot-reloaded)
- Path arithmetic in `fence.ts` (pure, no SDK imports);
  `bun test src/plugins-disabled/hashline-fence` covers it (delegate to the test
  agent)

## Commands

| Task | Command |
|------|---------|
| Engine stress + invariants | `./src/plugins-disabled/matrix-rain/dev/rain-check.ts` |
| Density/speed tuning | `./src/plugins-disabled/matrix-rain/dev/rain-tune.ts` |
| Text frame dump | `./src/plugins-disabled/matrix-rain/dev/rain-view.ts` |
| Translate-vs-hold check | `./src/plugins-disabled/matrix-rain/dev/motion-classify.ts` |

- No test framework — run `rain-check.ts` after engine changes
