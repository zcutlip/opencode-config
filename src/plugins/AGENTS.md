# src/plugins

- Only live, auto-discovered plugins live here — everything in this directory
  loads into every running TUI (`~/.config/opencode` is a symlink to the
  repo's `./src`, and edits here hot-reload; no restart needed).
- Each plugin is one package with parts resolved at its root (no
  `package.json` needed): `index.ts` is the server part, `tui.tsx` the TUI
  part, and `plugin.toml` + `init.js` the OpenCode Desktop GUI part
  (`contract = "1.22"`, CommonJS `init.js`; the app approves source +
  capabilities before first run and lists it under Settings › Extensions ›
  Plugins). The server exposes a local GUI part as `features.gui` through
  `GET /api/plugin/gui?id=<plugin id>`.
- `matrix-rain` used to live here; it is parked in
  `src/plugins-disabled/matrix-rain/` — see that directory's `AGENTS.md` for
  its architecture and dev harnesses.

## auto-approve/

Per-session runtime toggle for permission auto-accept — the built-in
"auto accept" is a cli.json `session.permissions` edit; this keeps the toggle
in memory so it dies with the TUI and the configured starting mode always
wins after restart.

- `<leader>tab` (palette: "Toggle auto-approve", group Permissions) flips the
  focused tab's root session between prompt and autoaccept; children follow
  their root, mirroring the built-in autoaccept's session + family walk
- In autoaccept the plugin answers `permission.asked` with
  `decision: "once"` — no "always" approval is ever saved, deny rules stay
  final, and nothing is written to cli.json or the db
- Footer badge via `prompt.footer.status` shows each tab's effective mode
- Reply surface (verified 2.3.0): `data.session.permission.reply` — the TUI
  data layer the built-in autoaccept itself calls; the generated
  `client.session.permission` namespace does not exist. tui.tsx probes that
  first with `client.permission` fallbacks and logs every outcome to
  `~/.local/share/opencode/auto-approve-debug.log` — read that before
  assuming the toggle logic broke after an upgrade
- Starting mode is read from cli.json on disk (no API serves CLI settings to
  plugins), refreshed on each toggle; `OPENCODE_CLI_CONFIG_CONTENT` wins over
  the file while set; unparseable input falls back to "prompt"
- Mode resolution lives in `mode.ts` (pure, no SDK imports);
  `bun test src/plugins/auto-approve` covers it (delegate to the test agent)
- Desktop GUI part (`plugin.toml` + `init.js`, capability `server-write`):
  palette command "Toggle auto-approve" (no default keybind — Desktop has no
  leader equivalent) and a host-owned composer pill in the composer pill lane
  (`ctx.AddComposerPill`, id `mode`, `AUTO` / `PROMPT`; hidden on drafts); its
  `run` toggles and calls `pill.Refresh()` + `changed.Fire()`. Starting mode
  is always `prompt` (no `cli.json` on Desktop);
  answers `permission.asked` on all connected servers via
  `POST /api/session/{id}/permission/{req}/reply` with `decision: "once"`
  (404 = another window already answered, ignored); overrides in
  `Store.Memory` shared across windows; failures go to `Console.Warn`

## cache-watch/

Prompt-cache visibility — nothing in OpenCode labels a cache miss, so the
plugin derives one from the provider's per-request token accounting.

- Footer badge via `prompt.footer.status`: `CACHE 96%` (green), low ratios in
  red, `CACHE MISS` when the latest request read nothing from cache
- Sidebar block via `sidebar.content`: latest ratio, a sparkline of the last
  24 steps (one eighth-block column per step, coloured by bucket), and a miss
  count; no width is passed to sidebar slots, so the column count is capped
- Clicking the sidebar header collapses/expands the sparkline (`▼`/`▶`), like
  matrix-rain's disclosure; the collapsed header keeps the ratio and misses.
  Disclosure state is global, not per session, and memory-only
- Hit ratio is `cache.read / (read + write + input)` from `TokenUsage.Info`
- Fed by `session.step.ended` (one model call's tokens), keyed per session in
  memory storage (dies with the TUI); sessions already running at load seed
  from the last assistant message's `tokens`
- `session.usage.updated` is ignored — probe-verified on 2.4.1 that it carries
  cumulative session totals, not the latest step's numbers
- `session.usage.recorded` (title, compaction, generate) is ignored on purpose:
  those requests use different prompts and are not the main loop's cache
- No per-message annotation exists — the plugin API has no message-attached
  slot, so the footer badge and sidebar sparkline are the surfaces
- Desktop GUI part (`plugin.toml` + `init.js`): `composer.toolbar` badge and a
  `sidebar.section` sparkline for the routed session (sidebar slots have no
  session ID, so `Sessions.RoutedChanged` tracks it); same ratio, buckets,
  collapse state and miss count, using semantic tokens
  (`status-success`/`status-warning`/`status-danger`); `Store.Memory` history
  fed by `session.step.ended` on all servers; sessions in progress seed from
  `Session.usage` (`cacheRead`/`cacheWrite`/`input`) instead of messages

## git-status/

Uncommitted working-copy changes in the sidebar, like `git status --short`.

- Sidebar block via `sidebar.content`: `GIT 3 +12 −4`, then one `A`/`M`/`D`
  line per file (12 shown, `+N more` beyond), and `GIT clean` when the copy
  matches HEAD; click the header to collapse (global, memory-only)
- Source is `client.vcs.status({ location })`, the same server endpoint the
  diff viewer uses — no `git` process, no porcelain parsing. Returns
  `{ file, additions, deletions, status }`; untracked files are `added`
- Refresh: `filesystem.changed` / `vcs.branch.updated` debounce to one call
  (300 ms); the active session's directory also polls every 10 s for commits,
  checkouts, and writes outside the watched tree
- An erroring directory (not a repository) renders no block; a successful
  empty answer renders `GIT clean`
- Cache is per directory in memory storage, so it survives plugin reloads and
  dies with the TUI
- Desktop GUI part (`plugin.toml` + `init.js`): same block in
  `sidebar.section` (fed `props.directory`), reading the same endpoint through
  the host's cached `Server.Resource` read with an epoch signal version bumped
  by debounced `filesystem.changed` / `vcs.branch.updated` events and a 10 s
  `task.wait` poll; semantic tokens replace theme feedback colors; collapse
  state in `Store.Memory`

## nono-sandbox.ts

- Untouched by this repo's change flow: installed and updated by the nono
  utility, and git-ignored (see repo root AGENTS.md). Do not edit it here.

## project-config/

Scaffolds a stub `.opencode/opencode.jsonc` in the session's project —
`/init-config` or the `project_config_init` tool.

- Create-only: skipped while the project has any of `opencode.json(c)` or
  `.opencode/opencode.json(c)`; the write itself uses `wx`, so a racer loses
  rather than being clobbered. Parent-directory configs are reported as
  `info:` lines, never treated as blockers
- The stub stays inert (only empty containers plus commented `model` /
  `default_agent` prompts) so creating it changes no behavior
- Target comes from `session.location.directory`, not the server cwd
- `/init-config` is registered in the plugin (`ctx.command.transform`), not as
  a command file — no template discovery, no stale-template reload issue. The
  command writes directly and reposts the result as a synthetic message, so it
  stays visible without costing a model turn; the `project_config_init` tool
  returns the same report inside a turn that is already running
- The toast is the only immediate confirmation: the command emits `configInit`
  over the plugin's RPC contract (`rpc.ts`, events only — `setup` registers it
  with an empty methods map) and `tui.tsx` shows it (success / info / error),
  filtered to the TUI window whose location matches the project that changed
- No permission assert by design: one fixed template at one fixed path, so
  the `edit` fence on `.opencode/opencode.jsonc` is not routed around it
- Decision logic in `init.ts` (injectable fs, no SDK imports);
  `bun test src/plugins/project-config` covers it (delegate to the test agent)
- Desktop GUI part (`plugin.toml` + `init.js`): listens for the RPC event on
  the server event stream (`Server.OnEvent("rpc.project-config.configInit")`)
  and shows the same created / skipped / failed toast via `Toast.Show`
  (`duration: 8`, variants `success` / `default` / `error`), filtered to the
  routed session or composer directory; the server part needs no change

## session-history/

Per-session up/down prompt recall — the built-in history is one global stack,
so an idle session used to walk prompts from every other session and project.

- Shadows `prompt.history.previous`/`next` with keymap priority 10 (the
  built-in layer is priority 1). Outside the composer it returns `false` so
  other panes keep their keys; while the composer is focused it owns ↑/↓ —
  a rejected key falls through to `session.parent` / `session.child.first`,
  which is how down used to open the subagent picker mid-recall
- ↓ is released again at the draft position (nothing recalled), so the
  subagent picker keeps working exactly as it does without the plugin. The
  same applies while the transcript is still empty or not yet loaded — the
  cold-start sync path must not swallow it, which is what made ↓ inert in a
  fresh session whose only prompt was a slash command. In that same cold
  state ↑ with a typed draft moves the caret rather than syncing
- History comes from `data.session.message.list(sessionID)` (user messages with
  `text`), so nothing is stored by the plugin and a new session starts empty
- Reaches the composer through `renderer.currentFocusedRenderable` and the
  `session-pane` ancestor id — host renderable access, **not** plugin API; the
  docs expose no composer access at all. If recall silently stops after an
  OpenCode upgrade, re-probe those two assumptions first
- Recall restores text only: `@file`/`@agent` mention extmarks cannot be
  re-created from a plugin, so a recalled prompt with mentions submits as plain
  text
- TUI-only: the Desktop composer's ↑/↓ history is the native suggestion
  machine, not an overridable keymap command, and the GUI API exposes no
  history control (only `Composer.Text`/`SetText` and `Submitted`), so there
  is no Desktop GUI part

## inference-gate/

Per-provider cap on concurrent primary model calls, so one local GPU is not
asked to decode several requests at once.

- Gated by the *resolved request provider* (`event.model.providerID`), not by
  agent or session. A remote commit agent never waits behind a local build
  agent; two local providers on one GPU share a configured `groups` budget
- Acquire in `ctx.session.hook("context")` (awaited before dispatch); release
  on `session.step.ended` with `step.failed`, `retry.scheduled`,
  `execution.succeeded`, `execution.failed`, `execution.interrupted`, and
  `idle` as safety nets. A slot is held only for the model call, not during
  tool execution — the subagent tool returns before the child runs, so the
  parent has already released
- Release events carry `created`; the gate ignores an event older than the
  acquire (or the queued request) it would free, so a step-end delayed past the
  next dispatch cannot free a newer hold and admit a second session
- `childFirst` (default on) makes a session wait for its children that are in a
  *model call* on the *same* budget before acquiring. Decoding state comes from
  `session.step.started`/`step.ended` (`steps.ts`), not the busy flag: a child
  running tools does not delay the parent. The wait is before the acquire, so
  the parent never holds a slot while waiting — no hold-and-wait, no cycle.
  Never move the acquire to turn start or gate compaction on the primary's
  budget; both reintroduce deadlock (see the README)
- Inert until configured. `config.json` sits next to `index.ts`
  (`config.example.json` is the template); `opencode.jsonc` plugin `options`
  wins over the file. No limits = no hook, no event subscription
- Defaults are safety valves, not policy: `leaseMs` 15 min (auto-release a
  stuck slot, logged with `state()`), `acquireTimeoutMs` 0 (wait for the lease
  rather than admitting a second request), `childWaitMs` 10 min
- Two plugin instances exist when two locations are loaded (e.g. this config
  and a project); hooks are location-scoped, so only the matching instance
  gates a session. Event subscriptions are per instance and `release` is
  idempotent, so the duplicate delivery is harmless
- Per location, and **one server per project**: a second server process for the
  same project (`opencode --standalone` while a TUI server is live) gets its own
  gate and the two decode concurrently despite the config. Separately loaded
  locations (no shared parent) also do not coordinate; use an inference server
  that queues requests for a global limit
- Does not gate title/compaction/generate requests (agent loop only). A retry
  that does not re-run `context` can run ungated; there is no second lock
- The native-HTTP boundary (`http.request` acquire, release on response close)
  is the better long-term design: no stale events, retries per attempt, `kind`
  makes auxiliary traffic explicit. Not verified on this version; the probe
  steps and design are in `inference-gate/PLAN-http-request.md`
- Options, deadlock and head-of-line blocking notes, and caveats:
  `inference-gate/README.md`
- Parsing, child selection, step tracking, and the limiter are pure (`config.ts`,
  `children.ts`, `steps.ts`, `limiter.ts`, injectable timers);
  `bun test src/plugins/inference-gate` covers provider isolation, groups, child
  ordering, step waits, stale releases, leases, and timeouts (delegate to the
  test agent)
