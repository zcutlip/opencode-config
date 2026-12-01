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
