Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$sig = @'
using System;
using System.Runtime.InteropServices;
public class YG3 {
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
}
'@
if (-not ('YG3' -as [type])) { Add-Type -TypeDefinition $sig }

$NEEDLE = if ($args.Count -gt 0) { $args[0] } else { '1322373810' }

$proc = Get-Process msedge | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
$hwnd = $proc.MainWindowHandle
[void][YG3]::ShowWindow($hwnd, 3)
[void][YG3]::SetForegroundWindow($hwnd)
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
                if ($vp.Current.Value -match 'icourse163') { return $vp.Current.Value }
            } catch { }
        }
    }
    return ''
}

$found = $false
for ($i = 0; $i -lt $tabs.Count; $i++) {
    if (-not ($tabs.Item($i).Current.Name -like '*MOOC(*')) { continue }
    try { $tabs.Item($i).GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Select() } catch { continue }
    Start-Sleep -Milliseconds 500
    $u = Get-Url $hwnd
    if ($u -like ('*' + $NEEDLE + '*')) { Write-Output ('FOUND tab ' + $i); Write-Output ('URL: ' + $u); $found = $true; break }
}
if (-not $found) { Write-Output ('tab not found for ' + $NEEDLE) }
