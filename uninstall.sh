#!/bin/sh
# Remove NotNativeReviewer from the OpenCode plugin discovery directory.
#
# Removes <global-config-dir>/plugins/<name>/, where <name> is read from this repository's
# plugin/package.json. The repository is the single source of the name, so install and
# uninstall cannot disagree about the directory.
#
# The global config directory is resolved in this order
# (docs/install.md, section 2):
#
#   1. OPENCODE_CONFIG_DIR, when set and not empty.
#   2. $XDG_CONFIG_HOME/opencode, when XDG_CONFIG_HOME is set and not empty.
#   3. ~/.config/opencode
#
# The script removes the directory only when its package.json has the same name, so it
# never removes an unrelated directory.
#
# After uninstall, OpenCode starts without the plugin. The gate is then absent: the
# ungoverned state (docs/uninstall.md, section 4).
#
# Usage: ./uninstall.sh [--target <path>] [--purge-data]
#   --target <path>  remove <path>/plugins/<name>/ instead of the plugin directory under
#                    the resolved global config directory.
#   --purge-data     also delete the audit trails under the data home. Off by default, and
#                    the only path that deletes them: an ordinary uninstall leaves every
#                    trail standing and says where each one is. A purge first appends one
#                    record to <data-home>/deletions.jsonl naming the files, their record
#                    counts and their sizes, so the trail records its own deletion.
#
# Exit status: 0 on success, 1 on failure.

set -eu

REPO_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)

# The data home rule, shared with install.sh: where the audit trail lives, and what may
# delete it (docs/telemetry.md §5).
. "$REPO_ROOT/nnr-datahome.sh"

# Delete every audit trail, because the operator named the flag that does it.
#
# The record of the deletion goes first: a purge that is interrupted, or that fails part-way,
# still leaves the evidence that it was attempted. `data/` is the only thing removed — the
# packages above it are an install's to replace, and the home root holds the record.
purge_trails() {
    data_dir=$(nnr_trail_data_dir)
    # The trail files become the function's own positional parameters, quoted one per word:
    # a host key is a safe name, but the path above it is the operator's, and it may contain
    # a space.
    set --
    if [ -d "$data_dir" ]; then
        while IFS= read -r one; do
            [ -n "$one" ] || continue
            set -- "$@" "$one"
        done <<TRAILS
$(find "$data_dir" -type f -name '*.jsonl' 2>/dev/null)
TRAILS
    fi
    if [ "$#" -gt 0 ]; then
        deletion=$(nnr_write_trail_deletion 'uninstall.sh --purge-data' 'operator purged the trails with the uninstaller' "$@")
        printf '          recorded the deletion of %s trail file(s) in %s\n' "$#" "$deletion"
    fi
    if [ -e "$data_dir" ]; then
        rm -rf "$data_dir" || fail "cannot purge $data_dir"
        printf '          purged %s\n' "$data_dir"
    else
        printf '          nothing to purge: %s does not exist\n' "$data_dir"
    fi
}

fail() {
    printf 'error: %s\n' "$1" >&2
    exit 1
}

# Print one string field from a JSON manifest, whether the manifest is pretty-printed or
# written on one line. Leading text on the line (such as an opening brace) is allowed.
manifest_field() {
    tr '{}' '\n\n' < "$1" | tr ',' '\n' \
        | sed -n "s/.*\"$2\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*\$/\1/p" | head -n 1
}

# Read the plugin name from the repository's hosts/opencode/plugin/package.json. The repository is the
# single source of the name: install and uninstall read the same field, so the plugin
# directory is derived from the repository and not from a second hardcoded copy.
read_repo_plugin_name() {
    repo_manifest="$REPO_ROOT/hosts/opencode/plugin/package.json"
    [ -f "$repo_manifest" ] || fail "cannot read the plugin name: $repo_manifest is missing (run this script from the repository root)"
    name=$(manifest_field "$repo_manifest" name)
    [ -n "$name" ] || fail "cannot read the plugin name: $repo_manifest has no 'name' field"
    printf '%s' "$name"
}

usage() {
    printf 'usage: %s [--target <path>] [--purge-data]\n' "$0" >&2
    exit 1
}

# Print the value with leading and trailing whitespace removed.
trim() {
    printf '%s' "$1" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//'
}

# Print the absolute form of $1. Relative input resolves against the current directory.
resolve_dir() {
    value=$(trim "$1")
    origin=$2

    case "$value" in
        '~')
            [ -n "${HOME:-}" ] || fail "cannot resolve '~' in $origin: HOME is not set"
            value=$HOME
            ;;
        '~/'*)
            [ -n "${HOME:-}" ] || fail "cannot resolve '~' in $origin: HOME is not set"
            value=$HOME/${value#'~/'}
            ;;
    esac

    case "$value" in
        /*) ;;
        *) value="$(pwd)/$value" ;;
    esac

    printf '%s' "$value"
}

# Print the non-empty value of the named environment variable, or nothing.
non_empty_env() {
    raw=$(printenv "$1" 2>/dev/null || true)
    trimmed=$(trim "$raw")
    [ -n "$trimmed" ] && printf '%s' "$raw"
    return 0
}

TARGET=''
PURGE_DATA=0
while [ $# -gt 0 ]; do
    case "$1" in
        --target)
            [ $# -ge 2 ] || usage
            TARGET=$2
            shift 2
            ;;
        --target=*)
            TARGET=${1#--target=}
            shift
            ;;
        --purge-data)
            PURGE_DATA=1
            shift
            ;;
        *)
            usage
            ;;
    esac
done

# --- Step 1: find the target -------------------------------------------------

PLUGIN_NAME=$(read_repo_plugin_name)

printf 'NotNativeReviewer uninstaller\n\n'
printf 'plugin name      : %s   (from hosts/opencode/plugin/package.json)\n\n' "$PLUGIN_NAME"

if [ -n "$TARGET" ]; then
    config_dir=$(resolve_dir "$TARGET" '--target')
    origin='--target'
else
    config_env=$(non_empty_env OPENCODE_CONFIG_DIR)
    if [ -n "$config_env" ]; then
        config_dir=$(resolve_dir "$config_env" 'OPENCODE_CONFIG_DIR')
        origin='OPENCODE_CONFIG_DIR'
    else
        xdg_env=$(non_empty_env XDG_CONFIG_HOME)
        if [ -n "$xdg_env" ]; then
            base=$(resolve_dir "$xdg_env" 'XDG_CONFIG_HOME')
            config_dir="$base/opencode"
            origin='XDG_CONFIG_HOME'
        else
            [ -n "${HOME:-}" ] || fail 'cannot resolve the default location: HOME is not set'
            config_dir="$HOME/.config/opencode"
            origin='default'
        fi
    fi
fi

plugin_dir="$config_dir/plugins/$PLUGIN_NAME"

printf 'config directory : %s   (from %s)\n' "$config_dir" "$origin"
printf 'plugin directory : %s\n\n' "$plugin_dir"

# --- Step 2: check ownership -------------------------------------------------

if [ ! -e "$plugin_dir" ]; then
    printf 'nothing to do: %s does not exist\n' "$plugin_dir"
    if [ "$PURGE_DATA" -eq 1 ]; then
        # The plugin is gone and the trails are the thing left to remove. An ordinary run
        # ends here, and the closing message of every uninstall points at this flag, so it
        # has to work in exactly this case or the script sends the operator nowhere.
        printf '\n'
        purge_trails
    fi
    exit 0
fi

[ -d "$plugin_dir" ] || fail "$plugin_dir exists but is not a directory; not removing it"

manifest="$plugin_dir/package.json"
[ -f "$manifest" ] || fail "$manifest is missing; not removing $plugin_dir"

# Read the package name from the manifest with the same reader the repository name came
# from, so the ownership check and the directory name agree.
owner_name=$(manifest_field "$manifest" name)
[ "$owner_name" = "$PLUGIN_NAME" ] || fail "$manifest has name '$owner_name', expected '$PLUGIN_NAME'; not removing $plugin_dir"
printf 'step 2/4  ownership checked: name is %s\n' "$PLUGIN_NAME"

# --- Step 3: settle the audit trail -------------------------------------------
# The trail is the operator's only record of what the gate did, and it lives in the data
# home, outside the directory removed below. An ordinary uninstall therefore deletes no
# trail here. It adopts an older one into the home — the first design kept the log beside the
# installed modules, and an older uninstaller moved it beside the plugin directory — and then
# reports where the trail stands. Only --purge-data removes anything, and that leaves a record.

nnr_adopt_trails opencode \
    "$plugin_dir/nnr/$PLUGIN_NAME-telemetry.jsonl" \
    "$plugin_dir/$PLUGIN_NAME-telemetry.jsonl" \
    "$(dirname -- "$plugin_dir")/$PLUGIN_NAME-telemetry.jsonl"

trail_file=$(nnr_trail_path opencode)
if [ -f "$trail_file" ]; then
    printf 'step 3/4  audit trail kept: %s (%s record(s))\n' "$trail_file" "$(wc -l < "$trail_file" | tr -d ' ')"
else
    printf 'step 3/4  no trail for this host under %s\n' "$(nnr_trail_data_dir)"
fi

# The reload state is a cache of the user's own words, not an audit record. Removing the
# gate must not leave that copy behind, so it is deleted here. An install carries it
# forward; only an uninstall drops it.
state_path="$plugin_dir/$PLUGIN_NAME-state.json"
if [ -f "$state_path" ]; then
    rm -f "$state_path" || fail "cannot remove the reload state $state_path"
    printf '          removed the reload state: %s\n' "$(basename -- "$state_path")"
fi

# --- Step 4: remove ----------------------------------------------------------
# The trails go first when the operator asked for a purge, and the record of the deletion is
# written before the files are: a purge that is interrupted still leaves the evidence that it
# was attempted. The data home is never removed by an ordinary uninstall.

if [ "$PURGE_DATA" -eq 1 ]; then
    purge_trails
fi

rm -rf "$plugin_dir" || fail "cannot remove $plugin_dir"
[ -e "$plugin_dir" ] && fail "removal failed: $plugin_dir still exists"

printf 'step 4/4  removed %s\n\n' "$plugin_dir"
printf 'Next step: restart OpenCode. The plugin is gone after the next start, and the\n'
printf 'gate is absent (the ungoverned state).\n'
if [ "$PURGE_DATA" -ne 1 ]; then
    printf '\n'
    printf 'The audit trail was not touched: %s holds every trail this product wrote, and a\n' "$(nnr_trail_data_dir)"
    printf 'later install continues the same file. To remove them, run this script again\n'
    printf 'with --purge-data.\n'
fi
exit 0
