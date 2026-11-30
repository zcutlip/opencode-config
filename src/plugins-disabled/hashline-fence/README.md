# hashline-fence

**Parked** — see `src/plugins-disabled/AGENTS.md`. The fence enforced on only a
fraction of calls, so it is not loadable until a reliable seam is found; the
upstream hashline package was removed from the config at the same time.

Puts `hashline_edit` back under the `edit` permission rules it was installed
outside of.

- The hashline plugin's executor writes through `node:fs` directly and never
  calls `ctx.permission.assert`, so no permission rule reaches it: without this
  plugin `hashline_edit` writes any path the process can, including every path
  this config fences with an `edit` deny
- Interception is the `execute.before` tool hook, not a tool transform: the
  tool is exposed through Code Mode and has no top-level entry in the request's
  tool list, and local plugins are set up before configured ones, so a
  transform registered here never sees the hashline plugin's registration
- The assert covers every path the call mutates (`filePath` — `delete`
  included — plus `rename` when present) and reports internal paths
  location-relative, the form the rules are written in; an absolute path
  matches none of them
- Targets outside the location are checked against `external_directory` first,
  as native edit does, then against `edit`
- Denials reach the model as a Tool.Error, so it sees the reason and can
  recover; `ask` rules prompt exactly as they do for native edit
- Read-only agents keep the tool in their list (it is Code Mode-exposed, so the
  per-request tool list cannot hide it) but every call is refused
