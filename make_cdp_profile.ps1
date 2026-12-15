# Create a CDP-capable Edge profile by copying the real profile (minus caches),
# then launch Edge with --remote-debugging-port using that copy.

$ErrorActionPreference = 'Stop'

$SRC_ROOT = Join-Path $env:LOCALAPPDATA 'Microsoft\Edge\User Data'
$DST_ROOT = 'D:\EdgeCDP\Data'
$EXE = 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'

Write-Output '1) stopping edge...'
taskkill /IM msedge.exe /F 2>&1 | Out-Null
Start-Sleep -Seconds 4

Write-Output '2) preparing destination...'
if (-not (Test-Path $DST_ROOT)) { New-Item -ItemType Directory -Path $DST_ROOT -Force | Out-Null }
$dstDefault = Join-Path $DST_ROOT 'Default'
if (-not (Test-Path $dstDefault)) { New-Item -ItemType Directory -Path $dstDefault -Force | Out-Null }

Write-Output '3) copying Local State...'
$ls = Join-Path $SRC_ROOT 'Local State'
if (Test-Path $ls) { Copy-Item $ls (Join-Path $DST_ROOT 'Local State') -Force }

Write-Output '4) copying profile (skipping caches)...'
$SKIP = @('Cache', 'Code Cache', 'GPUCache', 'DawnWebGPUCache', 'DawnGraphiteCache',
          'Service Worker', 'GrShaderCache', 'ShaderCache', 'component_crx_cache',
          'extensions_crx_cache', 'File System', 'blob_storage')
$SRC_DEFAULT = Join-Path $SRC_ROOT 'Default'
foreach ($d in Get-ChildItem $SRC_DEFAULT -Directory -ErrorAction SilentlyContinue) {
    if ($SKIP -contains $d.Name) { continue }
    $target = Join-Path $dstDefault $d.Name
    try {
        robocopy $d.FullName $target /E /NFL /NDL /NJH /NJS /NP /R:0 /W:0 | Out-Null
    } catch { }
}
foreach ($f in Get-ChildItem $SRC_DEFAULT -File -ErrorAction SilentlyContinue) {
    try { Copy-Item $f.FullName (Join-Path $dstDefault $f.Name) -Force } catch { }
}

$sz = (Get-ChildItem $dstDefault -Recurse -File -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum
Write-Output ('   copied: ' + [math]::Round($sz/1MB,1) + ' MB')

Write-Output '5) launching edge with remote debugging...'
$args = @(
    '--remote-debugging-port=9222',
    '--remote-allow-origins=*',
    ('--user-data-dir=' + $DST_ROOT),
    '--restore-last-session',
    '--no-first-run'
)
Start-Process $EXE -ArgumentList $args
Start-Sleep -Seconds 12

Write-Output '6) checking port...'
try {
    $r = Invoke-WebRequest 'http://127.0.0.1:9222/json/version' -TimeoutSec 6 -UseBasicParsing
    $v = $r.Content | ConvertFrom-Json
    Write-Output ('   CDP OK: ' + $v.Browser)
} catch {
    Write-Output ('   CDP FAILED: ' + $_.Exception.Message)
}
