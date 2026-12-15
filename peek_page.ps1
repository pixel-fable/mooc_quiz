Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$proc = Get-Process msedge | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if (-not $proc) { Write-Output 'no edge'; exit 1 }
$hwnd = $proc.MainWindowHandle

$root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
$tc = [System.Windows.Automation.Condition]::TrueCondition
$all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $tc)

$url = ''
$edits = 0
$radios = 0
for ($i = 0; $i -lt $all.Count; $i++) {
    $e = $all.Item($i)
    $ct = $e.Current.ControlType.ProgrammaticName
    if ($ct -like '*Edit*') {
        $r = $e.Current.BoundingRectangle
        if ($r.Y -lt 200) {
            if (-not $url) {
                try {
                    $vp = $e.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
                    if ($vp.Current.Value -match 'http') { $url = $vp.Current.Value }
                } catch { }
            }
        } elseif ($r.Width -gt 80 -and $r.Width -lt 900 -and $r.Height -gt 18) {
            $edits++
        }
    }
    if ($ct -like '*RadioButton*') { $radios++ }
}
Write-Output ('URL   : ' + $url)
Write-Output ('blanks: ' + $edits)
Write-Output ('radios: ' + $radios)
