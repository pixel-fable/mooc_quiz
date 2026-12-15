Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$proc = Get-Process msedge | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if (-not $proc) { Write-Output 'no edge'; exit 1 }
$hwnd = $proc.MainWindowHandle

$root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
$tc = [System.Windows.Automation.Condition]::TrueCondition
$all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $tc)

$radios = New-Object System.Collections.ArrayList
for ($i = 0; $i -lt $all.Count; $i++) {
    $e = $all.Item($i)
    if ($e.Current.ControlType.ProgrammaticName -like '*RadioButton*') { [void]$radios.Add($e) }
}
Write-Output ('total radios: ' + $radios.Count)

$picked = @()
for ($i = 0; $i -lt $radios.Count; $i++) {
    try {
        $sp = $radios[$i].GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern)
        if ($sp.Current.IsSelected) { $picked += $i }
    } catch { }
}
Write-Output ('picked indices: ' + ($picked -join ','))

# map back to question/option
$letters = @('A','B','C','D')
foreach ($p in $picked) {
    if ($p -lt 40) {
        $q = [Math]::Floor($p / 4) + 1
        $opt = $letters[$p % 4]
        Write-Output ('  Q' + $q + ' -> ' + $opt)
    } else {
        $k = $p - 40
        $q = [Math]::Floor($k / 2) + 11
        $opt = if ($k % 2 -eq 0) { 'A(=TRUE)' } else { 'B(=FALSE)' }
        Write-Output ('  Q' + $q + ' -> ' + $opt)
    }
}
