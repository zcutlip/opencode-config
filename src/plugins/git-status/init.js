const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

// git-status — uncommitted working-copy changes in the OpenCode Desktop
// sidebar (the GUI counterpart of tui.tsx).
//
// Reads the server endpoint the diff viewer already uses:
//   GET /api/vcs/status?location[directory]=...
// through the host's cached Resource read: the render passes an epoch as the
// version, and the host fetches again when it changes. `filesystem.changed`
// and `vcs.branch.updated` bump a debounced epoch; a slow poll of the active
// session's directory covers commits, checkouts, and writes outside the
// watched tree. A directory that errors (not a repository) renders no block;
// a successful empty answer renders "GIT clean".

const POLL_S = 10;
const DEBOUNCE_S = 0.3;
const FILE_LIMIT = 12;
const PATH_LIMIT = 34;

const MARKS = Object.freeze({
    added: { mark: "A", color: "status-success" },
    deleted: { mark: "D", color: "status-danger" },
    modified: { mark: "M", color: "status-warning" },
});

/**
 * Sidebar-width shortening. A long basename keeps both of its ends around an
 * ellipsis (the filename start usually names the file; the end carries the
 * extension); a long directory keeps its tail, the part nearest the file.
 */
function shorten(path) {
    if (path.length <= PATH_LIMIT) return path;
    const cut = path.lastIndexOf("/");
    const base = cut === -1 ? path : path.slice(cut + 1);
    if (base.length > PATH_LIMIT) {
        const head = Math.floor((PATH_LIMIT - 1) / 2);
        const tail = PATH_LIMIT - 1 - head;
        return `${base.slice(0, head)}…${base.slice(base.length - tail)}`;
    }
    return `…${path.slice(1 - PATH_LIMIT)}`;
}

module.exports = plugin.defineWindow((ctx) => {
    const Server = ctx.GetService("Server");
    const Store = ctx.GetService("Store");
    const Sessions = ctx.GetService("Sessions");
    const Composer = ctx.GetService("Composer");

    const uiStore = Store.Memory("local.git-status.ui", { open: true });
    const changed = ctx.CreateSignal();
    const epoch = ctx.CreateSignal();

    let disposed = false;
    let pending = null;

    function activeDirectory() {
        const session = Sessions.Routed();
        if (session && typeof session.directory === "string" && session.directory !== "") {
            return session.directory;
        }
        if (Composer.Active()) {
            const directory = Composer.Directory();
            if (typeof directory === "string" && directory !== "") return directory;
        }
        return undefined;
    }

    function bump() {
        if (!disposed) epoch.Fire();
    }

    /** Coalesce a burst of file events into one refetch. */
    function schedule() {
        if (pending !== null || disposed) return;
        pending = task.delay(DEBOUNCE_S, () => {
            pending = null;
            bump();
        });
    }

    function onEvent(event) {
        const directory = activeDirectory();
        const eventDirectory =
            event && typeof event.directory === "string" && event.directory !== "" ? event.directory : undefined;
        if (directory !== undefined && eventDirectory !== undefined && directory !== eventDirectory) return;
        schedule();
    }

    Server.OnEvent("filesystem.changed").Connect(onEvent);
    Server.OnEvent("vcs.branch.updated").Connect(onEvent);

    // Safety net for state the watcher misses; one refetch per poll, for the
    // session in front of the user.
    task.spawn(async () => {
        while (!disposed) {
            await task.wait(POLL_S);
            if (disposed) return;
            if (activeDirectory() !== undefined) bump();
        }
    });

    ctx.Disposing.Connect(() => {
        disposed = true;
        if (pending !== null) {
            task.cancel(pending);
            pending = null;
        }
    });

    function statusOf(response) {
        if (!response || response.status !== "ready") return undefined;
        const body = response.json;
        if (Array.isArray(body)) return body;
        if (body && Array.isArray(body.data)) return body.data;
        return undefined;
    }

    function toggleOpen() {
        const current = uiStore.Get();
        uiStore.Set({ ...current, open: current.open === false });
        changed.Fire();
    }

    ctx.AddSlot({
        id: "status",
        at: "sidebar.section",
        render(view, props) {
            const directory = props.directory;
            if (typeof directory !== "string" || directory === "") return null;
            const version = epoch.Version();
            const path = `/api/vcs/status?location%5Bdirectory%5D=${Server.EncodeUri(directory)}`;
            const response = Server.Resource(path, version, props.server ? { server: props.server } : undefined);
            const list = statusOf(response);
            const generation = response.generation;
            const openVersion = uiStore.Version();
            return view.Memo(
                "git-status",
                `${directory}:${version}:${generation}:${openVersion}:${changed.Version()}`,
                () => {
                    if (!list) return null;
                    const open = uiStore.Get().open !== false;
                    const dirty = list.length > 0;
                    const additions = list.reduce((sum, entry) => sum + entry.additions, 0);
                    const deletions = list.reduce((sum, entry) => sum + entry.deletions, 0);
                    const shown = list.slice(0, FILE_LIMIT);
                    const rows = [
                        ui.row(
                            {
                                key: "header",
                                w: "full",
                                h: 24,
                                gap: 6,
                                align: "center",
                                role: "button",
                                hover: "surface-hover",
                                hoverTransition: "instant",
                                radius: 4,
                                onPress: view.Handler(toggleOpen),
                            },
                            [
                                ui.text(open ? "▼" : "▶", { size: 9, color: "text-weaker", noWrap: true }),
                                ui.text(dirty ? `GIT ${list.length}` : "GIT clean", {
                                    size: 12,
                                    weight: "medium",
                                    color: dirty ? "status-warning" : "text-weak",
                                    noWrap: true,
                                }),
                                dirty && (additions > 0 || deletions > 0)
                                    ? ui.text(`+${additions} −${deletions}`, {
                                          size: 12,
                                          color: "text-weak",
                                          mono: true,
                                          tabular: true,
                                          noWrap: true,
                                      })
                                    : null,
                            ]
                        ),
                    ];
                    if (open) {
                        for (const entry of shown) {
                            const mark = MARKS[entry.status] || { mark: "?", color: "text-weak" };
                            rows.push(
                                ui.row({ key: entry.file, w: "full", gap: 6, align: "center" }, [
                                    ui.text(mark.mark, {
                                        size: 11,
                                        mono: true,
                                        color: mark.color,
                                        noWrap: true,
                                        w: 10,
                                    }),
                                    ui.text(shorten(entry.file), {
                                        size: 12,
                                        color: entry.status === "deleted" ? "text-weak" : "text-base",
                                        noWrap: true,
                                        truncate: true,
                                        shrink: true,
                                        minW: 0,
                                    }),
                                ])
                            );
                        }
                        if (list.length > FILE_LIMIT) {
                            rows.push(
                                ui.text(`+${list.length - FILE_LIMIT} more`, {
                                    key: "more",
                                    size: 12,
                                    color: "text-weak",
                                    noWrap: true,
                                })
                            );
                        }
                    }
                    return ui.col({ w: "full", gap: 2 }, rows);
                }
            );
        },
    });
});
