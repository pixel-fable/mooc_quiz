param(
    [string]$BankFile = "answer_bank.json",
    [int]$Unit = 0,
    [switch]$Apply
)

# Generic filler driven by answer_bank.json
# - reads the open quiz page via UIA
# - maps items (blank / judge / choice) to controls in DOM order
# - fills them
# - prints a verification table
# - NEVER clicks submit

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$ErrorActionPreference = 'Stop'

$HERE = Split-Path -Parent $MyInvocation.MyCommand.Path
$bankPath = if ([IO.Path]::IsPathRooted($BankFile)) { $BankFile } else { Join-Path $HERE $BankFile }
if (-not (Test-Path $bankPath)) { Write-Output ("bank not found: " + $bankPath); exit 1 }

$bankData = Get-Content -Raw -Encoding UTF8 $bankPath | ConvertFrom-Json

$proc = Get-Process msedge | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if (-not $proc) { Write-Output 'no edge window'; exit 1 }
$hwnd = $proc.MainWindowHandle

$root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
$tc = [System.Windows.Automation.Condition]::TrueCondition

# --- current url ---
$all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $tc)
$url = ''
for ($i = 0; $i -lt $all.Count; $i++) {
    $e = $all.Item($i)
    if ($e.Current.ControlType.ProgrammaticName -like '*Edit*' -and $e.Current.BoundingRectangle.Y -lt 200) {
        try {
            $v = $e.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value
            if ($v -match 'icourse163') { $url = $v; break }
        } catch { }
    }
}
Write-Output ('URL: ' + $url)

# --- pick unit ---
$unitKey = ''
if ($Unit -gt 0) {
    $unitKey = [string]$Unit
} else {
    $m = [regex]::Match($url, 'quiz\?id=(\d+)')
    if ($m.Success) {
        $qid = $m.Groups[1].Value
        foreach ($p in $bankData.units.PSObject.Properties) {
            if ($p.Value.quiz_id -and ([string]$p.Value.quiz_id) -eq $qid) { $unitKey = $p.Name; break }
        }
    }
}
if (-not $unitKey) { Write-Output 'cannot determine unit (use -Unit N)'; exit 1 }
Write-Output ('Unit: [' + $unitKey + '] len=' + $unitKey.Length); Write-Output ('bank keys: ' + (($bankData.units.PSObject.Properties | ForEach-Object { '[' + $_.Name + ']' }) -join ' '))

$unitObj = ($bankData.units.PSObject.Properties | Where-Object { $_.Name -eq $unitKey }).Value; if (-not $unitObj) { Write-Output ("unit " + $unitKey + " not in bank"); exit 1 }; $items = $unitObj.items
Write-Output ('items in bank: ' + $items.Count)

# --- scroll to top so all controls render ---
$docCond = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::Document)
$docs = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $docCond)
for ($z = 0; $z -lt $docs.Count; $z++) {
    try {
        $spz = $docs.Item($z).GetCurrentPattern([System.Windows.Automation.ScrollPattern]::Pattern)
        if ($spz -and $spz.Current.VerticallyScrollable) {
            $spz.SetScrollPercent([System.Windows.Automation.ScrollPattern]::NoScroll, 0)
            break
        }
    } catch { }
}
Start-Sleep -Milliseconds 1200

# --- collect controls ---
$all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $tc)
$edits = New-Object System.Collections.ArrayList
$radios = New-Object System.Collections.ArrayList
for ($i = 0; $i -lt $all.Count; $i++) {
    $e = $all.Item($i)
    $ct = $e.Current.ControlType.ProgrammaticName
    if ($ct -like '*Edit*') {
        $r = $e.Current.BoundingRectangle
        # answer inputs are ~375x53; address bar 1974x36; site search 204x34
        if ($r.Width -gt 250 -and $r.Width -lt 800 -and $r.Height -gt 25 -and $r.Height -lt 90) { [void]$edits.Add($e) }
    } elseif ($ct -like '*RadioButton*') {
        [void]$radios.Add($e)
    }
}
Write-Output ('controls on page: blanks=' + $edits.Count + ' radios=' + $radios.Count)

# --- plan ---
$blankPtr = 0
$radioPtr = 0
$plan = New-Object System.Collections.ArrayList
foreach ($it in $items) {
    $t = [string]$it.type
    $a = [string]$it.a
    if ($t -eq 'blank') {
        [void]$plan.Add([PSCustomObject]@{ q = [int]$it.q; type = 'blank'; value = $a; idx = $blankPtr })
        $blankPtr++
    } elseif ($t -eq 'judge') {
        $off = if ($a -eq 'T') { 0 } else { 1 }
        [void]$plan.Add([PSCustomObject]@{ q = [int]$it.q; type = 'judge'; value = $a; idx = $radioPtr + $off })
        $radioPtr += 2
    } elseif ($t -eq 'choice') {
        $map = @{ 'A' = 0; 'B' = 1; 'C' = 2; 'D' = 3 }
        [void]$plan.Add([PSCustomObject]@{ q = [int]$it.q; type = 'choice'; value = $a; idx = $radioPtr + $map[$a] })
        $radioPtr += 4
    }
}
Write-Output ('plan: ' + $plan.Count + ' items, need blanks=' + $blankPtr + ' radios=' + $radioPtr)

if (-not $Apply) {
    Write-Output '--- DRY RUN (pass -Apply to fill) ---'
    foreach ($p in $plan) { Write-Output ('  Q' + $p.q + ' [' + $p.type + '] ' + $p.value) }
    exit 0
}

if ($blankPtr -gt $edits.Count) { Write-Output 'NOT ENOUGH BLANK INPUTS - abort'; exit 1 }
if ($radioPtr -gt $radios.Count) { Write-Output 'NOT ENOUGH RADIOS - abort'; exit 1 }

# --- apply ---
foreach ($p in $plan) {
    if ($p.type -eq 'blank') {
        try {
            $vp = $edits[$p.idx].GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
            $vp.SetValue($p.value)
            Start-Sleep -Milliseconds 120
        } catch { Write-Output ('  Q' + $p.q + ' blank ERR') }
    } else {
        try {
            $radios[$p.idx].GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Select()
            Start-Sleep -Milliseconds 100
        } catch { Write-Output ('  Q' + $p.q + ' select ERR') }
    }
}
Start-Sleep -Milliseconds 900

# --- verify ---
$all2 = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $tc)
$e2 = New-Object System.Collections.ArrayList
$r2 = New-Object System.Collections.ArrayList
for ($i = 0; $i -lt $all2.Count; $i++) {
    $e = $all2.Item($i)
    $ct = $e.Current.ControlType.ProgrammaticName
    if ($ct -like '*Edit*') {
        $r = $e.Current.BoundingRectangle
        if ($r.Width -gt 250 -and $r.Width -lt 800 -and $r.Height -gt 25 -and $r.Height -lt 90) { [void]$e2.Add($e) }
    } elseif ($ct -like '*RadioButton*') {
        [void]$r2.Add($e)
    }
}

$okCount = 0
$bad = @()
foreach ($p in $plan) {
    $good = $false
    if ($p.type -eq 'blank') {
        if ($p.idx -lt $e2.Count) {
            try { $good = ($e2[$p.idx].GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value -eq $p.value) } catch { }
        }
    } else {
        if ($p.idx -lt $r2.Count) {
            try { $good = $r2[$p.idx].GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Current.IsSelected } catch { }
        }
    }
    if ($good) { $okCount++ } else { $bad += ('Q' + $p.q) }
}

Write-Output ('verified: ' + $okCount + '/' + $plan.Count)
if ($bad.Count -gt 0) { Write-Output ('MISMATCH: ' + ($bad -join ', ')) }
Write-Output 'NOTE: submit button is NOT clicked. Review the page and submit manually.'
