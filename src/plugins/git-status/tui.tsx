import { Plugin } from "@opencode/plugin/tui"

// git-status — uncommitted working-copy changes in the sidebar, in
// `git status --short` shape (mark + path) instead of a diff.
//
// The server already tracks working-copy state for the diff viewer:
// GET /api/vcs/status returns the per-file view (added / modified / deleted
// plus line counts), so this reads that instead of spawning git or parsing
// porcelain in the TUI process.
//
// Refresh is event-first: `filesystem.changed` and `vcs.branch.updated` push
// a debounced refresh for the event's directory. A slow poll of the active
// session's directory covers changes the watcher cannot see (commit,
// checkout, writes made outside the watched tree). The block only appears
// after a directory has answered at least once, so a non-repository
// directory shows nothing rather than an error.

const POLL_MS = 10_000
const DEBOUNCE_MS = 300
const STALE_MS = 2_000
const FILE_LIMIT = 12
const PATH_LIMIT = 34

type Status = "added" | "deleted" | "modified"

type FileStatus = {
  file: string
  additions: number
  deletions: number
  status: Status
}

type Color = string | { readonly r: number; readonly g: number; readonly b: number; readonly a: number }

type Theme = {
  text?: {
    base?: Color
    muted?: Color
    feedback?: Record<string, Color | { base?: Color } | undefined>
  }
}

/** One feedback colour, matching cache-watch's theme probe. */
function tokenColor(theme: Theme | undefined, kind: string): Color | undefined {
  const entry = theme?.text?.feedback?.[kind]
  if (entry && typeof entry === "object" && "base" in entry) return entry.base
  if (entry) return entry as Color
  return theme?.text?.muted ?? theme?.text?.base
}

const MARKS: Record<Status, { mark: string; kind: string }> = {
  added: { mark: "A", kind: "success" },
  deleted: { mark: "D", kind: "error" },
  modified: { mark: "M", kind: "warning" },
}

/**
 * Sidebar-width shortening. A long basename keeps both of its ends around an
 * ellipsis (the filename start usually names the file; the end carries the
 * extension); a long directory keeps its tail, which is the part nearest the
 * file.
 */
function shorten(path: string): string {
  if (path.length <= PATH_LIMIT) return path
  const cut = path.lastIndexOf("/")
  const base = cut === -1 ? path : path.slice(cut + 1)
  if (base.length > PATH_LIMIT) {
    const head = Math.floor((PATH_LIMIT - 1) / 2)
    const tail = PATH_LIMIT - 1 - head
    return `${base.slice(0, head)}…${base.slice(base.length - tail)}`
  }
  return `…${path.slice(1 - PATH_LIMIT)}`
}

export default Plugin.define({
  id: "local.git-status",
  setup(context) {
    const [files, setFiles] = context.storage.memory("local.git-status.files", {
      initial: {} as Record<string, FileStatus[]>,
    })
    const [ui, setUi] = context.storage.memory("local.git-status.ui", {
      initial: { open: true },
    })

    const pending = new Map<string, ReturnType<typeof setTimeout>>()
    const inflight = new Set<string>()
    const fetched = new Map<string, number>()

    function refresh(directory: string): void {
      if (inflight.has(directory)) return
      inflight.add(directory)
      fetched.set(directory, Date.now())
      context.client.vcs
        .status({ location: { directory } })
        .then((result) => {
          const next = result?.data
          if (!Array.isArray(next)) return
          setFiles((draft) => {
            draft[directory] = next
          })
        })
        .catch(() => {
          // Not a repository, or the location is gone: show no block.
        })
        .finally(() => {
          inflight.delete(directory)
        })
    }

    /** Coalesce a burst of file events into one call. */
    function schedule(directory: string): void {
      if (pending.has(directory)) return
      pending.set(
        directory,
        setTimeout(() => {
          pending.delete(directory)
          refresh(directory)
        }, DEBOUNCE_MS),
      )
    }

    /** Fetch on first render and when the cached answer is getting old. */
    function ensure(directory: string): void {
      if (inflight.has(directory) || pending.has(directory)) return
      if (Date.now() - (fetched.get(directory) ?? 0) < STALE_MS) return
      schedule(directory)
    }

    const stopFiles = context.data.on("filesystem.changed", (event) => {
      const directory = event.location?.directory
      if (directory) schedule(directory)
    })
    const stopBranch = context.data.on("vcs.branch.updated", (event) => {
      const directory = event.location?.directory
      if (directory) schedule(directory)
    })

    // Safety net for state the watcher misses; one call per poll, for the
    // session in front of the user.
    const timer = setInterval(() => {
      const route = context.ui.router.current()
      if (route.type !== "session") return
      const directory = context.data.session.get(route.sessionID)?.location?.directory
      if (directory) refresh(directory)
    }, POLL_MS)

    context.ui.slot({
      append: "sidebar.content",
      render: (input: { sessionID: string }) => {
        const directory = context.data.session.get(input.sessionID)?.location?.directory
        if (!directory) return null
        ensure(directory)
        const list = files[directory]
        if (!list) return null

        const theme = context.theme as Theme | undefined
        const dirty = list.length > 0
        const additions = list.reduce((sum, entry) => sum + entry.additions, 0)
        const deletions = list.reduce((sum, entry) => sum + entry.deletions, 0)
        const shown = list.slice(0, FILE_LIMIT)

        return (
          <box flexDirection="column">
            <box
              flexDirection="row"
              onMouseDown={() =>
                setUi((draft) => {
                  draft.open = !draft.open
                })
              }
            >
              <text fg={tokenColor(theme, "muted")}>{ui.open ? "▼ " : "▶ "}</text>
              <text fg={dirty ? tokenColor(theme, "warning") : tokenColor(theme, "muted")}>
                {dirty ? `GIT ${list.length}` : "GIT clean"}
              </text>
              {dirty && (additions > 0 || deletions > 0) && (
                <text fg={tokenColor(theme, "muted")}>{`  +${additions} −${deletions}`}</text>
              )}
            </box>
            {ui.open &&
              shown.map((entry) => (
                <box flexDirection="row">
                  <text fg={tokenColor(theme, MARKS[entry.status]?.kind)}>
                    {`${MARKS[entry.status]?.mark ?? "?"} `}
                  </text>
                  <text fg={entry.status === "deleted" ? tokenColor(theme, "muted") : theme?.text?.base}>
                    {shorten(entry.file)}
                  </text>
                </box>
              ))}
            {ui.open && list.length > FILE_LIMIT && (
              <text fg={tokenColor(theme, "muted")}>{`+${list.length - FILE_LIMIT} more`}</text>
            )}
          </box>
        )
      },
    })

    return () => {
      clearInterval(timer)
      for (const timeout of pending.values()) clearTimeout(timeout)
      pending.clear()
      stopFiles()
      stopBranch()
    }
  },
})
