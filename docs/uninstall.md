# Uninstall NotNativeReviewer

The uninstaller removes the plugin directory from the OpenCode config directory. After the
next OpenCode start, the gate is gone.

---

## 1. Uninstall

Run the script for your platform from the repository root.

**Windows, PowerShell:**

```powershell
./uninstall.ps1
```

**macOS and Linux:**

```sh
./uninstall.sh
```

### 1.1 What the script does

1. It reads the plugin name from `hosts/opencode/plugin/package.json` in this repository.
2. It resolves the config directory the same way the installer does (§2), and appends
   `plugins/<name>/`.
3. It checks that the directory holds a `package.json` with that same name.
4. It settles the audit trail. A trail written by an older design — beside the installed
   modules, or at `<config-dir>/plugins/notnativereviewer-telemetry.jsonl`, where an older
   uninstaller moved it — is adopted into `<data-home>/data/opencode/telemetry.jsonl`.
   The script then prints the trail it kept and how many records it holds. It deletes
   nothing here (§5).
5. It removes the directory and reports the path.

The ownership check is what makes the script safe. The script removes a directory only
when that directory says, in its own `package.json`, that it is NotNativeReviewer. A directory
with another name, or with no manifest, is left alone and the script stops.

Pass `-PurgeData` (`--purge-data` on POSIX) to delete the trails too. That is the only path
that deletes them, and it records the deletion first (§5). It works on its own, too: run it
after the plugin is already gone, and the trails are removed without anything to uninstall.

### 1.2 The DeepSeek Harness

The Windows uninstaller currently detaches OpenCode only. To remove the DeepSeek
Harness attachment, remove two things from each profile under `~/.dsh/profiles/`:

1. the `notnativereviewer` insert row in the profile's `cordis.patch.yml`;
2. the `notnativereviewer` link under the profile's `node_modules`.

The staged package in the central install home (`%LOCALAPPDATA%\notnativereviewer\`) can
stay: it is a package, and a later install replaces it. The audit trails are under
`%LOCALAPPDATA%\notnativereviewer\data\` and belong to you, not to the install; removing
that directory by hand is what `-PurgeData` exists to do instead (§5). Automating the
harness removal is the uninstaller's next step.

### 1.3 What the script does not do

- It does not remove the config directory itself.
- It does not edit `opencode.json` or any other config file.
- It does not remove another plugin.
- It does not start or stop OpenCode or OpenChamber.
- It does not touch `<data-home>/data/`, where every audit trail lives (§5).

## 2. Which directory it removes

The script resolves the same path the installer used:

1. `OPENCODE_CONFIG_DIR`, when it is set and not empty.
2. `$XDG_CONFIG_HOME/opencode`, when `XDG_CONFIG_HOME` is set and not empty.
3. `~/.config/opencode`.

The directory removed is `<global-config-dir>/plugins/notnativereviewer/`.

### 2.1 Uninstall from a chosen directory

If you installed with `-Target` or `--target`, uninstall with the same option:

```powershell
./uninstall.ps1 -Target D:\configs\opencode
```

```sh
./uninstall.sh --target /opt/configs/opencode
```

## 3. Restart OpenCode

OpenCode loads a plugin when it starts. The plugin is gone after the next OpenCode start.

## 4. After uninstall: the ungoverned state

With the plugin removed, OpenCode starts without a gate. Every tool call runs with the
permission decision that the OpenCode configuration made, and nothing reviews it against
the user's request.

That absence is not a bug. It is the **ungoverned state**, and it is the honest description
of a host with no gate. The product states it plainly rather than pretending a missing
reviewer means a safe call.

## 5. What the script leaves behind

| Item | State |
| --- | --- |
| The config directory | Present, unchanged |
| Every config file in it | Present, unchanged |
| Other plugins under `plugins/` | Present, unchanged |
| The `plugins/notnativereviewer/` directory | Removed |
| Conversation history | Unchanged; the gate never wrote to it |
| The audit trail (`<data-home>/data/<host>/telemetry.jsonl`) | Kept. An older trail is adopted into it first, so history continues in one file |
| `<data-home>/deletions.jsonl` | Kept, and appended to when you pass `-PurgeData` |
| The staged package in the install home | Kept; it is a package, and a later install replaces it |
| The reload state (`notnativereviewer-state.json`) | Deleted; it holds the user's own words, not an audit record |

The trail is the operator's record, not the plugin's property, so no install and no ordinary
uninstall deletes it. It sits in the data home, outside every directory either script
removes, which is why no rescue step is needed any more: an older design kept it beside the
modules and had to move it out of the way first (docs/telemetry.md §5). To remove the
trails, pass `-PurgeData`: the script records what it is about to delete in
`<data-home>/deletions.jsonl` — the files, their record counts and their sizes — and then
removes `<data-home>/data/`. A purge of a machine you still audit leaves the evidence that
you audited it.

The reload state is the opposite case. An install carries it forward so a test cycle does
not lose the user's authority, but an uninstall deletes it: the file is a cache of what the
user said, and removing the gate should not leave that copy on disk. A reinstall after an
uninstall therefore starts cold, and the next call denies until the user speaks. The file is
kept until that next input, not for a fixed period, so an uninstall and reinstall inside
minutes is the cold start the user actually chose.

## 6. Reinstall

To restore the gate, run the installer again. See [install.md](install.md).

## 7. If the script stops

The script stops with an error rather than guess. Common causes:

| Message | Cause | Action |
| --- | --- | --- |
| `cannot read the plugin name` | `hosts/opencode/plugin/package.json` is missing or has no `name` | Run the script from the repository root |
| `has name '...', expected '...'` | The directory is not NotNativeReviewer | Check the path; the script did not touch the directory |
| `is missing; not removing` | The directory holds no `package.json` | Inspect the directory before you remove it by hand |
| `exists but is not a directory` | A file has the plugin's name | Inspect the path |
| `nothing to do` | The plugin is not installed | No action needed; the exit status is 0 |

In every case the script exits with status 1 for an error and 0 for success or
nothing-to-do. Check the status when you script around it.
