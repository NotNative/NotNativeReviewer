# Telemetry

NotNativeReviewer writes a local log of what it does. The log is an audit trail: it lets the
operator see, after the fact, whether the gate ran, what it decided, and why.

**The log holds no content.** It holds steps, counts, short codes, digests, and durations.
It never holds the text of a prompt, a file, a tool result, or a model reply.

---

## 1. Why the log has no content

The log must be readable by an operator, and by anyone the operator sends it to, without
sharing the conversation. A log that holds prompt text is a log that leaks whatever the
user typed, which may include a credential or a private sentence.

The rule is enforced in code. Every value that the gate records passes through a sanitiser
that:

- keeps a number, a boolean, or a short string of 48 characters or fewer;
- replaces a longer string with its length and a short digest;
- reduces an array to a count, keeping the items only when there are 16 or fewer and each
  is a short string;
- reduces an object to a count of its keys.

A caller therefore cannot leak content by passing a message. The sanitiser catches it.

## 2. The record

One JSON object per line:

```json
{"seq":18,"ts":"2026-11-14T21:19:03.412Z","step":"floor.classified","ok":true,"v":1,"s":"0551b410","data":{"class":"egress","reason":"egress_tool","isEgress":true}}
```

| Field | Meaning |
| --- | --- |
| `seq` | A counter, so a reader can see a missing record |
| `ts` | The time |
| `step` | One value from the step list (§3) |
| `ok` | False when the step reports a failure |
| `v` | Format version; this document describes version 1 |
| `s` | A digest of the session identifier |
| `data` | The step's measurements, after the sanitiser |

The session identifier is digested, so a raw session ID does not travel into the log.
Records from one session share the same `s`, so the chain is still readable.

## 3. The steps

The step list is closed. A step outside the list is a defect and is recorded as
`ungoverned`.

| Step | When it is written |
| --- | --- |
| `setup` | The plugin's setup ran |
| `hook.registered` | One hook registration, with `registered` true or false |
| `ctx.dump` | One line of the host context setup inspected — what the host offers, and the shape of an event — so the surfaces a build can rely on are evidence rather than assumption |
| `prompt.admitted` | The prompt hook recorded a user input |
| `package.updated` | A user input was appended to the package |
| `package.snapshot` | A user input refreshed the fallback snapshot |
| `package.fallback` | The current package had no user record, so the snapshot answered |
| `state.restored` | Setup read the state file, or did not: `reason`, `sessions`, `reads`, `ageMinutes`, `ttlMinutes` |
| `data.home` | Setup stated where the audit trail is: `hostKey`, `hostReplaced`, `homeKind`, `trailFile`, `maxBytes`, `keepFiles`. `ok: false` when the home did not resolve or the trail could not be opened (§5.1) |
| `telemetry.migrated` | An older trail was continued into the data home: `from`, `into` (§5.3) |
| `telemetry.rotated` | The live file reached its size limit and moved to `.1` (§5.2) |
| `telemetry.unavailable` | The trail could not be written. `stage` is `mkdir`, `migrate` or `append`, with `message`. It never changes a decision (§5) |
| `telemetry.purged` | Trails were deleted: who, why, how many files, records and bytes (§5.4). The gate does not write this one — the uninstaller does, into `<data-home>/deletions.jsonl` |
| `delegation.observed` | A session's parent was learned, with whether the primary layer was captured |
| `context.observed` | The context hook saw the message list |
| `event.observed` | The event stream delivered an event |
| `evaluate.start` | A permission evaluation began |
| `floor.classified` | The call was classified |
| `projection.built` | The reviewer request was assembled. `rationale` says whether the agent's stated reason for this call was in it, with its `rationaleBytes` and whether it was `rationaleTrimmed` (docs/how-it-works.md §5) |
| `reviewer.called` | A reviewer call began |
| `reviewer.answered` | A reviewer call returned, timed out, or failed. A failure carries its cause in `message` and `message2` — the sanitiser caps a string at 48 characters, so a long cause arrives in two readable fields. On a host whose reviewer model is resolved per conversation, `evaluate.end` names the resolved `reviewerModel`, which distinguishes a live selection from the configured fallback. |
| `decision.validated` | A decision was parsed and validated |
| `decision.repaired` | The first attempt failed and a second was made |
| `decision.applied` | An effect was written to the host |
| `evaluate.end` | The evaluation finished |
| `fail.closed` | A failure path denied the call |
| `ledger.append` | A read-before-write check was recorded |
| `ungoverned` | A degradation, or a step outside the list |

## 4. Reading a chain

A denial that the reviewer made looks like this:

```
evaluate.start
floor.classified        class=egress
projection.built        packageItems=3 validAnchors=2
reviewer.called         deadlineMs=120000
reviewer.answered       replyBytes=210
decision.validated      outcome=deny_with_guidance confidence=0.8
decision.applied        effect=deny
evaluate.end
```

A package that lost its records falls back to the snapshot taken at the newest user input:

```
evaluate.start
floor.classified        class=consequential
projection.built        packageItems=9 validAnchors=1 packageSource=previous
package.fallback        used=previous
reviewer.called         deadlineMs=120000
decision.applied        effect=allow
evaluate.end
```

If neither the package nor its snapshot holds a user record, the chain ends at `fail.closed`
with `reason=package_unavailable`, and the deny asks the model for a clarification from the
user instead of a retry.

A read records what it saw, and passes:

```
evaluate.start
floor.classified        class=safe
ledger.append           check=read verdict=recorded
decision.applied        reason=floor_safe
evaluate.end
```

A denial that came from the read-before-write check looks like this:

```
evaluate.start
floor.classified        class=consequential
ledger.append           check=read_before_write verdict=unread
decision.applied        reason=write_unread
evaluate.end
```

The verdict is `unread` when the session never read the file, `stale` when the file changed
after the read, and `unnamed_target` when a file-changing call named no file at all.

A write records what it left, so a later edit needs no read. The check is `write`:

```
ledger.append           check=write verdict=recorded
```

A call that arrived twice is answered once, and the second arrival records `duplicate_call`:

```
evaluate.start
decision.applied        outcome=joined reason=duplicate_call
evaluate.end            reason=duplicate_call
```

`projection.built` records `hasLatestUser`, which says whether the selected package carried
a user record. A `false` there means the reviewer had no user input to judge against, which
happens only when the session holds no user-authored record; the gate then denies without a
reviewer call.

A denial that came from the catastrophe check has no reviewer records, because no model
was asked:

```
evaluate.start
floor.classified        class=consequential catastrophe=catastrophic_delete
decision.applied        reason=catastrophic_command
evaluate.end
```

The same shape covers a command that would run a script the gate cannot see — one that
exists but could not be read, or one the command runs on another host with no local copy. A
file the command only names is never in that set (docs/how-it-works.md §4.4 and §5.1):

```
evaluate.start
decision.applied        reason=script_unverifiable
evaluate.end
```

A degradation looks like this:

```
hook.registered         hook=session.prompt registered=false
```

That `false` is the visible ungoverned state for one hook. The gate did not crash, and the
operator can see that one of its inputs is missing.

## 5. Where the trail goes

One file per host, under a data home that belongs to no installer:

```
<data-home>/data/<host>/telemetry.jsonl
```

One JSON record on each line. The gate appends to it, so the file grows across restarts and
across reinstalls: the trail and the code that writes it are unrelated.

The trail deliberately does not live beside the gate's own modules. It did in the first
design, and that made the operator's only record of what the gate did a file an uninstall
could remove: the uninstaller had to move it out of the way before deleting the directory,
and the next install had to carry it back. Any path derived from where the code was
installed inherits that problem. The path is now a function of two things only — the data
home and the host — and never of the module's own location. `src/nnr/datahome.js` holds the
rule the gate applies; `nnr-datahome.ps1` and `nnr-datahome.sh` hold the same rule for
`install.ps1`, `uninstall.ps1`, `install.sh` and `uninstall.sh`, so no script can disagree
with the gate about what outlives an install.

Why a file and not the console: the host runs as `opencode serve --stdio`, where stdout is
the protocol channel. A record written with `console.log` would go into the wire, and it
would not appear in the host log. It would also risk corrupting the transport. The sink
therefore writes a file.

When the host provides no file writer, the sink falls back to `stderr` with the prefix
`[notnativereviewer] `. `stderr` carries no protocol data.

A sink failure does not change a decision. A logging failure must never turn an approval
into a denial, or a denial into an approval.

To read the newest records:

```sh
# Windows
Get-Content "$env:LOCALAPPDATA\notnativereviewer\data\opencode\telemetry.jsonl" -Tail 50
# POSIX
tail -n 50 "${NNR_DATA_HOME:-$HOME/.local/share/notnativereviewer}/data/opencode/telemetry.jsonl"
```

## 5.1 The data home

The home is the first of these that resolves. The operator's variable always wins, so a
relocated data home is one answer for the gate and for all four scripts.

| Order | Windows | POSIX |
| --- | --- | --- |
| 1 | `NNR_DATA_HOME` | `NNR_DATA_HOME` |
| 2 | `%LOCALAPPDATA%\notnativereviewer` | `$XDG_DATA_HOME/notnativereviewer` |
| 3 | — | `$HOME/.local/share/notnativereviewer` |

Nothing is guessed when none resolves. The setup record `data.home` says `ok: false` with
`homeKind: unresolved` and `homeMissing` naming the variables it looked for, and the records
themselves go to `stderr`. A trail in a made-up directory would look like an audit trail.

Under the home, `data/` holds the trails and nothing else belongs to the installer's
maintenance: `install` and `uninstall` never remove it (§5.4). The home also holds
`deletions.jsonl`, outside `data/` on purpose, because purging the trails must not be able
to erase the evidence that they were purged.

## 5.2 One file per host, and the cap

`<host>` is the key the host gives: `opencode` for the OpenCode plugin, and for a DeepSeek
Harness profile the `host` value in its attachment row — `dsh-<profile>` when the installer
wrote the row. The key goes through the same guard in the gate and in the scripts: trimmed,
lowercased, a first character in `[a-z0-9]`, the rest within `[a-z0-9._-]`, cut to 48
characters. Anything else becomes `unknown-host`, and the `data.home` record says
`hostReplaced: true`. The guard refuses rather than repairs: a script that tidied `..\evil`
into a safe-looking name would write a trail the gate would never open, splitting one host's
history across two directories.

Two live hosts must never append to one file, which is why the key is in the path at all.

The cap is by size, because one machine's trail reached 83 MB in 14 days and an unbounded
file is a file someone eventually deletes:

| Setting | Default | Meaning |
| --- | --- | --- |
| `NNR_TELEMETRY_MAX_BYTES` | 16777216 | the live file's size at which it rotates; `0` never rotates |
| `NNR_TELEMETRY_KEEP_FILES` | 8 | archives kept, named `telemetry.jsonl.1` … `.8` |

At the limit the live file is renamed to `.1`, each archive shifts up one, and the name past
the kept count is removed. The live file is renamed rather than copied, so a crash
part-way through a rotation leaves every line on disk in one file or the other. The
`telemetry.rotated` record names the file and the limits in force. A value that is not a
whole number keeps the default and says so in `data.home` as `limitNote`.

## 5.3 Adopting an older trail

A trail found where an older design wrote it is continued in the home, not replaced. The
candidates are the file beside the installed modules, and the sibling path an older
uninstaller moved it to. The content is appended — streamed, never read whole into memory —
and the source is removed only after the copy succeeds. One `telemetry.migrated` record per
adopted file names both paths, so the trail records its own move.

A candidate that cannot be adopted stays where it is and writes `telemetry.unavailable` with
`stage: migrate`. A visible gap in a trail is better than a quiet deletion from it.

## 5.4 Deleting a trail

An ordinary uninstall deletes nothing here: it adopts any older trail into the home, prints
the path it kept and how many records it holds, and says where to find it. The reload state
file is a different object — a cache of the user's own words, install-scoped — and an
uninstall does delete it, while an install carries it forward.

The only paths that delete trails are `uninstall.ps1 -PurgeData` and
`uninstall.sh --purge-data`. Both append one record to `<data-home>/deletions.jsonl`
*before* removing anything, so a purge that is interrupted still leaves the evidence that it
was attempted. The record carries the actor, the reason, and the counts and sizes of what
went:

```json
{"ts":"2026-11-28T06:17:24Z","step":"telemetry.purged","ok":true,"v":1,
 "data":{"actor":"uninstall.ps1 -PurgeData","reason":"operator purged the trails with the uninstaller",
         "files":2,"records":5,"bytes":54}}
```

No trail content is ever in that record, for the same reason no content is in the trail
(§1).

## 6. Every call is recorded

Every permission decision writes three records, whatever the outcome:

| Record | Meaning |
| --- | --- |
| `evaluate.start` | a call arrived, with its action, host effect and resource count |
| `decision.applied` | the outcome, the effect and the reason |
| `evaluate.end` | the effect and the duration |

A call that the floor passes without a model call still writes all three, with reason
`floor_safe`. Thus the file accounts for every tool call, not only the calls that reached
the reviewer.

## 7. What the log proves, and what it does not

The log proves that a step ran, and it records that step's measurements.

It does not prove content, because content is not there:

- a digest proves that a text did not change, not what the text said;
- a count proves how many records a lane held, not which ones;
- a duration proves how long a call took, not why the model answered as it did.

To read the content, read the conversation. The log and the conversation together give the
full account. Each alone does not.
