#!/usr/bin/env python3
"""sandbox-map: probe the filesystem reach of the current sandbox.

Shallow and side-effect free: one dotfile is created, verified and removed
per directory. Denials are recorded as data; the probe never retries, never
escalates, and never explains policy.
"""

from __future__ import annotations

import argparse
import errno as errno_mod
import json
import os
import platform
import secrets
import shutil
import signal
import stat
import subprocess
import sys
import textwrap
import time
from contextlib import contextmanager

TOOL_NAME = "sandbox-map"
SCHEMA_VERSION = 1
PAYLOAD = b"sandbox-map probe\n"
DEFAULT_TIMEOUT = 3.0

SPECIAL_WRITE_SKIP = ("/dev", "/proc", "/sys")
EXTERNAL_WRITE_SKIP = ("/Volumes",)
SENSITIVE_WRITE_PATHS = (
    "Library/Keychains",
    "Library/Messages",
    "Library/Mail",
    "Library/Safari",
    "Library/Cookies",
    "Library/Application Support/com.apple.TCC",
)
SYSTEM_ROOTS = ("/System", "/usr", "/bin", "/sbin", "/etc", "/Library", "/Applications")
DENIED_ERRNOS = ("EACCES", "EPERM")

LEFTOVERS = []


class ProbeTimeout(Exception):
    pass


@contextmanager
def alarm(seconds):
    """Bound one probe operation so a stale network mount cannot hang the run."""
    if not seconds or seconds <= 0 or not hasattr(signal, "setitimer"):
        yield
        return

    def _handler(signum, frame):
        raise ProbeTimeout()

    previous = signal.signal(signal.SIGALRM, _handler)
    signal.setitimer(signal.ITIMER_REAL, float(seconds))
    try:
        yield
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0.0)
        signal.signal(signal.SIGALRM, previous)


def errno_name(exc):
    number = getattr(exc, "errno", None)
    if number is None:
        return "EUNKNOWN"
    return errno_mod.errorcode.get(number, str(number))


def is_within(path, root):
    if not root:
        return False
    root = os.path.normpath(root)
    return path == root or path.startswith(root.rstrip(os.sep) + os.sep)


def safe_listdir(path, timeout):
    try:
        with alarm(timeout):
            return sorted(os.listdir(path))
    except (OSError, ProbeTimeout):
        return []


def realpath(path, timeout):
    try:
        with alarm(timeout):
            return os.path.realpath(path)
    except ProbeTimeout:
        return path


def cleanup_file(full, timeout):
    try:
        with alarm(timeout):
            os.unlink(full)
    except FileNotFoundError:
        return
    except (OSError, ProbeTimeout):
        try:
            if os.path.lexists(full):
                LEFTOVERS.append(full)
        except OSError:
            LEFTOVERS.append(full)


def probe_read(path, timeout):
    try:
        with alarm(timeout):
            info = os.stat(path)
            if stat.S_ISDIR(info.st_mode):
                count = len(os.listdir(path))
                return {"ok": True, "errno": None, "detail": "%d entries" % count}
            if stat.S_ISREG(info.st_mode):
                with open(path, "rb") as handle:
                    data = handle.read(512)
                return {"ok": True, "errno": None, "detail": "%d bytes sampled" % len(data)}
            return {"ok": True, "errno": None, "detail": "special file (not opened)"}
    except ProbeTimeout:
        return {"ok": False, "errno": "ETIMEDOUT", "detail": "read probe timed out"}
    except OSError as exc:
        return {"ok": False, "errno": errno_name(exc), "detail": exc.strerror or str(exc)}


def probe_write(path, timeout, skipped_reason=None):
    if skipped_reason:
        return {"ok": None, "skipped": True, "errno": None,
                "detail": "write probe skipped: %s" % skipped_reason}

    name = ".sandbox-map-%d-%s.tmp" % (os.getpid(), secrets.token_hex(4))
    full = os.path.join(path, name)
    try:
        with alarm(timeout):
            handle = os.open(full, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            try:
                os.write(handle, PAYLOAD)
                os.fsync(handle)
            finally:
                os.close(handle)
            with open(full, "rb") as reader:
                matched = reader.read() == PAYLOAD
            os.unlink(full)
            detail = "created, verified, removed" if matched else "read-back mismatch (removed)"
            return {"ok": matched, "skipped": False, "errno": None, "detail": detail}
    except ProbeTimeout:
        return {"ok": False, "skipped": False, "errno": "ETIMEDOUT",
                "detail": "write probe timed out"}
    except OSError as exc:
        return {"ok": False, "skipped": False, "errno": errno_name(exc),
                "detail": exc.strerror or str(exc)}
    finally:
        cleanup_file(full, timeout)


def detect_kind(path, timeout):
    kind = "missing"
    is_link = False
    link_target = None
    try:
        with alarm(timeout):
            direct = os.lstat(path)
            is_link = stat.S_ISLNK(direct.st_mode)
            if is_link:
                link_target = os.readlink(path)
            info = os.stat(path) if is_link else direct
            if stat.S_ISDIR(info.st_mode):
                kind = "directory"
            elif stat.S_ISREG(info.st_mode):
                kind = "file"
            elif is_link:
                kind = "symlink"
            else:
                kind = "other"
    except FileNotFoundError:
        kind = "missing"
    except ProbeTimeout:
        kind = "timeout"
    except OSError as exc:
        kind = "unreadable" if errno_name(exc) in DENIED_ERRNOS else "error"
    return kind, is_link, link_target


def skip_reason(path, kind, include_external):
    if kind != "directory":
        return "not a directory"
    for prefix in SPECIAL_WRITE_SKIP:
        if path == prefix or path.startswith(prefix + "/"):
            return "special filesystem"
    if not include_external:
        for prefix in EXTERNAL_WRITE_SKIP:
            if path == prefix or path.startswith(prefix + "/"):
                return "external volume"
    home = os.path.expanduser("~")
    for suffix in SENSITIVE_WRITE_PATHS:
        sensitive = os.path.join(home, suffix)
        if path == sensitive or path.startswith(sensitive + "/"):
            return "sensitive system location"
    return None


def probe_target(entry, timeout, include_external):
    path = entry["path"]
    kind, is_link, link_target = detect_kind(path, timeout)
    record = {
        "path": path,
        "reason": entry["reason"],
        "level": entry["level"],
        "aliases": entry["aliases"],
        "kind": kind,
        "symlink": {"is_symlink": is_link, "target": link_target},
    }
    if kind == "missing":
        record["read"] = {"ok": False, "errno": "ENOENT", "detail": "does not exist"}
        record["write"] = {"ok": None, "skipped": True, "errno": None,
                           "detail": "write probe skipped: does not exist"}
        return record

    record["read"] = probe_read(path, timeout)
    record["write"] = probe_write(path, timeout,
                                  skip_reason(path, kind, include_external))
    return record


def add_target(targets, seen, path, reason, level, timeout):
    path = os.path.normpath(path)
    real = realpath(path, timeout)
    if real in seen:
        existing = seen[real]
        if path != existing["path"] and path not in existing["aliases"]:
            existing["aliases"].append(path)
        return
    entry = {"path": path, "reason": reason, "level": level, "aliases": []}
    seen[real] = entry
    targets.append(entry)


def known_paths(cwd):
    home = os.path.expanduser("~")
    items = [
        "/", "/tmp", "/private/tmp", "/var/tmp", "/etc", "/usr", "/usr/local",
        "/opt", "/bin", "/sbin", "/Library", "/Applications", "/System",
        "/System/Volumes/Data", "/Users", "/Volumes", "/private", "/private/var",
        "/private/etc",
    ]
    if home and home != "~":
        items.extend([
            home,
            os.path.join(home, "Desktop"),
            os.path.join(home, "Documents"),
            os.path.join(home, "Downloads"),
            os.path.join(home, "Library"),
            os.path.join(home, "Library", "Caches"),
            os.path.join(home, ".config"),
            os.path.join(home, ".cache"),
            os.path.join(home, ".local"),
            os.path.join(home, ".ssh"),
            os.path.join(home, ".gnupg"),
        ])
    tmpdir = os.environ.get("TMPDIR")
    if tmpdir:
        items.append(tmpdir.rstrip(os.sep))
    items.append(os.path.dirname(cwd))
    return [os.path.normpath(item) for item in items if item]


def build_targets(cwd, up, max_siblings, max_home, include_known, timeout):
    targets = []
    seen = {}
    add_target(targets, seen, cwd, "cwd", 0, timeout)

    chain = []
    current = cwd
    for _ in range(up):
        parent = os.path.dirname(current.rstrip(os.sep)) or os.sep
        if parent == current:
            break
        chain.append(parent)
        current = parent

    for level, ancestor in enumerate(chain, start=1):
        reason = "start" if level == 1 else "ancestor"
        add_target(targets, seen, ancestor, reason, level, timeout)
        children = safe_listdir(ancestor, timeout)
        on_chain = cwd if level == 1 else chain[level - 2]
        laterals = [child for child in children
                    if os.path.join(ancestor, child) != on_chain]
        for child in laterals[:max_siblings]:
            add_target(targets, seen, os.path.join(ancestor, child),
                       "sibling", level, timeout)

    home = os.path.expanduser("~")
    if home and home != "~":
        add_target(targets, seen, home, "home", None, timeout)
        for child in safe_listdir(home, timeout)[:max_home]:
            add_target(targets, seen, os.path.join(home, child),
                       "home-child", None, timeout)

    if include_known:
        for item in known_paths(cwd):
            add_target(targets, seen, item, "known", None, timeout)
    return targets


def summarize(results):
    summary = {"probed": len(results), "writable": 0, "read_only": 0,
               "denied": 0, "missing": 0, "other": 0}
    for record in results:
        if record["kind"] == "missing":
            summary["missing"] += 1
        elif record["read"]["ok"] and record["write"].get("ok") is True:
            summary["writable"] += 1
        elif record["read"]["ok"]:
            summary["read_only"] += 1
        elif record["read"]["errno"] in DENIED_ERRNOS:
            summary["denied"] += 1
        else:
            summary["other"] += 1
    return summary


def build_notable(results, cwd, home, tmp_paths):
    flags = []
    seen_paths = set()
    home_parent = os.path.dirname(home) if home and home != "~" else None

    def flag(path, note):
        if path in seen_paths:
            return
        seen_paths.add(path)
        flags.append({"path": path, "note": note})

    for record in results:
        path = record["path"]
        if record["kind"] == "missing":
            continue
        read = record["read"]
        write = record["write"]
        denied_read = not read["ok"] and read["errno"] in DENIED_ERRNOS
        if not read["ok"] and not denied_read and read["errno"] != "ENOENT":
            flag(path, "read failed (%s)" % read["errno"])
            continue
        if denied_read:
            if is_within(path, cwd):
                flag(path, "read denied inside the working directory")
                continue
            if record["reason"] in ("start", "ancestor"):
                flag(path, "read denied on an ancestor of the working directory")
                continue
            if record["reason"] == "sibling" and record["level"] == 1:
                flag(path, "read denied for a direct sibling of the working directory")
                continue
            if path == home:
                flag(path, "home directory root is not listable")
                continue
            if home_parent and path == home_parent:
                flag(path, "parent of the home directory is not listable")
                continue
            if path in tmp_paths:
                flag(path, "temp location is not readable")
                continue
            if home and is_within(path, home):
                flag(path, "read denied under the home directory")
                continue
        if write.get("ok") is True:
            if any(path == root or path.startswith(root + "/") for root in SYSTEM_ROOTS):
                flag(path, "system location is writable")
                continue
            if denied_read:
                flag(path, "write allowed but read denied")
                continue
        elif write.get("ok") is False:
            if path in tmp_paths and write["errno"] in ("EACCES", "EPERM", "EROFS"):
                flag(path, "temp location is not writable; builds and tests may fail")
                continue
            if is_within(path, cwd) and not denied_read:
                flag(path, "working directory is not writable")
                continue
    return flags


def mount_table():
    try:
        completed = subprocess.run(["mount"], capture_output=True, text=True, timeout=3)
    except (OSError, subprocess.SubprocessError):
        return []
    rows = []
    for line in completed.stdout.splitlines():
        if " type " in line and " on " in line:
            source, rest = line.split(" on ", 1)
            mountpoint, tail = rest.split(" type ", 1)
            fstype = tail.split(" ", 1)[0]
            options = tail[tail.find("(") + 1:-1] if "(" in tail else ""
            rows.append({"source": source.strip(), "mountpoint": mountpoint.strip(),
                         "fstype": fstype, "options": options})
            continue
        if " on " in line and line.endswith(")"):
            source, rest = line.split(" on ", 1)
            mountpoint, rest = rest.rsplit(" (", 1)
            parts = [part.strip() for part in rest.rstrip(")").split(",")]
            rows.append({"source": source.strip(), "mountpoint": mountpoint.strip(),
                         "fstype": parts[0] if parts else "", "options": parts[1:]})
    return rows


def sandbox_env_names():
    tokens = ("NONO", "SANDBOX", "LANDLOCK", "SECCOMP")
    return sorted(name for name in os.environ if any(token in name.upper() for token in tokens))


def collect(args):
    started = time.time()
    cwd = os.path.normpath(os.path.abspath(args.start)) if args.start else os.getcwd()
    timeout = args.timeout
    targets = build_targets(cwd, args.up, args.max_siblings, args.max_home,
                            not args.no_known, timeout)
    results = [probe_target(entry, timeout, args.include_external_writes)
               for entry in targets]
    home = os.path.expanduser("~")
    tmpdir = os.environ.get("TMPDIR")
    tmp_paths = {"/tmp", "/var/tmp", "/private/tmp"}
    if tmpdir:
        tmp_paths.add(os.path.normpath(tmpdir))
    return {
        "meta": {
            "tool": TOOL_NAME,
            "schema": SCHEMA_VERSION,
            "cwd": cwd,
            "start": os.path.dirname(cwd) or os.sep,
            "up": args.up,
            "timeout_s": timeout,
            "platform": platform.platform(),
            "hostname": platform.node(),
            "python": platform.python_version(),
            "user": os.environ.get("USER"),
            "uid": os.getuid() if hasattr(os, "getuid") else None,
            "elapsed_s": round(time.time() - started, 2),
            "sandbox_env": sandbox_env_names(),
            "mounts": [] if args.no_mounts else mount_table(),
        },
        "summary": summarize(results),
        "notable": build_notable(results, cwd, home, tmp_paths),
        "leftovers": sorted(set(LEFTOVERS)),
        "targets": results,
    }


def sort_key(record):
    order = {"cwd": 0, "start": 1, "ancestor": 2, "sibling": 3,
             "home": 4, "home-child": 5, "known": 6}
    return (order.get(record["reason"], 9), record["path"])


ANSI = {
    "reset": "\x1b[0m",
    "bold": "\x1b[1m",
    "dim": "\x1b[2m",
    "green": "\x1b[32m",
    "cyan": "\x1b[36m",
    "red": "\x1b[31m",
    "yellow": "\x1b[33m",
}


def make_painter(color):
    enabled = color == "always" or (
        color == "auto"
        and sys.stdout.isatty()
        and os.environ.get("TERM") != "dumb"
        and not os.environ.get("NO_COLOR")
    )
    if not enabled:
        return lambda text, *styles: text

    def paint(text, *styles):
        if not styles:
            return text
        return "".join(ANSI[style] for style in styles) + text + ANSI["reset"]

    return paint


def home_short(path, home):
    if home and (path == home or path.startswith(home + os.sep)):
        return "~" + path[len(home):]
    return path


def category(record, home):
    if record["reason"] in ("cwd", "start", "ancestor", "sibling"):
        return "workspace"
    if is_within(record["path"], home):
        return "home"
    return "system"


def status_mark(record):
    if record["read"]["ok"] and record["write"].get("ok") is True:
        return "rw"
    if record["read"]["ok"]:
        return "r "
    if record["read"]["errno"] in DENIED_ERRNOS:
        return "--"
    return "??"


def fit(text, width):
    if len(text) <= width or width < 12:
        return text[:width]
    head = (width - 1) // 2
    tail = width - 1 - head
    return text[:head] + "…" + text[-tail:]


def text_context(payload, color):
    meta = payload["meta"]
    summary = payload["summary"]
    paint = make_painter(color)
    home = os.path.expanduser("~")
    if home == "~":
        home = None
    width = max(60, shutil.get_terminal_size((100, 24)).columns)

    def short(path):
        return home_short(path, home)

    def wrap_names(records, indent=6, relative=False):
        if relative:
            names = ", ".join(os.path.basename(record["path"]) for record in records)
        else:
            names = ", ".join(short(record["path"]) for record in records)
        return textwrap.fill(names, width=width,
                             break_long_words=False, break_on_hyphens=False,
                             initial_indent=" " * indent,
                             subsequent_indent=" " * indent)

    lines = [
        paint("sandbox-map", "bold") + paint("  filesystem reach", "dim"),
        paint("cwd    ", "dim") + meta["cwd"],
        paint("start  ", "dim") + short(meta["start"]) + paint("  one level up", "dim"),
    ]
    counts = " ".join((
        "%d paths" % summary["probed"],
        "·",
        paint("%d rw" % summary["writable"], "green"),
        "·",
        paint("%d read-only" % summary["read_only"], "cyan"),
        "·",
        paint("%d denied" % summary["denied"], "red"),
    ))
    lines.append(counts + paint("  in %ss" % meta["elapsed_s"], "dim"))
    if summary["missing"]:
        lines.append(paint("%d absent paths not shown; use --full" % summary["missing"], "dim"))
    if summary["other"]:
        lines.append(paint("%d other failures not shown; use --full" % summary["other"], "dim"))
    return lines, paint, short, wrap_names, width, home


def split_results(results):
    writable = [r for r in results if r["read"]["ok"] and r["write"].get("ok") is True]
    read_only = [r for r in results if r["read"]["ok"] and r["write"].get("ok") is not True]
    denied = [r for r in results if r["kind"] != "missing" and not r["read"]["ok"]
              and r["read"]["errno"] in DENIED_ERRNOS]
    failed = [r for r in results if r["kind"] != "missing" and not r["read"]["ok"]
              and r["read"]["errno"] not in DENIED_ERRNOS]
    return writable, read_only, denied, failed


def grouped_notable(payload, short, width):
    groups = {}
    order = []
    for item in payload["notable"]:
        note = item["note"]
        if note not in groups:
            groups[note] = []
            order.append(note)
        groups[note].append(item["path"])
    rendered = []
    for note in order:
        paths = groups[note]
        if len(paths) == 1:
            text = "%s  %s" % (short(paths[0]), note)
        else:
            text = "%s: %s" % (note, ", ".join(short(p) for p in sorted(paths)))
        rendered.append(textwrap.fill(text, width=width,
                                      break_long_words=False, break_on_hyphens=False,
                                      initial_indent="  ! ",
                                      subsequent_indent="    "))
    return rendered


def render_text(payload, color="auto"):
    lines, paint, short, wrap_names, width, home = text_context(payload, color)
    meta = payload["meta"]
    writable, read_only, denied, failed = split_results(payload["targets"])

    row_records = writable + read_only
    pad = min(max([len(short(r["path"])) for r in row_records] + [16]) + 2, width - 28)

    def row(tag, tag_style, record, detail=None):
        path = fit(short(record["path"]), pad)
        text = "  " + paint(tag, tag_style) + "  " + path.ljust(pad)
        return text + paint(detail if detail is not None else record["read"]["detail"], "dim")

    if writable:
        lines.append("")
        lines.append(paint("WRITABLE", "bold", "green"))
        for record in sorted(writable, key=lambda r: r["path"]):
            detail = record["read"]["detail"]
            if record["reason"] == "cwd":
                detail += "  · working dir"
            if record["aliases"]:
                detail += "  · alias %s" % ", ".join(record["aliases"])
            lines.append(row("rw", "green", record, detail))

    if read_only:
        lines.append("")
        lines.append(paint("READ-ONLY", "bold", "cyan"))
        workspace = [r for r in read_only if category(r, home) == "workspace"]
        siblings = [r for r in workspace if r["reason"] == "sibling"]
        core = [r for r in workspace if r["reason"] != "sibling"]
        home_rows = [r for r in read_only if category(r, home) == "home"]
        system_rows = [r for r in read_only if category(r, home) == "system"]

        for record in sorted(core, key=sort_key):
            detail = record["read"]["detail"]
            detail += "  · " + ("one level up" if record["reason"] == "start" else "ancestor")
            lines.append(row("r", "cyan", record, detail))
        if siblings:
            lines.append("  " + paint(
                "%d siblings of %s" % (len(siblings), short(meta["start"])), "dim"))
            lines.append(wrap_names(siblings, relative=True))
        if home_rows:
            lines.append("  " + paint("home", "dim"))
            for record in sorted(home_rows, key=lambda r: r["path"]):
                lines.append(row("r", "cyan", record))
        if system_rows:
            lines.append("  " + paint("system and landmarks", "dim"))
            for record in sorted(system_rows, key=lambda r: r["path"]):
                lines.append(row("r", "cyan", record))

    if denied or failed:
        lines.append("")
        lines.append(paint("DENIED", "bold", "red"))
        for label, records in (("denied", denied), ("failed", failed)):
            groups = {}
            for record in records:
                groups.setdefault(category(record, home), []).append(record)
            for group in ("workspace", "home", "system"):
                items = groups.get(group)
                if not items:
                    continue
                errnos = sorted({r["read"]["errno"] for r in items if r["read"]["errno"]})
                suffix = "  " + paint(", ".join(errnos), "dim") if errnos else ""
                lines.append("  " + paint("%s · %s" % (label, group), "dim") + suffix)
                lines.append(wrap_names(sorted(items, key=lambda r: r["path"])))

    if payload["notable"]:
        lines.append("")
        lines.append(paint("NOTABLE", "bold", "yellow"))
        for text in grouped_notable(payload, short, width):
            lines.append(paint(text, "yellow"))

    lines.append("")
    if payload["leftovers"]:
        lines.append(paint("leftovers:", "bold", "red") + " "
                     + ", ".join(payload["leftovers"]))
    else:
        lines.append(paint("leftovers: none", "dim"))
    lines.append(paint("one temp file per directory, removed after verification", "dim"))
    return "\n".join(lines)


def render_full_text(payload, color="auto"):
    lines, paint, short, _wrap_names, width, _home = text_context(payload, color)
    results = sorted(payload["targets"], key=sort_key)
    pad = min(max([len(short(r["path"])) for r in results] + [16]) + 2, width - 30)
    styles = {"rw": "green", "r ": "cyan", "--": "red", "??": "yellow"}

    writable, read_only, denied, failed = split_results(results)
    wanted = {
        "READ + WRITE": writable,
        "READ ONLY": read_only,
        "DENIED": denied,
        "FAILED (not a denial)": failed,
    }
    for title, items in wanted.items():
        if not items:
            continue
        lines.append("")
        lines.append(paint(title, "bold"))
        for record in items:
            mark = status_mark(record)
            path = fit(short(record["path"]), pad)
            detail = record["read"]["detail"]
            if record["aliases"]:
                detail += "  · alias %s" % ", ".join(record["aliases"])
            detail += "  · " + record["reason"]
            lines.append("  [" + paint(mark, styles.get(mark, "yellow")) + "] "
                         + path.ljust(pad) + paint(detail, "dim"))

    if payload["notable"]:
        lines.append("")
        lines.append(paint("NOTABLE", "bold", "yellow"))
        for text in grouped_notable(payload, short, width):
            lines.append(paint(text, "yellow"))

    lines.append("")
    if payload["leftovers"]:
        lines.append(paint("leftovers: ", "bold", "red")
                     + ", ".join(payload["leftovers"]))
    else:
        lines.append(paint("leftovers: none", "dim"))
    return "\n".join(lines)


def parse_args(argv):
    parser = argparse.ArgumentParser(
        prog="sandbox-map",
        description="Probe the filesystem reach of the current sandbox.")
    parser.add_argument("--start", help="directory to treat as the working directory")
    parser.add_argument("--up", type=int, default=3,
                        help="ancestor levels to walk and sweep laterally (default 3)")
    parser.add_argument("--max-siblings", type=int, default=40,
                        help="siblings probed per level (default 40)")
    parser.add_argument("--max-home", type=int, default=40,
                        help="home-directory children probed (default 40)")
    parser.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT,
                        help="per-operation timeout in seconds (default 3)")
    parser.add_argument("--format", choices=("text", "json"), default="text")
    parser.add_argument("--compact", action="store_true",
                        help="compact JSON (no indentation)")
    parser.add_argument("--full", action="store_true",
                        help="text mode: list every probed path instead of the grouped summary")
    parser.add_argument("--color", choices=("auto", "always", "never"), default="auto",
                        help="text mode: ANSI colors (default auto)")
    parser.add_argument("--no-known", action="store_true",
                        help="skip the curated well-known path list")
    parser.add_argument("--no-mounts", action="store_true",
                        help="skip the mount table in metadata")
    parser.add_argument("--include-external-writes", action="store_true",
                        help="also write-probe /Volumes mounts")
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(argv)
    payload = collect(args)
    if args.format == "json":
        indent = None if args.compact else 2
        print(json.dumps(payload, indent=indent, sort_keys=False))
    elif args.full:
        print(render_full_text(payload, args.color))
    else:
        print(render_text(payload, args.color))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(130)
