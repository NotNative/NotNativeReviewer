# shellcheck shell=sh
# The data home: one rule for where the audit trail lives, sourced by install.sh and
# uninstall.sh so the two cannot disagree about what outlives an install.
#
# The rule mirrors src/nnr/datahome.js, which the gate applies at run time:
#
#   1. $NNR_DATA_HOME, when set;
#   2. $XDG_DATA_HOME/notnativereviewer;
#   3. $HOME/.local/share/notnativereviewer.
#
# Under it, data/<host>/telemetry.jsonl holds one trail per host, and deletions.jsonl at the
# home root records every deliberate deletion of one. data/ belongs to no installer: an
# install or an uninstall that removes it is a defect. Only the uninstaller's --purge-data
# flag may, and it leaves a record first (docs/uninstall.md §5, docs/telemetry.md §5).
#
# This file is sourced; it runs nothing on its own. It needs `fail` from the sourcing script.

nnr_warn() {
    printf 'warning: %s\n' "$*" >&2
}

# Turn whatever a config row offered into one safe directory name for the audit trail.
#
# The rule is the gate's own (src/nnr/datahome.js, HOST_KEY): trimmed, lowercased, first
# character alphanumeric, the rest within [a-z0-9._-], cut to 48 characters — and anything
# else becomes unknown-host. It refuses rather than repairs on purpose: a script that tidied
# ../evil into a safe-looking name would write the trail into a directory the gate would
# never open, splitting one host's history across two places.
nnr_trail_host_key() {
    cleaned=$(printf '%s' "$1" | tr -d '\n\r' | tr '[:upper:]' '[:lower:]' \
        | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')
    case "$cleaned" in
        [a-z0-9]*) ;;
        *) printf 'unknown-host\n'; return 0 ;;
    esac
    # Anything the rule does not allow in a segment at all: refuse the whole value rather
    # than rewrite it, for the reason above.
    if [ -n "$(printf '%s' "$cleaned" | tr -d 'a-z0-9._-')" ]; then
        printf 'unknown-host\n'
        return 0
    fi
    printf '%s\n' "$cleaned" | cut -c1-48
}

# The data home: the operator's directory when they named one, and the platform's per-user
# data directory otherwise.
nnr_home() {
    if [ -n "${NNR_DATA_HOME:-}" ]; then
        printf '%s\n' "${NNR_DATA_HOME%/}"
        return 0
    fi
    if [ -n "${XDG_DATA_HOME:-}" ]; then
        printf '%s/notnativereviewer\n' "${XDG_DATA_HOME%/}"
        return 0
    fi
    if [ -n "${HOME:-}" ]; then
        printf '%s/.local/share/notnativereviewer\n' "${HOME%/}"
        return 0
    fi
    fail 'cannot resolve the data home: NNR_DATA_HOME, XDG_DATA_HOME and HOME are all unset'
}

# The directory holding every trail. No installer removes this.
nnr_trail_data_dir() {
    printf '%s/data\n' "$(nnr_home)"
}

# The audit trail of one host.
nnr_trail_path() {
    printf '%s/%s/telemetry.jsonl\n' "$(nnr_trail_data_dir)" "$(nnr_trail_host_key "$1")"
}

# Keep one text value inside one JSON string. The values here are script-controlled, but a
# path with a quote in it would otherwise corrupt a record the operator relies on.
nnr_json_text() {
    printf '%s' "$1" | tr -d '\r\n' | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'
}

# Adopt an older trail into the data home: nnr_adopt_trails <host> <candidate>...
#
# The first design kept the log beside the installed modules, and an older uninstaller moved
# it one level up before removing the plugin. Both shapes are appended into the host's trail
# and then removed, so the history continues in one file. The copy is streamed by the shell,
# not read into memory: one machine's trail reached 83 MB in 14 days, and a migration that
# loads a log into a variable is how an audit becomes an outage.
#
# A candidate that cannot be adopted is left in place and reported. A visible gap beats a
# quiet deletion.
nnr_adopt_trails() {
    host=$1
    shift
    target=$(nnr_trail_path "$host")
    for candidate in "$@"; do
        [ -n "$candidate" ] || continue
        [ -f "$candidate" ] || continue
        [ "$candidate" = "$target" ] && continue
        lines=$(wc -l < "$candidate" 2>/dev/null | tr -d ' ') || lines='?'
        if ! mkdir -p "$(dirname -- "$target")" 2>/dev/null; then
            nnr_warn "could not create the data home for $candidate; it stays where it is"
            continue
        fi
        if cat -- "$candidate" >>"$target" 2>/dev/null && rm -f -- "$candidate" 2>/dev/null; then
            printf '          audit trail adopted: %s record(s) from %s into %s\n' "$lines" "$candidate" "$target"
        else
            nnr_warn "could not adopt $candidate into $target; it stays where it is"
        fi
    done
}

# Append one record to the home-root list of deletions, before anything is deleted:
# nnr_write_trail_deletion <actor> <reason> <path>...
#
# It sits outside data/ on purpose: purging the trails must not be able to erase the evidence
# that they were purged. The record carries counts and sizes only, in the shape the gate's own
# records use (docs/telemetry.md §2), and never the trail's content. The destination path is
# the only thing written to stdout, so a caller can capture it.
nnr_write_trail_deletion() {
    actor=$1
    reason=$2
    shift 2
    files=0
    records=0
    bytes=0
    for path in "$@"; do
        [ -f "$path" ] || continue
        files=$((files + 1))
        bytes=$((bytes + $(wc -c < "$path" | tr -d ' ')))
        records=$((records + $(wc -l < "$path" | tr -d ' ')))
    done
    target="$(nnr_home)/deletions.jsonl"
    mkdir -p "$(dirname -- "$target")" || fail "cannot create the directory for $target"
    stamp=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    printf '{"ts":"%s","step":"telemetry.purged","ok":true,"v":1,"data":{"actor":"%s","reason":"%s","files":%s,"records":%s,"bytes":%s}}\n' \
        "$stamp" "$(nnr_json_text "$actor")" "$(nnr_json_text "$reason")" "$files" "$records" "$bytes" >>"$target" || \
        fail "cannot record the deletion in $target"
    printf '%s\n' "$target"
}
