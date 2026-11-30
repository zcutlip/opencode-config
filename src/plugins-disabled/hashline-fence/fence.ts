/**
 * Path arithmetic for the hashline fence. No SDK imports, so `bun test` drives
 * it directly.
 */

import { dirname, isAbsolute, relative, resolve } from "node:path"

/**
 * Every path a `hashline_edit` call can write or unlink. `delete` needs no
 * special case — it operates on `filePath` — but a rename writes the
 * destination as well, so it is checked in its own right.
 */
export function mutationPaths(input: unknown): string[] {
  if (typeof input !== "object" || input === null) return []
  const { filePath, rename } = input as { filePath?: unknown; rename?: unknown }
  const paths: string[] = []
  if (typeof filePath === "string" && filePath.length > 0) paths.push(filePath)
  if (typeof rename === "string" && rename.length > 0 && rename !== filePath) paths.push(rename)
  return paths
}

/**
 * The path as the permission rules match it. Rules are written against
 * location-relative paths (`.opencode/workflow-state/**`, `src/agents/*.md`),
 * so an internal path that stays inside the location is reported relative —
 * the absolute form silently matches nothing. Paths outside the location stay
 * absolute, which is the documented form for external targets.
 */
export function resourcePath(target: string, directory: string | undefined): string {
  if (!directory) return target
  const rel = relative(resolve(directory), resolve(target))
  if (rel === "") return "."
  if (rel.startsWith("..") || isAbsolute(rel)) return target
  return rel
}

/**
 * The `external_directory` resource for a target outside the location, or
 * undefined when it is inside. Native edit consults this boundary before its
 * edit rules; leaving it out would let the tool write outside the project
 * without the rule the user wrote for that.
 */
export function externalDirectory(target: string, directory: string | undefined): string | undefined {
  if (!directory) return undefined
  const rel = relative(resolve(directory), resolve(target))
  if (rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)) return undefined
  return `${dirname(resolve(target))}/*`
}

type Execute = (input: any, context: any) => Promise<unknown>

/**
 * Wrap a tool executor so `authorize` runs first. Errors propagate untouched:
 * `permission.assert` rejects with a Tool.Error carrying the reason, which is
 * what the model must see to recover.
 */
export function guarded(execute: Execute, authorize: (input: any, context: any) => Promise<void>): Execute {
  return async (input: any, context: any) => {
    await authorize(input, context)
    return execute(input, context)
  }
}
