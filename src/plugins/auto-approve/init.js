const plugin = require("@opencode/plugin");

// auto-approve — per-session runtime toggle for permission auto-accept in
// OpenCode Desktop (the GUI counterpart of tui.tsx).
//
// The toggle lives in memory storage keyed by root session ID: each session
// toggles independently, child sessions follow their root (mirroring the
// built-in autoaccept's session + family walk), and quitting restores the
// starting mode for every session.
//
// While a session's effective mode is autoaccept, incoming permission.asked
// events are answered `decision: "once"` — exactly what the built-in mode
// does — through the server route
//   POST /api/session/{sessionID}/permission/{requestID}/reply
// so no "always" approval is ever saved and configured deny rules stay final.
// Manual mode answers nothing and the host prompt behaves as usual.
//
// Unlike the TUI part, Desktop has no cli.json `session.permissions`
// starting-mode source (cli.json is a terminal-only config), so the starting
// mode is always "prompt" — the safe default. The badge is a host-owned
// composer pill (AUTO / PROMPT) in the composer pill lane, whose click runs
// `run`; the palette command "Toggle auto-approve" flips the focused session
// too.

/** A session's effective mode: its own override, else its root's override, else the default. */
function effectiveMode(input) {
    return input.overrides[input.sessionID] ?? input.overrides[input.rootID] ?? input.defaultMode;
}

function toggledMode(current) {
    return current === "autoaccept" ? "prompt" : "autoaccept";
}

module.exports = plugin.defineWindow((ctx) => {
    const Server = ctx.GetService("Server");
    const Sessions = ctx.GetService("Sessions");
    const Store = ctx.GetService("Store");
    const Console = ctx.GetService("Console");

    const changed = ctx.CreateSignal();
    // Runtime overrides keyed by root session ID; never persisted.
    const overrides = Store.Memory("local.auto-approve.overrides", {});
    const replied = new Set();
    const defaultMode = "prompt";

    /** Root (top-level) session of a tab; `sessionID` itself as fallback. */
    function rootID(sessionID, server) {
        let current = sessionID;
        const seen = new Set();
        while (current && !seen.has(current)) {
            seen.add(current);
            const session = Sessions.Get(current, server);
            const parent = session && typeof session.parentId === "string" ? session.parentId : undefined;
            if (!parent) return current;
            current = parent;
        }
        return current || sessionID;
    }

    function modeFor(sessionID, server) {
        return effectiveMode({
            sessionID,
            rootID: rootID(sessionID, server),
            overrides: overrides.Get(),
            defaultMode,
        });
    }

    function toggle(sessionID, server) {
        let target = sessionID;
        let targetServer = server;
        if (!target) {
            const routed = Sessions.Routed();
            target = routed ? routed.id : undefined;
            targetServer = routed ? routed.serverId : undefined;
        }
        if (!target) return;
        const rid = rootID(target, targetServer);
        const current = effectiveMode({
            sessionID: rid,
            rootID: rid,
            overrides: overrides.Get(),
            defaultMode,
        });
        overrides.Set({ ...overrides.Get(), [rid]: toggledMode(current) });
        changed.Fire();
        pill.Refresh();
    }

    // Every connected server in this window, not only the routed tab's server.
    Server.OnEvent("permission.asked", { allServers: true }).Connect((event) => {
        try {
            const payload = event ? event.data : undefined;
            const request =
                payload && typeof payload === "object" && payload.data && typeof payload.data === "object"
                    ? payload.data
                    : payload;
            const requestID = request ? request.id : undefined;
            const sessionID = request ? request.sessionID : undefined;
            if (!requestID || !sessionID || replied.has(requestID)) return;
            const server = event && typeof event.serverId === "string" ? event.serverId : undefined;
            if (modeFor(sessionID, server) !== "autoaccept") return;
            replied.add(requestID);
            const path = `/api/session/${Server.EncodeUri(sessionID)}/permission/${Server.EncodeUri(requestID)}/reply`;
            const options = server ? { server } : undefined;
            task.spawn(async () => {
                try {
                    const result = await Server.RequestAsync("POST", path, { decision: "once" }, options);
                    // 404 means another window already answered it; nothing to undo.
                    if (!result.ok && result.status !== 404) {
                        replied.delete(requestID);
                        Console.Warn(`auto-approve: reply failed for ${requestID} (${result.status})`);
                    }
                } catch (error) {
                    replied.delete(requestID);
                    Console.Warn(`auto-approve: reply threw for ${requestID}: ${String(error)}`);
                }
            });
        } catch (error) {
            Console.Warn(`auto-approve: listener error: ${String(error)}`);
        }
    });

    ctx.AddCommand({
        id: "toggle",
        title: "Toggle auto-approve",
        description: "Flip the focused session between permission prompts and auto-accept",
        group: "Permissions",
        section: "session",
        enabled: () => Sessions.Routed() != null,
        run: () => {
            const routed = Sessions.Routed();
            if (routed) toggle(routed.id, routed.serverId);
        },
    });

    // A host-owned composer pill: the capsule look, click handling, keyboard
    // press, and redraw are the host's (the custom `composer.toolbar` slot made
    // the pill render but its click never reached the plugin reliably).
    const pill = ctx.AddComposerPill({
        id: "mode",
        order: 10,
        show(props) {
            if (!props || !props.sessionId) return null;
            const auto = modeFor(props.sessionId) === "autoaccept";
            const view = {
                label: auto ? "AUTO" : "PROMPT",
                title: auto
                    ? "Auto-approve is on — click to turn off"
                    : "Permissions prompt — click to auto-approve",
            };
            if (auto) view.tone = "warning";
            return view;
        },
        run(props) {
            if (props && props.sessionId) toggle(props.sessionId);
        },
    });
});
