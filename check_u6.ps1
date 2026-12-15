Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$proc = Get-Process msedge | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if (-not $proc) { Write-Output 'no edge'; exit 1 }
$hwnd = $proc.MainWindowHandle

$root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
$tc = [System.Windows.Automation.Condition]::TrueCondition
$all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $tc)

Write-Output '=== blanks ==='
$n = 0
for ($i = 0; $i -lt $all.Count; $i++) {
    $e = $all.Item($i)
    if ($e.Current.ControlType.ProgrammaticName -like '*Edit*') {
        $r = $e.Current.BoundingRectangle
        if ($r.Width -gt 250 -and $r.Width -lt 800 -and $r.Height -gt 25 -and $r.Height -lt 90) {
            try {
                $v = $e.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value
                $n++
                Write-Output ("  Q$n = [" + $v + "]")
            } catch { }
        }
    }
}

Write-Output '=== judges (11-20) ==='
$k = 0
for ($i = 0; $i -lt $all.Count; $i++) {
    $e = $all.Item($i)
    if ($e.Current.ControlType.ProgrammaticName -like '*RadioButton*') {
        $q = [Math]::Floor($k / 2) + 11
        $side = if ($k % 2 -eq 0) { 'A(T)' } else { 'B(F)' }
        try {
            $sp = $e.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern)
            if ($sp.Current.IsSelected) { Write-Output ("  Q$q -> $side  SELECTED") }
        } catch { }
        $k++
    }
}
Write-Output ("radios total: $k")
