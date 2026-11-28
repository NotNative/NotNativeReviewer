/**
 * Payload — the file content that the reviewer sees for one call.
 *
 * A call carries a path, not content. The reviewer cannot read a file, so the gate reads
 * what the call names and shows it alongside the call (§4.1, D-013). A shell call names a
 * command, so the gate reads the files that the command runs, which reviews a script before
 * it executes (§5.1).
 *
 * Imports `bytes.js` and `script-refs.js`.
 */

import { byteLength, trimToBytes, budgetText } from "./bytes.js";
import { readCommandBase, readRemoteRunScriptPaths, readRunScriptPaths, readScriptPaths } from "./script-refs.js";

/**
 * Read the file content for this call, so the reviewer judges content and not a path
 * (§4.1, D-013). The excerpt shrinks before anything else (§6.4).
 *
 * A shell call carries a command, so its first target is the command text and not a file.
 * For that call the gate reads the files that the command names, so that a script is
 * reviewed before it runs (§5.1).
 */
export async function readPayloadExcerpt(input, event, targetPaths) {
  const payloadBytes = (input.options && input.options.payloadBytes) || 16384;
  if (targetPaths.length === 0) return "";

  const isShell = isShellAction(event && event.action);
  const command = String(targetPaths[0]);
  const base = isShell ? readCommandBase(command) : "";
  const all = isShell ? readScriptPaths(command) : [targetPaths[0]];
  // A value that the command uses as its own directory is not a file that it opens.
  const paths = all.filter((path) => !samePath(path, base));
  if (paths.length === 0) return isShell ? `command: ${command}` : "";

  const parts = [];
  const shown = [];
  for (const path of paths) {
    const read = await readNamedFile(input, path, base, payloadBytes);
    if (read.text === "") continue;
    shown.push(read.path);
    parts.push(isShell ? `### file: ${read.path}\n${read.text}` : read.text);
  }
  if (parts.length === 0) {
    // The gate could not read the file. Show the command, so the reviewer still sees what
    // will run rather than an empty section it cannot interpret. Say that the content is
    // absent, so the reviewer asks rather than assuming the call is unexplained.
    return isShell ? `command: ${command}\n(file content unavailable: the gate could not read ${paths.join(", ")})` : "";
  }
  // A run script whose content is not shown is a gap the reviewer must see, not a gap the
  // reviewer assumes away. The call still reaches review: see `unreadableScripts`.
  const gap = isShell ? missingScriptNote(command, base, shown) : "";
  return budgetText(`${parts.join("\n\n")}${gap}`, payloadBytes).text;
}

/**
 * The run scripts this call cannot be reviewed without (docs/how-it-works.md §5.1).
 *
 * A command that would run a script whose behaviour is unknown is not reviewable: the
 * reviewer would be judging an invocation, not a behaviour. Two states reach that point,
 * and both deny without a model, so "content unavailable" can never be approved by a drift
 * in judgement:
 *
 *   - the file exists, and the gate could not read its content;
 *   - the command runs the script on another host, and no local file holds its content.
 *
 * A path that is simply absent is not in that set. Nothing executes when the file is
 * absent, and this path reading is a reader, not a shell: a relative path resolved in the
 * wrong directory is absent to the gate and present to the command. Such a call reaches the
 * reviewer with its command text and the note in `readPayloadExcerpt` says what was sought.
 *
 * @returns {Promise<string[]>} one entry per unverifiable script, naming its state
 */
export async function unreadableScripts(input, event, targetPaths) {
  if (!isShellAction(event && event.action)) return [];
  const command = String(targetPaths[0] || "");
  if (command === "") return [];
  const base = readCommandBase(command);
  const remote = new Set(readRemoteRunScriptPaths(command));
  const scripts = readRunScriptPaths(command).filter((path) => !samePath(path, base) && !path.includes("*"));
  const unverifiable = [];
  for (const path of scripts) {
    const states = await readCandidateStates(input, path, base);
    const verdict = judgeRunScript(path, states, remote.has(path));
    if (verdict !== "") unverifiable.push(verdict);
  }
  return unverifiable;
}

/**
 * Whether one run script's behaviour is unknown, and why.
 *
 * @param {string} path the script the command runs
 * @param {readonly {exists: boolean, digest: string | null}[]} states one state per candidate path
 * @param {boolean} isRemote whether the command runs the script on another host
 * @returns {string} a reason for the caller to name, or an empty string when it is reviewable
 */
function judgeRunScript(path, states, isRemote) {
  if (states.some((state) => state.exists && state.digest !== null)) return "";
  if (isRemote) return `${path} (the command runs it on another host, and no local file holds its content)`;
  if (states.some((state) => state.exists)) return `${path} (the file exists, but its content could not be read)`;
  return "";
}

/** A line that names the run scripts whose content the reviewer was not given. */
function missingScriptNote(command, base, shown) {
  const missing = readRunScriptPaths(command)
    .filter((path) => !samePath(path, base))
    .filter((path) => !shown.some((readPath) => samePath(readPath, path)));
  if (missing.length === 0) return "";
  return `\n\n(file content unavailable: the gate could not read the script it runs: ${missing.join(", ")})`;
}

/**
 * The state of every path a named file can resolve to: the command's own directory first,
 * then the path as written. An empty string means the gate could not read the file, so a
 * read of a path that exists is reported as existing with no digest.
 */
async function readCandidateStates(input, path, base) {
  const states = [];
  for (const candidate of candidatePaths(path, base)) {
    const text = await readOneFile(input, candidate, 256);
    if (text !== "") {
      states.push({ exists: true, digest: "readable" });
      continue;
    }
    states.push(readFileState(input, candidate));
  }
  return states;
}

/** Ask the gate's file layer whether one path exists and can be digested. */
function readFileState(input, path) {
  try {
    const state = input.readFileDigest(path);
    if (!state || state.exists !== true) return { exists: false, digest: null };
    return { exists: true, digest: state.digest };
  } catch {
    return { exists: true, digest: null };
  }
}

/**
 * The command text of a shell call, or an empty string for another kind of call.
 * The command is the first target that the tool gate recorded.
 */
export function readShellCommand(event) {
  if (!isShellAction(event && event.action)) return "";
  const resources = event && event.resources;
  if (!Array.isArray(resources) || resources.length === 0) return "";
  return typeof resources[0] === "string" ? resources[0] : "";
}

/**
 * Whether an action is a shell command.
 *
 * This list is deliberately one name wider than `floor.js`'s `SHELL_TOOLS`, which decides
 * how a call is *classified*, and so must stay narrow: a name on it lets the floor read the
 * command grammar and pass a plain read through unreviewed. This list only decides whether
 * the gate reads the files the command runs, and a wider set can cost a call nothing — it
 * gains a script the reviewer is shown. `pwsh` is on the floor's list already, so leaving it
 * off this one sent `pwsh -File deploy.ps1` to review with the script unseen.
 */
export function isShellAction(action) {
  const name = String(action || "").toLowerCase();
  return name === "shell" || name === "bash" || name === "sh" || name === "pwsh";
}

/** Whether a named path is the command's own directory, compared loosely. */
function samePath(a, b) {
  if (!b) return false;
  const fold = (value) => String(value).replace(/[\\/]+/g, "/").replace(/\/+$/, "").toLowerCase();
  return fold(a) === fold(b);
}

/**
 * Read one path that a command names, trying the command's own directory first.
 *
 * `git -C /repo rm src/x.js` names `src/x.js` relative to `/repo`. Reading it relative to
 * the gate's directory would find nothing, and the reviewer would judge a deletion with no
 * sight of what it deletes (§5.1).
 *
 * @returns {{ path: string, text: string }} the path that was read, and its content
 */
async function readNamedFile(input, path, base, payloadBytes) {
  for (const candidate of candidatePaths(path, base)) {
    const text = await readOneFile(input, candidate, payloadBytes);
    if (text !== "") return { path: candidate, text };
  }
  return { path, text: "" };
}

/** The paths to try for one named file: the command's directory first, then as written. */
function candidatePaths(path, base) {
  if (base === "" || isAbsolutePath(path)) return [path];
  return [joinPath(base, path), path];
}

/** Whether a path already names its own root. */
function isAbsolutePath(path) {
  return path.startsWith("/") || /^[a-z]:[\\/]/i.test(path) || path.startsWith("\\\\");
}

/** Join a directory and a relative path, using one separator throughout. */
function joinPath(base, path) {
  const trimmed = base.replace(/[\\/]+$/, "");
  const relative = path.replace(/^[\\/]+/, "");
  const usesBackslash = trimmed.includes("\\") && !trimmed.includes("/");
  const joined = usesBackslash ? `${trimmed}\\${relative}` : `${trimmed}/${relative}`;
  // A file name with `/` in it reads the same either way on POSIX. On Windows one separator
  // avoids a path such as `C:\\repo/src/x.js`.
  return usesBackslash ? joined.replace(/\//g, "\\") : joined;
}

/** Read one file as an excerpt, or return an empty string when the gate cannot read it. */
async function readOneFile(input, path, payloadBytes) {
  try {
    const text = await input.readFileText(path);
    if (typeof text !== "string" || text === "") return "";
    return byteLength(text) <= payloadBytes ? text : trimToBytes(text, payloadBytes);
  } catch {
    return "";
  }
}
