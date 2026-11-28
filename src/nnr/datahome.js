/**
 * Data home — where the audit log lives, decided without looking at the code.
 *
 * The audit trail outlives every install, so its path must not be a property of the
 * installation. The first design derived it from `import.meta.url`, which put the log
 * inside the directory an uninstaller removes, and forced both scripts to move the log
 * out of the way and carry it back (docs/uninstall.md §1.1). A hand-deleted plugin
 * directory skipped the dance and took the trail with it. This module is the answer to
 * "where is the audit trail" that never consults the code's location (docs/telemetry.md §5).
 *
 * The rule is one function of three inputs:
 *
 *   1. `NNR_DATA_HOME`, when the operator set it;
 *   2. on Windows, `%LOCALAPPDATA%\notnativereviewer`;
 *   3. on anything else, `$XDG_DATA_HOME/notnativereviewer` or `~/.local/share/notnativereviewer`.
 *
 * Under it: `data/<host>/telemetry.jsonl` for the trail, one directory per live host so
 * no two processes ever append to one file, and `deletions.jsonl` at the home root for the
 * record of a purge. `data/` is under no installer's ownership: an install or an uninstall
 * that removes it is a defect, and `-PurgeData` is the only path that may (docs/uninstall.md §5).
 *
 * A home that cannot be resolved is reported, never guessed at. The caller then falls back
 * to the module directory and says so in the log, because a silently relocated audit trail
 * is the failure this module exists to end.
 *
 * No imports: it resolves paths from strings and runs in a host that hides every builtin
 * (docs/coding-discipline.md §3).
 */

/** The directory under the home that holds the trails. Never installer-owned. */
export const DATA_DIRECTORY = "data";

/** One trail. Rotation appends `.1`, `.2`, and so on. */
export const TELEMETRY_FILE = "telemetry.jsonl";

/** The home-root record of every deliberate deletion of a trail. */
export const DELETIONS_FILE = "deletions.jsonl";

/** The name for a host key that arrived unusable. */
export const UNKNOWN_HOST = "unknown-host";

/** A rotation is one file of this many bytes. */
export const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;

/** ... and this many rotated files are kept beside the live one. */
export const DEFAULT_KEEP_FILES = 8;

/** The longest accepted host key. A longer one is truncated after sanitising. */
const MAX_HOST_KEY = 48;

/** A host key is a lowercase name: a path segment, and nothing a path can hide in. */
const HOST_KEY = /^[a-z0-9][a-z0-9._-]*$/;

/**
 * Resolve the data home from the environment.
 *
 * The variables are read from a supplied object rather than `process.env`, so the rule is
 * testable and so a host that exposes no process still gets an answer or an honest failure.
 *
 * @param {{ NNR_DATA_HOME?: string, LOCALAPPDATA?: string, XDG_DATA_HOME?: string, HOME?: string }} env
 * @param {string} [platform] a platform name, as the host reports it
 * @returns {{ home: string, kind: string, missing: string }} `home` is empty when unresolved
 */
export function resolveDataHome(env, platform = "") {
  const source = env || {};
  const named = text(source.NNR_DATA_HOME);
  if (named !== "") return { home: named, kind: "env", missing: "" };

  if (/^win/i.test(String(platform))) {
    const local = text(source.LOCALAPPDATA);
    if (local !== "") return { home: joinUnder(local, "notnativereviewer"), kind: "localappdata", missing: "" };
    return { home: "", kind: "unresolved", missing: "LOCALAPPDATA is not set, and NNR_DATA_HOME is not set" };
  }

  const xdg = text(source.XDG_DATA_HOME);
  if (xdg !== "") return { home: joinUnder(xdg, "notnativereviewer"), kind: "xdg", missing: "" };
  const home = text(source.HOME);
  if (home !== "") return { home: joinUnder(joinUnder(home, ".local"), "share", "notnativereviewer"), kind: "home", missing: "" };
  return { home: "", kind: "unresolved", missing: "XDG_DATA_HOME and HOME are not set, and NNR_DATA_HOME is not set" };
}

/**
 * Resolve the home from a runtime scope, so an adapter does not read an environment twice.
 *
 * A host that exposes no `process` has no variables to consult, and the answer is the honest
 * one: unresolved, with the reason.
 *
 * @param {{ process?: { env?: Record<string, string>, platform?: string } }} [scope] normally `globalThis`
 * @returns {{ home: string, kind: string, missing: string }}
 */
export function resolveScopeDataHome(scope = {}) {
  const proc = scope.process || {};
  return resolveDataHome(proc.env || {}, String(proc.platform || ""));
}

/**
 * Turn whatever a host offered as its key into one safe directory name.
 *
 * The key arrives from a config row an operator can edit, so it is treated as untrusted
 * text: a value carrying a separator or a dot-dot would move the trail outside the home.
 * An unusable value becomes `unknown-host`, and the caller records the substitution.
 *
 * @param {string | undefined} raw
 * @returns {{ name: string, replaced: boolean, reason: string }}
 */
export function hostDirectoryName(raw) {
  const value = String(raw === undefined || raw === null ? "" : raw).trim().toLowerCase();
  if (value === "") return { name: UNKNOWN_HOST, replaced: true, reason: "no host key given" };
  if (!HOST_KEY.test(value)) {
    return { name: UNKNOWN_HOST, replaced: true, reason: `'${short(value)}' is not a lowercase path segment` };
  }
  return { name: value.slice(0, MAX_HOST_KEY), replaced: false, reason: "" };
}

/**
 * The trail for one host: `<home>/data/<host>/telemetry.jsonl`.
 *
 * @param {string} home
 * @param {string} hostKey already through hostDirectoryName
 * @returns {string} empty when there is no home
 */
export function telemetryPath(home, hostKey) {
  if (text(home) === "") return "";
  return joinUnder(home, DATA_DIRECTORY, hostDirectoryName(hostKey).name, TELEMETRY_FILE);
}

/**
 * The home-root file that records deliberate deletions.
 *
 * It sits outside `data/` on purpose: purging the trails must not be able to erase the
 * evidence that they were purged (docs/uninstall.md §5.1).
 *
 * @param {string} home
 * @returns {string} empty when there is no home
 */
export function deletionsPath(home) {
  if (text(home) === "") return "";
  return joinUnder(home, DELETIONS_FILE);
}

/**
 * Where the trail sat when it lived beside the code, and where the rescue left it.
 *
 * Both shapes are migration candidates: the module-directory file (the first design) and
 * the sibling file that `uninstall.ps1` moved a trail to before removing the plugin.
 *
 * @param {string} moduleDirectory the directory that holds the installed modules
 * @param {string} fileName the name the trail used there
 * @returns {readonly string[]}
 */
export function legacyTrailPaths(moduleDirectory, fileName) {
  const dir = text(moduleDirectory);
  if (dir === "" || text(fileName) === "") return [];
  const here = joinUnder(dir, fileName);
  const parent = parentDirectory(here);
  return parent === "" ? [here] : [here, joinUnder(parent, fileName)];
}

/**
 * The name of one rotated trail: `<path>.1` is the newest archive.
 *
 * @param {string} path
 * @param {number} index 1 or higher
 * @returns {string}
 */
export function rotationPath(path, index) {
  return `${path}.${Math.max(1, Math.trunc(index))}`;
}

/**
 * The rotation limits, with the operator's override applied.
 *
 * `0` bytes turns rotation off: the trail then grows without a ceiling, which is the
 * operator's choice, not the gate's. A limit that is not a number keeps the default.
 *
 * @param {{ maxBytes?: number, keepFiles?: number }} [override]
 * @returns {{ maxBytes: number, keepFiles: number, note: string }}
 */
export function rotationLimits(override = {}) {
  const note = [];
  const maxBytes = wholeNumber(override.maxBytes, DEFAULT_MAX_BYTES, "NNR_TELEMETRY_MAX_BYTES", note);
  const keepFiles = Math.max(1, wholeNumber(override.keepFiles, DEFAULT_KEEP_FILES, "NNR_TELEMETRY_KEEP_FILES", note));
  return { maxBytes, keepFiles, note: note.join("; ") };
}

/** Read a value that must be a non-negative whole number, or keep the default. */
function wholeNumber(raw, fallback, key, note) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const value = typeof raw === "number" ? raw : Number(String(raw).trim());
  if (!Number.isFinite(value) || value < 0 || Math.trunc(value) !== value) {
    note.push(`${key}: '${raw}' is not a whole number; using ${fallback}`);
    return fallback;
  }
  return Math.trunc(value);
}

/** Join path parts with the separator the first part already uses. */
function joinUnder(first, ...rest) {
  const base = String(first).replace(/[\\/]+$/, "");
  const separator = base.includes("\\") ? "\\" : "/";
  return [base, ...rest.map((part) => String(part).replace(/^[\\/]+|[\\/]+$/g, ""))].join(separator);
}

/** The directory that holds a path, or empty when the path has no directory. */
function parentDirectory(path) {
  const value = String(path);
  const slash = Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\"));
  return slash <= 0 ? "" : value.slice(0, slash);
}

/** A trimmed string, or empty for anything that is not one. */
function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

/** A host key is operator-visible in a log field: keep it short. */
function short(value) {
  return value.length <= 48 ? value : `${value.slice(0, 48)}...`;
}
