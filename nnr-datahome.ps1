# The data home: one rule for where the audit trail lives, sourced by install.ps1 and
# uninstall.ps1 so the two cannot disagree about what outlives an install.
#
# The rule mirrors src/nnr/datahome.js, which the gate applies at run time:
#
#   1. $NNR_DATA_HOME, when set;
#   2. %LOCALAPPDATA%\notnativereviewer.
#
# Under it, `data\<host>\telemetry.jsonl` holds one trail per host, and `deletions.jsonl`
# at the home root records every deliberate deletion of one. `data\` belongs to no installer:
# an install or an uninstall that removes it is a defect. Only the uninstaller's -PurgeData
# flag may, and it leaves a record first (docs/uninstall.md §5, docs/telemetry.md §5).
#
# This file is dot-sourced; it runs nothing on its own.

# Turn whatever a config row offered into one safe directory name for the audit trail.
#
# The rule is the gate's own (src/nnr/datahome.js, HOST_KEY): trimmed, lowercased, first
# character alphanumeric, the rest within [a-z0-9._-], cut to 48 characters — and anything
# else becomes `unknown-host`. It refuses rather than repairs on purpose: a script that
# tidied `..\evil` into a safe-looking name would write the trail into a directory the gate
# would never open, splitting one host's history across two places.
function Get-TrailHostKey([string]$Name) {
    $clean = ([string]$Name).Trim().ToLowerInvariant()
    if ($clean -notmatch '^[a-z0-9][a-z0-9._-]*$') { return 'unknown-host' }
    return $clean.Substring(0, [Math]::Min($clean.Length, 48))
}

# The data home: the operator's directory when they named one, and the platform's per-user
# data directory otherwise.
function Get-NNRHome {
    if (-not [string]::IsNullOrWhiteSpace($env:NNR_DATA_HOME)) { return $env:NNR_DATA_HOME }
    $base = $env:LOCALAPPDATA
    if ([string]::IsNullOrWhiteSpace($base)) {
        Fail "cannot resolve the data home: LOCALAPPDATA is not set and NNR_DATA_HOME is not set"
    }
    return (Join-Path $base 'notnativereviewer')
}

# The directory holding every trail. No installer removes this.
function Get-TrailDataDir {
    return (Join-Path (Get-NNRHome) 'data')
}

# The audit trail of one host.
function Get-TrailPath([string]$HostKey) {
    return (Join-Path (Join-Path (Get-TrailDataDir) (Get-TrailHostKey $HostKey)) 'telemetry.jsonl')
}

# Append one record to the home-root list of deletions, before anything is deleted.
#
# It sits outside `data\` on purpose: purging the trails must not be able to erase the
# evidence that they were purged. The record carries counts and sizes only, in the same shape
# the gate's own records use (docs/telemetry.md §2), and never the trail's content.
function Write-TrailDeletion([string[]]$Paths, [string]$Actor, [string]$Reason) {
    $files = 0
    $records = 0
    $bytes = 0
    foreach ($path in $Paths) {
        if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { continue }
        $files += 1
        $bytes += (Get-Item -LiteralPath $path).Length
        $records += [int](Get-Content -LiteralPath $path | Measure-Object -Line).Lines
    }
    $target = Join-Path (Get-NNRHome) 'deletions.jsonl'
    New-Item -ItemType Directory -Path (Split-Path -Parent $target) -Force | Out-Null
    $stamp = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
    $record = '{"ts":"' + $stamp + '","step":"telemetry.purged","ok":true,"v":1,"data":{' `
        + '"actor":"' + (ConvertTo-TrailText $Actor) + '","reason":"' + (ConvertTo-TrailText $Reason) + '"' `
        + ',"files":' + $files + ',"records":' + $records + ',"bytes":' + $bytes + '}}'
    $writer = New-Object System.IO.StreamWriter($target, $true, (New-Object System.Text.UTF8Encoding($false)))
    try {
        $writer.WriteLine($record)
    } finally {
        $writer.Dispose()
    }
    return $target
}

# Keep one text value inside one JSON string. The values here are script-controlled, but a
# path with a quote in it would otherwise corrupt a record the operator relies on.
function ConvertTo-TrailText([string]$Value) {
    return ([string]$Value -replace '\\', '\\').Replace('"', '\"').Replace("`r", '').Replace("`n", '')
}

# Adopt an older trail into the data home.
#
# The first design kept the log beside the installed modules, and an older uninstaller moved
# it one level up before removing the plugin. Both shapes are copied line by line into the
# host's trail and then removed, so the history continues in one file. Lines are streamed:
# one machine's trail reached 83 MB in 14 days, and loading one into memory inside an
# installer is how a migration becomes an outage.
#
# A candidate that cannot be adopted is left in place and reported. A visible gap beats a
# quiet deletion.
function Move-TrailIntoDataHome([string[]]$Candidates, [string]$HostKey) {
    $target = Get-TrailPath $HostKey
    $adopted = 0
    foreach ($candidate in $Candidates) {
        if ([string]::IsNullOrWhiteSpace($candidate)) { continue }
        if (-not (Test-Path -LiteralPath $candidate -PathType Leaf)) { continue }
        if ([string]::Equals([System.IO.Path]::GetFullPath($candidate), [System.IO.Path]::GetFullPath($target),
            [StringComparison]::OrdinalIgnoreCase)) { continue }
        $lines = 0
        try {
            New-Item -ItemType Directory -Path (Split-Path -Parent $target) -Force | Out-Null
            $writer = New-Object System.IO.StreamWriter($target, $true, (New-Object System.Text.UTF8Encoding($false)))
            try {
                foreach ($line in (Get-Content -LiteralPath $candidate -Encoding UTF8)) {
                    $writer.WriteLine([string]$line)
                    $lines += 1
                }
            } finally {
                $writer.Dispose()
            }
            Remove-Item -LiteralPath $candidate -Force
            $adopted += 1
            Write-Host "          audit trail adopted: $lines record(s) from $candidate into $target"
        } catch {
            Write-Host "warning: could not adopt $candidate into $target ($lines record(s) copied so far): $($_.Exception.Message)" -ForegroundColor Yellow
        }
    }
    return $adopted
}

# Add a trail host to an existing DSH insert row, and change nothing else in it.
#
# The row belongs to the operator: a model they chose is left alone, and `host` is added
# after the model line at the same indent. A row that already names a host is returned
# unchanged, and so is one whose config block has no model line to place after — the caller
# reports that case rather than guessing where the line belongs.
function Add-TrailHostToRow([string]$Patch, [string]$Id, [string]$HostKey) {
    if ([string]::IsNullOrWhiteSpace($HostKey)) { return $Patch }
    $blockPattern = "(?ms)^[ \t]*-[ \t]+id:[ \t]*" + [regex]::Escape($Id) + "[ \t]*\r?\n(?:(?!^[ \t]*-[ \t]+id:).)*"
    $block = [System.Text.RegularExpressions.Regex]::Match($Patch, $blockPattern)
    if (-not $block.Success) { return $Patch }
    if ($block.Value -match '(?m)^[ \t]*host[ \t]*:') { return $Patch }
    if ($block.Value -notmatch '(?m)^[ \t]*model[ \t]*:') { return $Patch }

    $modelPattern = "(?m)^([ \t]*)(model[ \t]*:[^\r\n]*)(\r?\n)?"
    $model = [System.Text.RegularExpressions.Regex]::new($modelPattern).Match($block.Value)
    if (-not $model.Success) { return $Patch }
    # The row's own line ending is reused, so a patch file keeps the shape it had. A model
    # line that ends the block has no ending to reuse, and gets a newline of its own.
    $eol = $model.Groups[3].Value
    if ([string]::IsNullOrEmpty($eol)) { $eol = "`n" }
    $indent = $model.Groups[1].Value
    $updated = $block.Value.Substring(0, $model.Index) + $indent + $model.Groups[2].Value + $eol `
        + $indent + 'host: "' + $HostKey + '"' + $eol `
        + $block.Value.Substring($model.Index + $model.Length)
    return $Patch.Substring(0, $block.Index) + $updated + $Patch.Substring($block.Index + $block.Length)
}
