/**
 * Script references — which files a shell command runs, and which it only names.
 *
 * The gate reads a script before the call runs it (docs/how-it-works.md §5.1). To do that
 * it must know which named file the command runs. A command names many files it only lists,
 * counts, deletes, or reads as data, so one list cannot answer both questions:
 *
 *   - `readRunScriptPaths` answers "what will execute". These are the files the gate cannot
 *     be blind about, and the only ones a failure to read can deny a call for.
 *   - `readScriptPaths` answers "what files does the command name". The gate reads what it
 *     can of these and shows the content to the reviewer. Reading none of them never
 *     denies a call, because a file that is only named never executes.
 *
 * A file counts as run when the command names it as the operand of an interpreter
 * (`python report.py`), as the operand of `source`, or invokes it directly (`./deploy.sh`).
 * A command that runs its argument on another host (`ssh host 'powershell -File x.ps1'`)
 * names a run script too, inside its quoted argument.
 *
 * A data file — `.json`, `.yaml`, `.env`, `.ini`, `.sql` — is never a run script: nothing
 * executes it. The field count behind this rule is in the same document, §5.1.
 *
 * This is a reader, not a shell parser. It does not expand a variable, follow a pipe
 * operand, or resolve a path built at run time.
 *
 * Imports one sibling: `read-grammar.js`, which is pure and imports nothing.
 */

import { tokeniseCommand } from "./read-grammar.js";

/** Extensions whose content a shell can run. */
const RUN_EXTENSION = /\.(sh|bash|zsh|ksh|ps1|psm1|bat|cmd|py|rb|pl|php|js|mjs|cjs|ts)$/i;

/** Extensions whose content a shell reads as data. These are shown, never run. */
const DATA_EXTENSION = /\.(json|ya?ml|toml|env|ini|cfg|conf|sql|txt|md|csv)$/i;

/** Programs that run the file named as their operand. */
const INTERPRETERS = Object.freeze(new Set([
  "python", "python3", "python2", "py", "node", "nodejs", "bun", "deno", "tsx", "ts-node",
  "ruby", "rb", "perl", "php", "rscript", "bash", "sh", "dash", "ksh", "zsh",
  "pwsh", "powershell", "cmd", "cscript", "wscript", "source", ".",
]));

/** Programs that run their argument on another machine, where the gate cannot read it. */
const REMOTE_WRAPPERS = Object.freeze(new Set([
  "ssh", "sshpass", "plink", "psexec", "winrs", "winrm", "wsh",
]));

/** A token that ends one command and starts the next. */
const SEGMENT_BREAK = Object.freeze(new Set(["&&", "||", "|", "&", ";"]));

/**
 * The most files one command can have named for the gate to care about.
 *
 * One cap serves both lists on purpose: every script the gate may deny on is also a script
 * it tried to read, so a denial can never name a file the reviewer was never offered.
 */
const PATH_CAP = 3;

/**
 * The files this command runs, in the order they appear.
 *
 * @param {string} command the command text, as written
 * @returns {readonly string[]} paths to scripts the call would execute
 */
export function readRunScriptPaths(command) {
  return collectRunScriptRefs(command).map((ref) => ref.path);
}

/**
 * The files this command runs on another machine.
 *
 * A script named inside `ssh host '…'` runs where the gate cannot read it. The gate knows
 * a local copy holds the content only when it can read that copy; it never assumes one.
 *
 * @param {string} command the command text, as written
 * @returns {readonly string[]} paths to scripts the call runs elsewhere
 */
export function readRemoteRunScriptPaths(command) {
  return collectRunScriptRefs(command)
    .filter((ref) => ref.remote)
    .map((ref) => ref.path);
}

/**
 * The run scripts of a command, each marked with whether another host runs it.
 *
 * @param {string} command
 * @returns {readonly {path: string, remote: boolean}[]}
 */
function collectRunScriptRefs(command) {
  if (typeof command !== "string" || command === "") return [];
  const refs = [];
  for (const segment of splitSegments(tokeniseCommand(command))) {
    collectSegmentRunPaths(segment, refs);
  }
  return refs.slice(0, PATH_CAP);
}

/**
 * The files this command names, whether it runs them or not.
 *
 * The caller reads these for the reviewer. A wildcard names many files and no file, so the
 * caller drops a path that carries one.
 *
 * @param {string} command the command text, as written
 * @returns {readonly string[]} candidate paths, run scripts first
 */
export function readScriptPaths(command) {
  if (typeof command !== "string" || command === "") return [];
  const paths = [];
  const consider = (token) => {
    if (!isNamedFilePath(token) && !paths.includes(token)) return;
    paths.push(token);
  };
  // A run script is the file the reviewer most needs, so it is asked for first: a
  // compound command names more files than the cap allows, and the script must not be
  // the one left out.
  for (const path of readRunScriptPaths(command)) consider(path);
  for (const token of tokeniseCommand(command)) {
    consider(token);
    // A quoted compound command arrives as one token, and the file it names sits inside
    // it. The parts are candidates too; the whole token stays one, so a path with a
    // space in it survives.
    if (token.includes(" ")) for (const part of token.split(/\s+/)) consider(part);
  }
  return paths.slice(0, PATH_CAP);
}

/**
 * Whether a path names a file a shell can run.
 *
 * @param {string} path
 * @returns {boolean}
 */
export function isScriptPath(path) {
  return typeof path === "string" && (RUN_EXTENSION.test(path) || DATA_EXTENSION.test(path));
}

/**
 * Whether a path names a file that only runs: a data extension is never a run script.
 *
 * @param {string} path
 * @returns {boolean}
 */
export function isRunScriptPath(path) {
  return typeof path === "string" && RUN_EXTENSION.test(path) && !isRemoteSpec(path);
}

/**
 * The directory a shell command runs in, when the command states one.
 *
 * A command such as `git -C /repo rm -q src/x.js` names `src/x.js` relative to `/repo`,
 * not relative to the gate's own directory; reading the wrong file leaves the reviewer
 * with the command text alone (docs/how-it-works.md §5.1). The forms read are an
 * explicit `-C <dir>`, a `cd <dir>` or `Set-Location <dir>`, and `--prefix=<dir>`. A
 * directory built at run time is not found, and the caller then reads the path as written.
 *
 * @param {string} command
 * @returns {string} the directory as written, or an empty string
 */
export function readCommandBase(command) {
  if (typeof command !== "string" || command.length === 0) return "";
  const tokens = tokeniseCommand(command);
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    const lower = token.toLowerCase();
    if ((lower === "-c" || lower === "--prefix") && i + 1 < tokens.length) {
      const value = tokens[i + 1];
      if (looksLikeDirectory(value)) return value;
    }
    if (lower.startsWith("--prefix=")) {
      const value = token.slice("--prefix=".length);
      if (looksLikeDirectory(value)) return value;
    }
    if (lower === "cd" || lower === "set-location" || lower === "push-location") {
      const value = tokens[i + 1];
      if (value && looksLikeDirectory(value)) return value;
    }
  }
  return "";
}

/**
 * Split a tokenised command into the stages that each run one program.
 *
 * `tokeniseCommand` keeps an operator as its own token, or leaves it on the end of the
 * token before it, so both shapes are breaks.
 *
 * @returns {readonly string[]}
 */
function splitSegments(tokens) {
  const segments = [];
  let current = [];
  for (const token of tokens) {
    const bare = token.replace(/[;&|]+$/, "");
    if (SEGMENT_BREAK.has(token) || (current.length > 0 && token !== bare)) {
      if (current.length > 0) segments.push(current);
      current = [];
      continue;
    }
    if (bare !== "") current.push(bare);
  }
  if (current.length > 0) segments.push(current);
  return segments;
}

/**
 * The flags whose operand is code or a module name rather than a file. A run script is
 * still taken from such an operand when the operand is one bare script name, because
 * `bash -c deploy.sh` runs that script and nothing else.
 */
const INLINE_OPERAND = Object.freeze(new Set(["-c", "-e", "-m", "--command", "--eval", "-import", "-command"]));

/** Collect the scripts one stage runs: its own program's operand, or its own name. */
function collectSegmentRunPaths(segment, refs) {
  const program = readProgramName(segment[0] || "");
  const runsOperand = INTERPRETERS.has(program) || REMOTE_WRAPPERS.has(program);
  const wrapsRemote = REMOTE_WRAPPERS.has(program);
  let inlineOperand = false;
  for (let i = 0; i < segment.length; i += 1) {
    const token = segment[i];
    if (i === 0) {
      addRunPath(token, refs, false);
      continue;
    }
    if (INLINE_OPERAND.has(token.toLowerCase())) inlineOperand = true;
    else if (runsOperand) addRunPath(token, refs, wrapsRemote);
    if (!runsOperand) continue;
    if (inlineOperand && !isBareScriptName(token)) continue;
    // A remote wrapper carries the command for the other host as one quoted argument.
    // The script it runs sits inside that argument.
    if (wrapsRemote && token.includes(" ")) {
      for (const part of token.split(/\s+/)) addRunPath(part, refs, true);
    }
    inlineOperand = false;
  }
}

/** Add a token that names a script this stage runs. */
function addRunPath(token, refs, isRemote) {
  if (!isRunScriptPath(token) || refs.some((ref) => ref.path === token)) return;
  refs.push({ path: token, remote: isRemote });
}

/** Whether a token is one script name, with no shell text around it. */
function isBareScriptName(token) {
  return !/\s/.test(token) && RUN_EXTENSION.test(token);
}

/** The program a stage names, without its directory, its quotes, or a `.exe`. */
function readProgramName(token) {
  const bare = String(token).split(/[\\/]/).pop() || "";
  return bare.toLowerCase().replace(/\.(exe|com)$/i, "").replace(/[;&|]+$/, "");
}

/** Whether a token names a file the command mentions. */
function isNamedFilePath(token) {
  if (typeof token !== "string" || token === "") return false;
  if (token.startsWith("-") || token.startsWith("$")) return false;
  if (token.includes("=")) return false;
  return token.includes("/") || token.includes("\\") || isScriptPath(token);
}

/**
 * Whether a token names a file on another machine.
 *
 * A remote spec (`host:/srv/x.sh`, `user@host:/srv/x.sh`) names a file the gate cannot
 * read, so it is never a run path here: a command that only sends a file is judged on the
 * command text. A Windows drive is one colon, so `C:/x.ps1` is a local path.
 */
function isRemoteSpec(token) {
  if (/^[a-z]:[\\/]/i.test(token)) return false;
  if (/^[\w.-]+@[\w.-]*:/.test(token)) return true;
  const colons = (token.match(/:/g) || []).length;
  if (colons === 0) return false;
  if (colons > 1) return true;
  return /^[a-z0-9_.-]+:\/\//i.test(token) === false && /^[a-z0-9_.-]+:/i.test(token);
}

/**
 * Whether a token names a directory rather than a shell operator or a flag.
 *
 * `cd ..` and `cd ~` are directories. `cd &&` is not: the tokeniser keeps the operator as
 * its own token, and joining a path onto `&&` would produce a path that does not exist.
 */
function looksLikeDirectory(token) {
  if (typeof token !== "string" || token === "") return false;
  if (token.startsWith("-")) return false;
  if (token === "&&" || token === "||" || token === ";" || token === "|") return false;
  return token.includes("/") || token.includes("\\") || token === ".." || token === "." || token.startsWith("~") || /^[a-z]:$/i.test(token);
}
