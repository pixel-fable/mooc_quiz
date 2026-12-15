# Copy only the cookie/session files from the real profile into the CDP profile,
# with Edge fully stopped, then relaunch with remote debugging.

$ErrorActionPreference = 'Continue'

$SRC = Join-Path $env:LOCALAPPDATA 'Microsoft\Edge\User Data\Default\Network'
$DST = 'D:\EdgeCDP\Data\Default\Network'
$SRC_LS = Join-Path $env:LOCALAPPDATA 'Microsoft\Edge\User Data\Local State'
$DST_LS = 'D:\EdgeCDP\Data\Local State'
$EXE = 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'

Write-Output '1) kill edge'
taskkill /IM msedge.exe /F 2>&1 | Out-Null
Start-Sleep -Seconds 5

$left = (Get-Process msedge -ErrorAction SilentlyContinue | Measure-Object).Count
Write-Output ('   remaining msedge processes: ' + $left)
if ($left -gt 0) {
    Get-Process msedge -ErrorAction SilentlyContinue | Stop-Process -Force
    Start-Sleep -Seconds 3
}

Write-Output '2) ensure dst dir'
if (-not (Test-Path $DST)) { New-Item -ItemType Directory -Path $DST -Force | Out-Null }

Write-Output '3) copy cookies db'
foreach ($name in @('Cookies', 'Cookies-journal', 'Cookies-wal', 'Cookies-shm')) {
    $s = Join-Path $SRC $name
    if (Test-Path $s) {
        try {
            Copy-Item $s (Join-Path $DST $name) -Force
            $sz = [math]::Round((Get-Item (Join-Path $DST $name)).Length / 1KB, 1)
            Write-Output ('   ' + $name + ' -> ' + $sz + ' KB')
        } catch {
            Write-Output ('   ' + $name + ' FAILED: ' + $_.Exception.Message)
        }
    }
}

Write-Output '4) copy Local State'
if (Test-Path $SRC_LS) {
    try {
        Copy-Item $SRC_LS $DST_LS -Force
        Write-Output '   ok'
    } catch { Write-Output ('   failed: ' + $_.Exception.Message) }
}

Write-Output '5) relaunch with CDP'
Start-Process $EXE -ArgumentList '--remote-debugging-port=9222', '--remote-allow-origins=*', '--user-data-dir=D:\EdgeCDP\Data', '--restore-last-session'
Start-Sleep -Seconds 12

try {
    $r = Invoke-WebRequest 'http://127.0.0.1:9222/json/version' -TimeoutSec 6 -UseBasicParsing
    Write-Output ('   CDP OK: ' + (($r.Content | ConvertFrom-Json).Browser))
} catch {
    Write-Output ('   CDP FAILED: ' + $_.Exception.Message)
}
