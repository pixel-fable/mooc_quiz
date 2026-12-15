# ============================================================================
# DEPRECATED  --  do NOT use this script.
#
# The project already had a working CDP launcher before this file was written:
#     fix_cdp_cookies.ps1     kill Edge -> copy Cookies + Local State
#                             -> relaunch with --user-data-dir=D:\EdgeCDP\Data
#     make_cdp_profile.ps1    clone the whole Default profile (skips caches)
#
# This file duplicated that work with a DIFFERENT profile dir
# (<repo>\.edge-profile), which starts as an empty profile and is therefore
# never logged in -- exactly the failure seen at 14:00 today.
#
# Use fix_cdp_cookies.ps1 instead. This file is kept only as a record.
# ============================================================================
param(
    [int]$Port = 9222,
    [string]$ProfileDir = "",
    [string]$Url = "about:blank",
    [switch]$SyncProfile
)

Write-Output "WARNING: start_browser.ps1 is DEPRECATED. Use fix_cdp_cookies.ps1 instead."
Write-Output ""

# start_browser.ps1 -- launch Edge with a DevTools debugging port.
#
# WHY A SEPARATE PROFILE:
#   Edge 136+ refuses --remote-debugging-port when the DEFAULT user-data-dir
#   is used. Verified on Edge 159: the process starts but the port never
#   opens. So we always run the automation browser on its own profile
#   (<repo>\.edge-profile) and log in there once.
#
# WHY THIS IS A .ps1 AND NOT PART OF auto_quiz.mjs:
#   Launching Edge from a Node child process crashes it here
#   (exit 0x80000003 / STATUS_BREAKPOINT). Launching from PowerShell works.
#
# NOTE: keep this file ASCII-only. PowerShell 5.1 reads .ps1 as GBK;
#       non-ASCII text turns into mojibake and can swallow the rest of the file.
# NOTE: never name a variable $Profile or $args -- both are PowerShell
#       automatic variables and will either error out or be silently ignored.

$ErrorActionPreference = 'Stop'

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $ProfileDir) { $ProfileDir = Join-Path $here ".edge-profile" }

$edgeCandidates = @(
    "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    "C:\Program Files\Microsoft\Edge\Application\msedge.exe"
)
$edge = $edgeCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $edge) {
    Write-Output "ERROR: msedge.exe not found in the usual locations."
    exit 1
}

function Test-DebugPort {
    param([int]$P)
    try {
        $null = Invoke-WebRequest -Uri "http://127.0.0.1:$P/json/version" -UseBasicParsing -TimeoutSec 2
        return $true
    } catch {
        return $false
    }
}

if (Test-DebugPort $Port) {
    Write-Output "Port $Port is already open."
    Write-Output "Run: node auto_quiz.mjs --selftest"
    exit 0
}

if (-not (Test-Path $ProfileDir)) {
    New-Item -ItemType Directory -Path $ProfileDir -Force | Out-Null
}

# --- optional: import the login state from the everyday Edge profile ---
if ($SyncProfile) {
    $src = Join-Path $env:LOCALAPPDATA "Microsoft\Edge\User Data"
    if (-not (Test-Path $src)) {
        Write-Output "WARN: no Edge user data at $src -- skipping import."
    } else {
        $items = @(
            @{ From = "Local State";             To = "Local State" },
            @{ From = "Default\Preferences";     To = "Default\Preferences" },
            @{ From = "Default\Network\Cookies"; To = "Default\Network\Cookies" },
            @{ From = "Default\Cookies";         To = "Default\Cookies" },
            @{ From = "Default\Login Data";      To = "Default\Login Data" }
        )
        $copied = 0
        foreach ($it in $items) {
            $f = Join-Path $src $it.From
            $t = Join-Path $ProfileDir $it.To
            if (-not (Test-Path $f)) { continue }
            try {
                $dir = Split-Path -Parent $t
                if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
                Copy-Item -LiteralPath $f -Destination $t -Force
                $copied++
            } catch {
                Write-Output ("WARN: could not copy " + $it.From + ": " + $_.Exception.Message)
            }
        }

        $lsFrom = Join-Path $src "Default\Local Storage\leveldb"
        $lsTo = Join-Path $ProfileDir "Default\Local Storage\leveldb"
        if (Test-Path $lsFrom) {
            if (-not (Test-Path $lsTo)) { New-Item -ItemType Directory -Path $lsTo -Force | Out-Null }
            foreach ($f in (Get-ChildItem $lsFrom -File -ErrorAction SilentlyContinue)) {
                try {
                    Copy-Item -LiteralPath $f.FullName -Destination (Join-Path $lsTo $f.Name) -Force
                    $copied++
                } catch { }
            }
        }
        Write-Output "Profile import: $copied file(s) copied."
        Write-Output "If the site still asks you to log in, relaunch with -Url https://www.icourse163.org and sign in manually."
    }
}

# --- launch ---
$edgeArgs = @(
    "--remote-debugging-port=$Port",
    "--user-data-dir=$ProfileDir",
    "--no-first-run",
    "--no-default-browser-check",
    $Url
)
Write-Output "Launching Edge (port $Port, profile $ProfileDir) ..."
Start-Process -FilePath $edge -ArgumentList $edgeArgs | Out-Null

for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Milliseconds 500
    if (Test-DebugPort $Port) {
        $secs = [math]::Round($i * 0.5, 1)
        Write-Output "OK: debugging port $Port is up after ${secs}s."
        Write-Output ""
        Write-Output "Next:"
        Write-Output "  node auto_quiz.mjs --selftest      # verify the CDP chain"
        Write-Output "  node auto_quiz.mjs                 # dry run: fill only, no submit"
        Write-Output "  node auto_quiz.mjs --submit        # full auto, includes submit"
        exit 0
    }
}

Write-Output "ERROR: port $Port did not come up within 20s."
Write-Output "Possible causes:"
Write-Output "  1) Another Edge instance is holding this profile. Close it first."
Write-Output "  2) The port is taken. Try -Port 9333."
exit 1
