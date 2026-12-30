const plugin = require("@opencode/plugin");

// Toast surface for `/init-config` on OpenCode Desktop (the GUI counterpart
// of tui.tsx). The command runs on the server with no model turn, so nothing
// in the transcript confirms it worked; this part turns the emitted result
// into a toast that also names the file involved.
//
// The server emits the result on the plugin's RPC contract; on the server
// event stream its type is `rpc.project-config.configInit`.

function directoryOf(value) {
    return typeof value === "string"
        ? value
        : value && typeof value.directory === "string"
          ? value.directory
          : undefined;
}

function label(project, path) {
    if (typeof path !== "string" || path === "") return "";
    if (typeof project !== "string" || project === "") return path;
    if (path === project) return path;
    const base = project.endsWith("/") ? project : `${project}/`;
    if (!path.startsWith(base)) return path;
    return path.slice(base.length) || path;
}

/** @returns {ToastSpec} */
function toastFor(data) {
    if (data.status === "created") {
        return {
            title: "Project config created",
            description: `${label(data.directory, data.path)} written.`,
            variant: "success",
        };
    }
    if (data.status === "exists") {
        return {
            title: "Project config skipped",
            description: `${label(data.directory, data.detail)} already exists — nothing written.`,
            variant: "default",
        };
    }
    return {
        title: "Project config failed",
        description: `${label(data.directory, data.path)}: ${data.detail}`,
        variant: "error",
    };
}

module.exports = plugin.defineWindow((ctx) => {
    const Server = ctx.GetService("Server");
    const Toast = ctx.GetService("Toast");
    const Sessions = ctx.GetService("Sessions");
    const Composer = ctx.GetService("Composer");

    function ownDirectory() {
        const session = Sessions.Routed();
        if (session && typeof session.directory === "string" && session.directory !== "") return session.directory;
        if (Composer.Active()) {
            const directory = Composer.Directory();
            if (typeof directory === "string" && directory !== "") return directory;
        }
        return undefined;
    }

    Server.OnEvent("rpc.project-config.configInit").Connect((event) => {
        const payload = event ? event.data : undefined;
        const data =
            payload && typeof payload === "object" && payload.data && typeof payload.data === "object"
                ? payload.data
                : payload;
        if (!data || typeof data.status !== "string") return;
        // Only the window for the project that changed shows the toast.
        const own = ownDirectory();
        const target = directoryOf(data.directory) ?? directoryOf(event ? event.directory : undefined);
        if (own !== undefined && target !== undefined && own !== target) return;
        Toast.Show({ ...toastFor(data), duration: 8 });
    });
});
