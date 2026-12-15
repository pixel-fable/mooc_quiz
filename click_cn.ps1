param(
    [Parameter(Mandatory = $true)][string]$Codes,
    [string]$Mode = 'click'
)

# Build a Unicode string from hex code points, e.g. "8BFE 4EF6" -> 课件
$sb = ''
foreach ($c in ($Codes -split '[,\s]+' | Where-Object { $_ })) {
    $sb += [char][Convert]::ToInt32($c, 16)
}
$target = $sb
Write-Output ('target name: ' + $target)

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$sig = @'
using System;
using System.Runtime.InteropServices;
public class YA3 {
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, int d, IntPtr e);
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
}
'@
if (-not ('YA3' -as [type])) { Add-Type -TypeDefinition $sig }

$proc = Get-Process msedge | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
$hwnd = $proc.MainWindowHandle
[void][YA3]::ShowWindow($hwnd, 3)
[void][YA3]::SetForegroundWindow($hwnd)
Start-Sleep -Milliseconds 800
$wr = New-Object YA3+RECT
[void][YA3]::GetWindowRect($hwnd, [ref]$wr)

$root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
$tc = [System.Windows.Automation.Condition]::TrueCondition
$all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $tc)

$hits = @()
for ($i = 0; $i -lt $all.Count; $i++) {
    $e = $all.Item($i)
    $n = $e.Current.Name
    if ($n -and $n.Trim() -eq $target) {
        $r = $e.Current.BoundingRectangle
        if ($r.Width -gt 0) { $hits += $e }
    }
}
Write-Output ('matches: ' + @($hits).Count)
if (@($hits).Count -eq 0) { exit 1 }

$el = $hits[0]
$r = $el.Current.BoundingRectangle
Write-Output ('first match at x=' + [int]$r.X + ' y=' + [int]$r.Y + ' type=' + $el.Current.ControlType.ProgrammaticName)

# try invoke on element or ancestors
$invoked = $false
try {
    $inv = $el.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
    $inv.Invoke(); $invoked = $true; Write-Output 'invoked element'
} catch {
    $w = [System.Windows.Automation.TreeWalker]::ControlViewWalker
    $p = $w.GetParent($el)
    $d = 0
    while ($p -and $d -lt 6 -and -not $invoked) {
        try { $p.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke(); $invoked = $true; Write-Output ('invoked parent depth ' + $d) } catch { }
        $p = $w.GetParent($p); $d++
    }
}

if (-not $invoked) {
    $cx = [int]($r.X + $r.Width / 2); $cy = [int]($r.Y + $r.Height / 2)
    if ($r.Y -lt ($wr.T + 120) -or $r.Y -gt ($wr.B - 40)) {
        Write-Output 'element offscreen, cannot click'
        exit 1
    }
    Write-Output ("clicking at $cx,$cy")
    [void][YA3]::SetCursorPos($cx, $cy)
    Start-Sleep -Milliseconds 250
    [YA3]::mouse_event(0x0002, 0, 0, 0, [IntPtr]::Zero)
    [YA3]::mouse_event(0x0004, 0, 0, 0, [IntPtr]::Zero)
}
Start-Sleep -Seconds 6
Write-Output 'done'
