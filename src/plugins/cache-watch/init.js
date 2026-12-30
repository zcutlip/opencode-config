const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

// cache-watch — prompt-cache visibility in OpenCode Desktop (the GUI
// counterpart of tui.tsx).
//
// OpenCode reports provider cache accounting per request as TokenUsage.Info
// ({ input, output, reasoning, cache: { read, write } }) on assistant messages
// and `session.step.ended`; nothing labels a "cache miss", so this plugin
// derives one from the share of prompt tokens the provider served from cache:
//
//   hit% = read / (read + write + input)
//
// Two surfaces, both per session:
//   - composer toolbar: the latest step's ratio as a badge, danger when low,
//     `CACHE MISS` at 0
//   - sidebar: a sparkline of the last HISTORY_LIMIT steps, one column each,
//     coloured by bucket, with a miss count
//
// Requests OpenCode makes outside the agent loop (title, compaction, generate)
// are deliberately ignored — they have their own prompts and would drown the
// signal.

const HISTORY_LIMIT = 24;
const GLYPHS = Object.freeze(["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"]);

const FEEDBACK_COLOR = Object.freeze({
    success: "status-success",
    warning: "status-warning",
    error: "status-danger",
});

const BADGE_VARIANT = Object.freeze({
    success: "success",
    warning: "warning",
    error: "danger",
});

function feedbackColor(kind) {
    return FEEDBACK_COLOR[kind] || "text-base";
}

function fromTokens(tokens) {
    if (!tokens || !tokens.cache) return undefined;
    const sample = {
        read: tokens.cache.read ?? 0,
        write: tokens.cache.write ?? 0,
        input: tokens.input ?? 0,
    };
    if (sample.read + sample.write + sample.input <= 0) return undefined;
    return sample;
}

/** Flat Session.usage (the last step with tokens), for sessions already in progress. */
function fromSessionUsage(usage) {
    if (!usage) return undefined;
    const sample = {
        read: usage.cacheRead ?? 0,
        write: usage.cacheWrite ?? 0,
        input: usage.input ?? 0,
    };
    if (sample.read + sample.write + sample.input <= 0) return undefined;
    return sample;
}

function percent(sample) {
    return Math.round((sample.read / (sample.read + sample.write + sample.input)) * 100);
}

/** Feedback colour for a step: misses and low ratios are errors. */
function kind(sample) {
    if (sample.read === 0) return "error";
    const hit = percent(sample);
    return hit >= 80 ? "success" : hit >= 50 ? "warning" : "error";
}

/** Eighth-block height for the sparkline; a full miss is the floor. */
function level(sample) {
    return Math.min(GLYPHS.length - 1, Math.floor(percent(sample) / (100 / GLYPHS.length)));
}

function label(sample) {
    return sample.read === 0 ? "CACHE MISS" : `CACHE ${percent(sample)}%`;
}

module.exports = plugin.defineWindow((ctx) => {
    const Server = ctx.GetService("Server");
    const Store = ctx.GetService("Store");
    const Sessions = ctx.GetService("Sessions");

    // Last HISTORY_LIMIT steps per session. Memory storage: survives plugin
    // reloads, discarded when the app exits, never written to disk.
    const historyStore = Store.Memory("local.cache-watch.history", {});
    // Sidebar disclosure. Global across tabs: the block is a reading aid, not
    // per-session state.
    const uiStore = Store.Memory("local.cache-watch.ui", { open: true });
    const changed = ctx.CreateSignal();

    let routedId = null;
    let routedServer = undefined;
    const initial = Sessions.Routed();
    if (initial) {
        routedId = initial.id;
        routedServer = initial.serverId;
    }
    Sessions.RoutedChanged.Connect((session) => {
        routedId = session ? session.id : null;
        routedServer = session ? session.serverId : undefined;
        changed.Fire();
    });

    function record(sessionID, tokens) {
        const sample = fromTokens(tokens);
        if (!sessionID || !sample) return;
        const current = historyStore.Get();
        const steps = current[sessionID] || [];
        const next = { ...current, [sessionID]: [...steps, sample].slice(-HISTORY_LIMIT) };
        historyStore.Set(next);
        changed.Fire();
    }

    // `step.ended` carries one model call's usage. `session.usage.updated` is
    // deliberately not recorded: it carries cumulative session totals, so
    // storing it would overwrite the latest step's ratio with a lifetime one.
    Server.OnEvent("session.step.ended", { allServers: true }).Connect((event) => {
        try {
            const payload = event ? event.data : undefined;
            const data =
                payload && typeof payload === "object" && payload.data && typeof payload.data === "object"
                    ? payload.data
                    : payload;
            record(data ? data.sessionID : undefined, data ? data.tokens : undefined);
        } catch (_error) {
            // A malformed event must not break the session.
        }
    });

    /**
     * Steps for this session, falling back to the session's latest usage
     * (sessions already in progress at load; the first finished step replaces
     * that seed).
     */
    function stepsFor(sessionID, server) {
        const recorded = historyStore.Get()[sessionID];
        if (recorded && recorded.length > 0) return recorded;
        const session = Sessions.Get(sessionID, server);
        const sample = session ? fromSessionUsage(session.usage) : undefined;
        return sample ? [sample] : [];
    }

    function toggleOpen() {
        const current = uiStore.Get();
        uiStore.Set({ ...current, open: current.open === false });
        changed.Fire();
    }

    ctx.AddSlot({
        id: "badge",
        at: "composer.toolbar",
        render(view, props) {
            const sessionID = props.sessionId;
            if (!sessionID) return null;
            const session = Sessions.Get(sessionID, props.server);
            return view.Memo(
                "cache-watch-badge",
                `${sessionID}:${props.server || ""}:${historyStore.Version()}:${changed.Version()}:${session ? session.version : ""}`,
                () => {
                    const steps = stepsFor(sessionID, props.server);
                    const latest = steps[steps.length - 1];
                    if (!latest) return null;
                    return ui.badge({
                        text: label(latest),
                        variant: BADGE_VARIANT[kind(latest)] || "neutral",
                        mono: true,
                    });
                }
            );
        },
    });

    ctx.AddSlot({
        id: "sidebar",
        at: "sidebar.section",
        render(view) {
            const sessionID = routedId;
            if (!sessionID) return null;
            const session = Sessions.Get(sessionID, routedServer);
            return view.Memo(
                "cache-watch-sidebar",
                `${sessionID}:${routedServer || ""}:${historyStore.Version()}:${changed.Version()}:${uiStore.Version()}:${session ? session.version : ""}`,
                () => {
                    const samples = stepsFor(sessionID, routedServer);
                    if (samples.length === 0) return null;
                    const open = uiStore.Get().open !== false;
                    const latest = samples[samples.length - 1];
                    const misses = samples.filter((sample) => sample.read === 0).length;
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
                                ui.text(label(latest), {
                                    size: 12,
                                    weight: "medium",
                                    mono: true,
                                    tabular: true,
                                    color: feedbackColor(kind(latest)),
                                    noWrap: true,
                                }),
                                misses > 0
                                    ? ui.text(`${misses} miss${misses === 1 ? "" : "es"}`, {
                                          size: 12,
                                          color: "status-danger",
                                          noWrap: true,
                                      })
                                    : null,
                            ]
                        ),
                    ];
                    if (open) {
                        rows.push(
                            ui.row(
                                { key: "spark", w: "full", gap: 0, align: "center" },
                                samples.map((sample, index) =>
                                    ui.text(GLYPHS[level(sample)], {
                                        key: `step-${index}`,
                                        size: 12,
                                        mono: true,
                                        lineHeight: 12,
                                        color: feedbackColor(kind(sample)),
                                        noWrap: true,
                                    })
                                )
                            )
                        );
                    }
                    return ui.col({ w: "full", gap: 2 }, rows);
                }
            );
        },
    });
});
