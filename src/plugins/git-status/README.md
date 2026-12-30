# git-status

Uncommitted working-copy changes in the sidebar, in `git status --short` shape
(mark + path) instead of the diff viewer's patches.

- Sidebar block (`sidebar.content`): `GIT 3 +12 −4` with one `A`/`M`/`D` line
  per file, up to 12 files plus `+N more`; `GIT clean` when the working copy
  matches HEAD; click the header to collapse or expand (state is global and
  memory-only)
- Source: `client.vcs.status({ location })` — the server endpoint the diff
  viewer already uses (`GET /api/vcs/status`, probe-verified on 2.4.2), so no
  `git` process is spawned and no porcelain is parsed in the TUI
- Returns `{ file, additions, deletions, status: "added" | "deleted" |
  "modified" }`; untracked files arrive as `added`
- Refresh: `filesystem.changed` and `vcs.branch.updated` events schedule a
  debounced (300 ms) refresh for the event's directory; the active session's
  directory is also polled every 10 s to catch commits, checkouts, and writes
  outside the watched tree
- A directory that errors (not a repository, location gone) renders no block;
  a successful empty answer renders `GIT clean`
- Answers are cached per directory in memory storage — survives plugin
  reloads, dies with the TUI, writes nothing to disk
- Paths longer than 34 columns: a long basename keeps both ends around an
  ellipsis (`Screenshot 2026-1…8.51.46 PM.png`); a long directory keeps its
  tail, the part nearest the file
- Colors use `text.feedback.<kind>.base` with fallbacks to muted/base

## Desktop

`plugin.toml` + `init.js` are the OpenCode Desktop GUI part (`contract =
"1.22"`), enabled after the app's plugin approval prompt.

- Slot: `sidebar.section`, fed `props.directory` (the sidebar slots carry no
  session ID) — the same `GIT N +A −D` header, file rows, `+N more`, and
  collapse state as `tui.tsx`
- Source: the same `GET /api/vcs/status?location[directory]=…` through the
  host's cached `Server.Resource` read, whose version is an epoch signal;
  `filesystem.changed` / `vcs.branch.updated` bump it after a 300 ms debounce
  and a 10 s `task.wait` loop bumps it for the active directory
- Errors render no block; an empty answer renders `GIT clean`
- Colors are Desktop semantic tokens (`status-warning`, `status-success`,
  `status-danger`, `text-weak`, `text-weaker`); collapse state is
  `Store.Memory` (`local.git-status.ui`), no disk write
