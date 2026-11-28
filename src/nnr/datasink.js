/**
 * Data sink — one append-only trail that survives its own installer.
 *
 * The gate writes one JSON line per step and must never lose a line, throw, or change a
 * decision because logging failed (docs/coding-discipline.md §5). Two duties sit below the
 * append, and both belong here rather than in each host adapter, because a trail that
 * rotates differently on two hosts is two different audit trails:
 *
 *   - **Migration.** A trail found where the old design wrote it — beside the installed
 *     modules, or in the sibling path an uninstaller moved it to — is appended into the
 *     home once, and the move is recorded in the trail itself. Nothing is renamed into
 *     place and nothing is read whole into memory.
 *   - **Rotation.** When the live file reaches its byte limit it becomes `.1`, each archive
 *     shifts up one, and the one beyond the kept count is removed. The live file is renamed
 *     rather than copied, so a crash mid-rotation leaves every line on disk in one file or
 *     the other (docs/telemetry.md §5.2).
 *
 * The size is tracked from the bytes written rather than re-statged per record: one stat at
 * startup, one after a rotation. The count is a lower bound if another process writes to the
 * same file, which the per-host path is meant to make impossible and rotation tolerates.
 *
 * Every filesystem action goes through the injected `io` layer. This module imports no
 * builtin, so it loads in a discovery directory that has no `node_modules` (plan invariant 2).
 *
 * Imports `bytes.js` and `datahome.js`, both siblings.
 */

import { byteLength } from "./bytes.js";
import { rotationPath } from "./datahome.js";

/** The io operations a sink needs. A layer missing one makes the sink report itself absent. */
const REQUIRED_IO = Object.freeze([
  "mkdir", "exists", "size", "remove", "rename", "append", "appendFileContent",
]);

/**
 * Build a sink for one trail.
 *
 * @param {{
 *   io: { mkdir: Function, exists: Function, size: Function, remove: Function,
 *         rename: Function, append: Function, appendFileContent: Function },
 *   path: string,
 *   maxBytes?: number,
 *   keepFiles?: number,
 *   legacy?: readonly string[],
 *   onEvent?: (name: string, data: Record<string, unknown>) => void,
 * }} options
 * @returns {{ write: (line: string) => void, status: () => object, available: () => boolean }}
 */
export function buildDataSink(options) {
  const context = createContext(options);
  if (!context.unusable) prepare(context);
  return {
    write: (line) => writeLine(context, line),
    status: () => statusOf(context),
    available: () => !context.unusable && context.state.ready,
  };
}

/** Take the options in, and say whether a sink can be built from them at all. */
function createContext(options) {
  const io = options.io;
  const path = String(options.path || "");
  return {
    io,
    path,
    maxBytes: Number.isFinite(options.maxBytes) ? options.maxBytes : 0,
    keepFiles: Math.max(1, Math.trunc(options.keepFiles) || 1),
    legacy: Array.isArray(options.legacy) ? options.legacy.filter((one) => typeof one === "string" && one !== "") : [],
    onEvent: typeof options.onEvent === "function" ? options.onEvent : () => {},
    unusable: !io || REQUIRED_IO.some((name) => typeof io[name] !== "function") || path === "",
    state: { written: 0, failed: 0, rotations: 0, migrated: 0, bytes: 0, ready: false },
    eventDepth: 0,
  };
}

/** Create the directory, adopt any older trail, and take the first measurement. */
function prepare(context) {
  try {
    context.io.mkdir(parentOf(context.path));
    context.state.ready = true;
  } catch (error) {
    report(context, "unavailable", { stage: "mkdir", message: messageOf(error) });
    return;
  }
  adoptLegacy(context);
  context.state.bytes = context.maxBytes > 0 ? measure(context) : 0;
}

/** Copy every older trail into this one, then remove the source. */
function adoptLegacy(context) {
  for (const source of context.legacy) {
    if (source === context.path) continue;
    try {
      if (!context.io.exists(source)) continue;
      context.io.appendFileContent(source, context.path);
      context.io.remove(source);
      context.state.migrated += 1;
      report(context, "migrated", { from: source, into: context.path });
    } catch (error) {
      // A trail that cannot be adopted stays where it is: an unreadable older file is a
      // gap the operator can see, not a licence to destroy it.
      report(context, "unavailable", { stage: "migrate", from: source, message: messageOf(error) });
    }
  }
  if (context.state.migrated > 0) context.state.bytes = context.maxBytes > 0 ? measure(context) : 0;
}

/**
 * Move the live file to `.1`, shift the archives, and drop the one past the kept count.
 *
 * The oldest name is removed first so a full set still shifts: keeping N archives means the
 * highest surviving name is `.N`.
 */
function rotate(context) {
  context.io.remove(rotationPath(context.path, context.keepFiles));
  for (let index = context.keepFiles - 1; index >= 1; index -= 1) {
    const from = rotationPath(context.path, index);
    if (context.io.exists(from)) context.io.rename(from, rotationPath(context.path, index + 1));
  }
  context.io.rename(context.path, rotationPath(context.path, 1));
  context.state.rotations += 1;
  context.state.bytes = 0;
  report(context, "rotated", { path: context.path, keepFiles: context.keepFiles, maxBytes: context.maxBytes });
}

/** Append one line. Never throws: a logging failure leaves the decision untouched. */
function writeLine(context, line) {
  if (context.unusable || !context.state.ready) {
    context.state.failed += 1;
    return;
  }
  const text = `${line}\n`;
  try {
    if (context.maxBytes > 0 && context.state.bytes > 0
      && context.state.bytes + byteLength(text) > context.maxBytes) rotate(context);
    context.io.append(context.path, text);
    context.state.bytes += byteLength(text);
    context.state.written += 1;
  } catch (error) {
    context.state.failed += 1;
    report(context, "unavailable", { stage: "append", message: messageOf(error) });
  }
}

/** One stat, tolerant of a layer that cannot answer one. */
function measure(context) {
  try {
    const size = context.io.size(context.path);
    return Number.isFinite(size) && size >= 0 ? size : 0;
  } catch {
    return 0;
  }
}

/** What this process knows about its own trail, for the status surface. */
function statusOf(context) {
  return {
    path: context.path,
    available: !context.unusable && context.state.ready,
    written: context.state.written,
    failed: context.state.failed,
    bytes: context.state.bytes,
    rotations: context.state.rotations,
    migrated: context.state.migrated,
    maxBytes: context.maxBytes,
    keepFiles: context.keepFiles,
  };
}

/** Tell the adapter about a rotation, a migration, or a failure — without recursion. */
function report(context, name, data) {
  if (context.eventDepth > 0) return;
  context.eventDepth += 1;
  try {
    context.onEvent(name, data);
  } catch {
    // The adapter's logging is already failing; a second failure adds nothing to report.
  } finally {
    context.eventDepth -= 1;
  }
}

/** The directory that holds a path. A path with no separator means the current directory. */
function parentOf(path) {
  const value = String(path);
  const slash = Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\"));
  return slash <= 0 ? "." : value.slice(0, slash);
}

/** A failure's text, bounded: a filesystem message can carry a whole path list. */
function messageOf(error) {
  const text = typeof error === "string" ? error : (error && error.message) || String(error);
  return String(text).slice(0, 200);
}
