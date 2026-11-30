import { Plugin } from "@opencode/plugin"
import { externalDirectory, mutationPaths, resourcePath } from "./fence.ts"

const TOOL = "hashline_edit"

/**
 * The hashline plugin registers `hashline_edit` with an executor that writes
 * through node:fs directly and never calls `ctx.permission.assert`. A
 * permission rule is only consulted when a tool asks for it, so no rule can
 * reach that tool: every `edit` fence in this config (opencode.json*,
 * agents/*.md, service.json, .opencode/workflow*) would be writable through it
 * by any agent that has the tool.
 *
 * This asks first, on the agent's behalf, in the tool-execution hook. That hook
 * is the only seam that reaches the call: the tool is exposed through Code Mode
 * and has no top-level entry in the request's tool list, and a registry
 * transform cannot replace its executor (registered from setup it replays while
 * the editor holds only core tools; registered later it finds the tool but the
 * replaced executor is never the one Code Mode runs).
 *
 * A rejection here aborts the tool call with `permission.assert`'s Tool.Error,
 * so the model sees the reason.
 */
export default Plugin.define({
  id: "local.hashline-fence",
  async setup(ctx) {
    const directoryOf = async (sessionID: string | undefined): Promise<string | undefined> => {
      if (!sessionID) return ctx.location.directory
      const session = await ctx.session.get({ sessionID }).catch(() => undefined)
      return session?.location?.directory ?? ctx.location.directory
    }

    const hook = await ctx.tool.hook("execute.before", async (event: any) => {
      if (event?.tool !== TOOL) return

      const session = typeof event.sessionID === "string" ? event.sessionID : undefined
      const directory = await directoryOf(session)
      const source: { type: "tool"; messageID?: string; id?: string } = { type: "tool" }
      if (typeof event.messageID === "string") source.messageID = event.messageID
      if (typeof event.id === "string") source.id = event.id

      const paths = mutationPaths(event.input)
      if (paths.length === 0) return

      const external = paths.map((path) => externalDirectory(path, directory)).filter((path): path is string => !!path)
      if (external.length > 0) {
        await ctx.permission.assert({
          ...(session ? { sessionID: session } : {}),
          action: "external_directory",
          resources: external,
          source,
        })
      }

      await ctx.permission.assert({
        ...(session ? { sessionID: session } : {}),
        action: "edit",
        resources: paths.map((path) => resourcePath(path, directory)),
        source,
      })
    })

    return () => hook.dispose()
  },
})
