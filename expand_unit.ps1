Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$sig = @'
using System;
using System.Runtime.InteropServices;
public class XV3 {
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, int d, IntPtr e);
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
}
'@
if (-not ('XV3' -as [type])) { Add-Type -TypeDefinition $sig }

$UNIT = 'Unit 6'
if ($args.Count -gt 0) { $UNIT = $args[0] }

$proc = Get-Process msedge | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
$hwnd = $proc.MainWindowHandle
[void][XV3]::ShowWindow($hwnd, 3)
[void][XV3]::SetForegroundWindow($hwnd)
Start-Sleep -Milliseconds 800
$wr = New-Object XV3+RECT
[void][XV3]::GetWindowRect($hwnd, [ref]$wr)

$root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
$docCond = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::Document)
$docs = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $docCond)
$scroll = $null
for ($i = 0; $i -lt $docs.Count; $i++) {
    try {
        $sp = $docs.Item($i).GetCurrentPattern([System.Windows.Automation.ScrollPattern]::Pattern)
        if ($sp -and $sp.Current.VerticallyScrollable) { $scroll = $sp; break }
    } catch { }
}

function Find-Unit {
    $r = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
    $tc = [System.Windows.Automation.Condition]::TrueCondition
    $all = $r.FindAll([System.Windows.Automation.TreeScope]::Descendants, $tc)
    for ($i = 0; $i -lt $all.Count; $i++) {
        $e = $all.Item($i)
        $n = $e.Current.Name
        if ($n -and $n.StartsWith($UNIT)) { return $e }
    }
    return $null
}

$el = Find-Unit
if (-not $el) { Write-Output ('unit not found: ' + $UNIT); exit 1 }

for ($k = 0; $k -lt 25; $k++) {
    $r = $el.Current.BoundingRectangle
    if ($r.Y -gt ($wr.T + 200) -and $r.Y -lt ($wr.B - 200)) { break }
    if ($r.Y -ge ($wr.B - 200)) { $scroll.Scroll([System.Windows.Automation.ScrollAmount]::NoAmount, [System.Windows.Automation.ScrollAmount]::SmallIncrement) }
    else { $scroll.Scroll([System.Windows.Automation.ScrollAmount]::NoAmount, [System.Windows.Automation.ScrollAmount]::SmallDecrement) }
    Start-Sleep -Milliseconds 320
    $el = Find-Unit
    if (-not $el) { exit 1 }
}
$r = $el.Current.BoundingRectangle
Write-Output ('unit header y=' + [int]$r.Y)

$cx = [int]($r.X + 200); $cy = [int]($r.Y + $r.Height / 2)
[void][XV3]::SetCursorPos($cx, $cy)
Start-Sleep -Milliseconds 250
[XV3]::mouse_event(0x0002, 0, 0, 0, [IntPtr]::Zero)
[XV3]::mouse_event(0x0004, 0, 0, 0, [IntPtr]::Zero)
Start-Sleep -Seconds 3

$r2 = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
$tc2 = [System.Windows.Automation.Condition]::TrueCondition
$all2 = $r2.FindAll([System.Windows.Automation.TreeScope]::Descendants, $tc2)
Write-Output '--- items with Script ---'
for ($i = 0; $i -lt $all2.Count; $i++) {
    $e = $all2.Item($i)
    $n = $e.Current.Name
    if ($n -and $n.Trim() -eq 'Script') {
        $b = $e.Current.BoundingRectangle
        Write-Output ('  Script y=' + [int]$b.Y + ' x=' + [int]$b.X)
    }
}
