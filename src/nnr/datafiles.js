/**
 * Trail io — the filesystem layer a data sink drives.
 *
 * The core may not import a builtin: a plugin loaded from a discovery directory has no
 * `node_modules`, and a hidden `node:fs` is the normal case rather than the exception
 * (docs/coding-discipline.md §3). Each adapter therefore probes for a filesystem its own
 * host exposes and hands the object here, so the *behaviour* of the trail — what "remove a
 * file that may not exist" means, how a large file is copied without loading it — is written
 * once for both hosts.
 *
 * Two details are load-bearing:
 *
 *   - `size` answers `null` for an absent file instead of throwing. A sink that asks for a
 *     size in a rotation decision must not have its control flow decided by an exception.
 *   - `appendFileContent` copies through file descriptors in fixed blocks. The older trails
 *     this copies reached 83 MB on one machine in 14 days, so a whole-file read is not a
 *     copy, it is a memory incident inside a permission gate.
 *
 * No imports.
 */

/** The block size of a content copy: 64 KiB, bounded regardless of the source's size. */
const COPY_BLOCK = 65536;

/** The operations `buildDataSink` requires, in the names it expects. */
const NEEDED = Object.freeze(["mkdirSync", "existsSync", "statSync", "appendFileSync", "renameSync"]);

/**
 * Build a trail io layer over a filesystem object, or `null` when it cannot serve one.
 *
 * @param {object | null} fs a Node-like filesystem module, as the adapter probed it
 * @returns {object | null} the io layer, or null when the host hides what the trail needs
 */
export function buildTrailIo(fs) {
  if (!fs || NEEDED.some((name) => typeof fs[name] !== "function")) return null;
  const canRemove = typeof fs.rmSync === "function" || typeof fs.unlinkSync === "function";
  const canCopy = typeof fs.openSync === "function" && typeof fs.readSync === "function"
    && typeof fs.writeSync === "function" && typeof fs.closeSync === "function";
  if (!canRemove || !canCopy) return null;

  return { mkdir, exists, size, remove, rename, append, appendFileContent };

  /** Create a directory and any missing parent. An existing one is not an error. */
  function mkdir(directory) {
    fs.mkdirSync(directory, { recursive: true });
  }

  /** Whether a path is there. */
  function exists(path) {
    return Boolean(fs.existsSync(path));
  }

  /** The size in bytes, or null when there is no file to size. */
  function size(path) {
    if (!fs.existsSync(path)) return null;
    const stat = fs.statSync(path);
    return typeof stat.size === "number" ? stat.size : null;
  }

  /** Delete a file, silently, when it is already gone. */
  function remove(path) {
    if (!fs.existsSync(path)) return;
    if (typeof fs.rmSync === "function") fs.rmSync(path, { force: true });
    else fs.unlinkSync(path);
  }

  /** Move a file over its destination, or do nothing when there is nothing to move. */
  function rename(from, to) {
    if (!fs.existsSync(from)) return;
    fs.renameSync(from, to);
  }

  /** Append text in one call. */
  function append(path, text) {
    fs.appendFileSync(path, text, "utf8");
  }

  /** Append the whole content of one file to another, block by block. */
  function appendFileContent(from, to) {
    copyContent(fs, from, to);
  }
}

/**
 * Append the whole content of one file to another, block by block.
 *
 * The source is removed only by the caller, and only after this returns, so a failure
 * part-way leaves the source intact and the destination with a partial copy — a gap the
 * operator can see and re-run, rather than a lost trail.
 */
function copyContent(fs, from, to) {
  const readFd = fs.openSync(from, "r");
  let writeFd = null;
  try {
    writeFd = fs.openSync(to, "a");
    const buffer = Buffer.alloc ? Buffer.alloc(COPY_BLOCK) : new Uint8Array(COPY_BLOCK);
    for (;;) {
      const got = fs.readSync(readFd, buffer, 0, COPY_BLOCK, null);
      if (!got) break;
      fs.writeSync(writeFd, buffer, 0, got);
    }
  } finally {
    try { fs.closeSync(readFd); } catch { /* already closed */ }
    if (writeFd !== null) {
      try { fs.closeSync(writeFd); } catch { /* already closed */ }
    }
  }
}
