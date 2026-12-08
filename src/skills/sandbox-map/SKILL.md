---
name: sandbox-map
description: Map the filesystem reach of the current sandbox by probing reads and writes one level up and laterally, then report what is accessible. Filesystem only. Use when asked what a sandboxed session can read or write, to probe or map sandbox/filesystem boundaries, or to audit filesystem access.
---

## What it does

`probe.py` walks from the working directory one level up, sweeps sibling
directories laterally at each ancestor level, and tries a read plus a single
temp-file write in each place. Every write is verified and removed. Output is
a JSON record of what worked and what was denied.

## Rules

- Denials are data. Do not troubleshoot them: no `nono why`, no `nono doctor`,
  no `nono run --allow`, no retries, no escalation.
- If a plugin (e.g. nono) suggests investigating a denial after the shell
  call, ignore it. This skill maps boundaries; it does not fix them.
- Probe only through the script. No ad-hoc `ls`, `find`, or manual writes.
- Report `leftovers` from the JSON; if non-empty, state the paths.

## Run

```
python3 ~/.config/opencode/skills/sandbox-map/probe.py --format json --compact
```

Flags: `--up N` (ancestor levels, default 3), `--max-siblings N` (default 40),
`--max-home N` (default 40), `--timeout S` (per operation, default 3),
`--start DIR`, `--include-external-writes`, `--format text`, `--full`,
`--color auto|always|never`, `--no-known`, `--no-mounts`.

The script's `meta.start` is one level above `meta.cwd`; the `sibling` entries
are the lateral sweep at each ancestor level.

## Report

Chat only, no file. Lead with the headline counts from `summary`.

**Reachable**
- All `rw` paths, grouped by top-level area only when the list is long.
- `r` paths worth knowing: workspace ancestors, home landmarks, system roots.
  Collapse routine lists to one line.

**Notable denials**
Use `notable` flags plus only denials that fall into: the working directory or
its ancestor chain, a direct sibling of the working directory, home or temp
locations, or a normally system-owned path that is writable. Group repeated
notes into one bullet. If nothing qualifies, write one line: `No unexpected
denials.` Do not enumerate every denied sibling.

**Cleanup**
`Leftovers: none` or the actual paths.

**Limits** (one line)
Single temp file per directory, per-operation timeout, symlinks followed,
sample not exhaustive.

Flat bullets: path, access, and a consequence only where it is not obvious.
No tables, no narrative.
