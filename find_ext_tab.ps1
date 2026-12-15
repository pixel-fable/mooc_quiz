Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$sig = @'
using System;
using System.Runtime.InteropServices;
public class YC3 {
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
}
'@
if (-not ('YC3' -as [type])) { Add-Type -TypeDefinition $sig }

$WANT = 'edge://extensions'

$proc = Get-Process msedge | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
$hwnd = $proc.MainWindowHandle
[void][YC3]::ShowWindow($hwnd, 3)
[void][YC3]::SetForegroundWindow($hwnd)
Start-Sleep -Milliseconds 700

$root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
$tabCond = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::TabItem)
$tabs = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $tabCond)

function Get-Url($hwnd) {
    $r = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
    $tc = [System.Windows.Automation.Condition]::TrueCondition
    $all = $r.FindAll([System.Windows.Automation.TreeScope]::Descendants, $tc)
    for ($i = 0; $i -lt $all.Count; $i++) {
        $e = $all.Item($i)
        if ($e.Current.ControlType.ProgrammaticName -like '*Edit*' -and $e.Current.BoundingRectangle.Y -lt 200) {
            try {
                $vp = $e.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
                if ($vp.Current.Value) { return $vp.Current.Value }
            } catch { }
        }
    }
    return ''
}

$found = $false
for ($i = 0; $i -lt $tabs.Count; $i++) {
    try { $tabs.Item($i).GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Select() } catch { continue }
    Start-Sleep -Milliseconds 500
    $u = Get-Url $hwnd
    if ($u -like ($WANT + '*')) { Write-Output ('FOUND tab ' + $i + ' -> ' + $u); $found = $true; break }
}
if (-not $found) { Write-Output 'extensions tab not found' }
