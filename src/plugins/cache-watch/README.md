# cache-watch

Prompt-cache visibility for the current session.

- Footer badge (`prompt.footer.status`): the latest step's cache hit ratio —
  `CACHE 96%` (green), low ratios in red, `CACHE MISS` when the request read
  nothing from cache
- Sidebar block (`sidebar.content`): the same ratio plus a sparkline of the
  last 24 steps, one eighth-block column per step, coloured by bucket, and a
  miss count when any step read nothing; click the header to collapse or
  expand (state is global and memory-only)
- Ratio is `read / (read + write + input)` from `TokenUsage.Info`; OpenCode
  does not label misses itself, so this is the plugin's own definition
- Source: `session.step.ended`, one model call's `tokens`, kept per session in
  memory storage — survives plugin reloads, dies with the TUI, writes nothing
  to disk
- `session.usage.updated` is deliberately not consumed: probe-verified (2.4.1)
  it carries cumulative session totals, so recording it would replace the
  latest step's ratio with a lifetime one
- Sessions already in progress when the plugin loads seed the badge from the
  last assistant message's `tokens`; the first finished step replaces that
- Auxiliary requests (`session.usage.recorded`: title, compaction, generate)
  are ignored — their prompts differ and would drown the main-loop signal
- No per-message annotation: the plugin API exposes no message-attached slot,
  so the footer badge and sidebar sparkline are the surfaces
- Colors use `text.feedback.<kind>.base` with fallbacks to muted/base; a host
  that resolves no theme renders the badge in the default color

## Desktop

`plugin.toml` + `init.js` are the OpenCode Desktop GUI part (`contract =
"1.22"`), enabled after the app's plugin approval prompt.

- Surfaces: composer toolbar badge (`composer.toolbar`, `props.sessionId`) and
  a sidebar sparkline (`sidebar.section`, rendered for the routed session —
  sidebar slots carry no session ID, so the routed session is tracked via
  `Sessions.RoutedChanged`)
- Same ratio, buckets, eighth-block sparkline, collapse toggle, and miss count
  as `tui.tsx`; colors are Desktop semantic tokens (`status-success`,
  `status-warning`, `status-danger`)
- Source: `session.step.ended` on all connected servers, kept per session in
  `Store.Memory` (`local.cache-watch.history`); sessions in progress seed from
  `Session.usage` (flat `cacheRead` / `cacheWrite` / `input`) instead of
  scanning messages, and the first finished step replaces the seed
- `session.usage.updated` and `session.usage.recorded` remain ignored
