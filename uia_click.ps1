# UIA 精确定位点击：按元素名字拿到屏幕坐标，用真实鼠标点击
param(
    [string]$Name = '测验',
    [int]$MinY = 0,
    [int]$MaxY = 900,
    [switch]$ListOnly
)

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$code = @'
using System;
using System.Runtime.InteropServices;
public class M1 {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, int d, IntPtr e);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
}
'@
if (-not ('M1' -as [type])) { Add-Type -TypeDefinition $code }

$p = Get-Process msedge | Where-Object { $_.MainWindowTitle -like '*中国大学MOOC*' } | Select-Object -First 1
if (-not $p) { Write-Output 'NO_EDGE_MOOC_WINDOW'; exit 1 }
[void][M1]::ShowWindow($p.MainWindowHandle, 3)
[void][M1]::SetForegroundWindow($p.MainWindowHandle)
Start-Sleep -Milliseconds 900

$root = [System.Windows.Automation.AutomationElement]::FromHandle($p.MainWindowHandle)
$all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)

$hits = @()
for ($i = 0; $i -lt $all.Count; $i++) {
    $e = $all.Item($i)
    $n = $e.Current.Name
    if (-not $n) { continue }
    if ($n -ne $Name) { continue }
    $r = $e.Current.BoundingRectangle
    if ($r.Width -le 4 -or $r.Height -le 4) { continue }
    $cx = [int]($r.X + $r.Width / 2)
    $cy = [int]($r.Y + $r.Height / 2)
    if ($cy -lt $MinY -or $cy -gt $MaxY) { continue }
    $hits += [PSCustomObject]@{
        Name = $n
        Ctrl = ($e.Current.ControlType.ProgrammaticName -replace 'ControlType\.', '')
        X    = $cx
        Y    = $cy
    }
}

Write-Output ("UIA_MATCH_COUNT=" + @($hits).Count)
foreach ($h in @($hits)) {
    Write-Output ("  " + $h.Name + " @" + $h.X + "," + $h.Y + " [" + $h.Ctrl + "]")
}

if ($ListOnly) { exit 0 }
if (@($hits).Count -eq 0) { Write-Output 'NO_MATCH'; exit 2 }

$t = @($hits)[0]
Write-Output ("CLICK_AT=" + $t.X + "," + $t.Y)
[void][M1]::SetCursorPos($t.X, $t.Y)
Start-Sleep -Milliseconds 400
[M1]::mouse_event(0x0002, 0, 0, 0, [IntPtr]::Zero)
Start-Sleep -Milliseconds 90
[M1]::mouse_event(0x0004, 0, 0, 0, [IntPtr]::Zero)
Write-Output 'CLICKED'
Start-Sleep -Milliseconds 500
