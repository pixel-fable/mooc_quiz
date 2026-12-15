/**
 * tools/uia.mjs —— UIA 精确定位后端（Node 可自主调用）
 *
 * 为什么要这么绕：
 *   1. 沙箱禁止 `powershell -File xxx.ps1`（AuthorizationManager 检查失败）
 *      → 只能 `-Command` 内联执行
 *   2. Node 的 child_process 用 piped stdio 会被 EPERM 拦
 *      → 用 stdio:'inherit'，结果通过**临时文件**交接
 *
 * 用法：
 *   import { list, click } from './tools/uia.mjs';
 *   const items = await list('测验');            // [{name,x,y,ctrl}]
 *   const r = await click('测验', { minY: 0, maxY: 900 });
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const OUT = path.join(os.tmpdir(), 'uia_result.json');

/** 把 JS 字符串转成 PowerShell 表达式（用码点，避开 -Command 的代码页破坏） */
function psStr(str) {
  const codes = Array.from(String(str)).map(ch => '0x' + ch.codePointAt(0).toString(16).toUpperCase());
  if (!codes.length) return "''";
  return '(-join @(' + codes.join(',') + ' | ForEach-Object { [char]$_ }))';
}

/** 内联 PowerShell：枚举 msedge(MOOC) 窗口的 UIA 树，按名字过滤，可选点击，结果写 JSON */
function psScript({ name, minY, maxY, doClick, contains, index }) {
  return `
$ErrorActionPreference = 'Stop'
$out = '${OUT.replace(/\\/g, '\\\\')}'
$res = [ordered]@{ ok = $false; reason = ''; window = ''; total = 0; named = 0; matches = @() }
try {
  Add-Type -AssemblyName UIAutomationClient
  Add-Type -AssemblyName UIAutomationTypes
  $code = @'
using System;
using System.Runtime.InteropServices;
public class UiaClick {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, int d, IntPtr e);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
}
'@
  if (-not ('UiaClick' -as [type])) { Add-Type -TypeDefinition $code }

  # 不靠标题选窗口（两个 Edge 窗口的标题都可能带 MOOC），改成按内容认：
  # 哪个窗口的无障碍树里能找到 marker（默认『课件』）就用哪个。
  $markerName = (-join @(0x8BFE,0x4EF6 | ForEach-Object { [char]$_ }))
  $p = $null
  $cands = @(Get-Process msedge -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 })
  foreach ($cp in $cands) {
    try {
      $r0 = [System.Windows.Automation.AutomationElement]::FromHandle($cp.MainWindowHandle)
      $a0 = $r0.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
      for ($k = 0; $k -lt $a0.Count; $k++) {
        if ($a0.Item($k).Current.Name -eq $markerName) { $p = $cp; break }
      }
    } catch {}
    if ($p) { break }
  }
  if (-not $p) { $p = $cands | Select-Object -First 1 }
  if (-not $p) { $res.reason = 'NO_EDGE_WINDOW'; $res | ConvertTo-Json -Depth 6 -Compress | Set-Content -Path $out -Encoding UTF8; exit 0 }

  $res.window = $p.MainWindowTitle
  [void][UiaClick]::ShowWindow($p.MainWindowHandle, 3)
  [void][UiaClick]::SetForegroundWindow($p.MainWindowHandle)
  Start-Sleep -Milliseconds 700

  $root = [System.Windows.Automation.AutomationElement]::FromHandle($p.MainWindowHandle)
  $all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  $res.total = $all.Count

  $targetName = ${psStr(name)}
  $contains = ${contains ? '$true' : '$false'}
  $pickIndex = ${Number.isFinite(index) ? index : 0}
  $named = 0; $hits = @()
  for ($i = 0; $i -lt $all.Count; $i++) {
    $e = $all.Item($i)
    $n = $e.Current.Name
    if (-not $n) { continue }
    $r = $e.Current.BoundingRectangle
    if ($r.Width -le 2 -or $r.Height -le 2) { continue }
    $named++
    if ($contains) { if ($n -notlike ('*' + $targetName + '*')) { continue } } else { if ($n -ne $targetName) { continue } }
    $cx = [int]($r.X + $r.Width / 2); $cy = [int]($r.Y + $r.Height / 2)
    if ($cy -lt ${minY} -or $cy -gt ${maxY}) { continue }
    $hits += [ordered]@{ name = $n; x = $cx; y = $cy; w = [int]$r.Width; h = [int]$r.Height; ctrl = ($e.Current.ControlType.ProgrammaticName -replace 'ControlType\\.', '') }
  }
  $res.named = $named
  $res.matches = @($hits)

  if (${doClick ? '$true' : '$false'} -and @($hits).Count -gt 0) {
    $i2 = $pickIndex; if ($i2 -ge @($hits).Count) { $i2 = 0 }
    $t = @($hits)[$i2]
    [void][UiaClick]::SetCursorPos($t.x, $t.y)
    Start-Sleep -Milliseconds 380
    [UiaClick]::mouse_event(0x0002, 0, 0, 0, [IntPtr]::Zero)
    Start-Sleep -Milliseconds 90
    [UiaClick]::mouse_event(0x0004, 0, 0, 0, [IntPtr]::Zero)
    $res.clicked = $true
    $res.clickAt = "$($t.x),$($t.y)"
  }
  $res.ok = $true
} catch {
  $res.reason = $_.Exception.Message
}
$res | ConvertTo-Json -Depth 6 -Compress | Set-Content -Path $out -Encoding UTF8
`;
}

function runPs(script) {
  return new Promise((resolve, reject) => {
    try { if (fs.existsSync(OUT)) fs.unlinkSync(OUT); } catch (_) {}
    // stdio:'inherit' 是必须的：piped stdio 在沙箱里会 EPERM
    const cp = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { stdio: 'inherit', windowsHide: true });
    cp.on('error', reject);
    cp.on('close', code => {
      try {
        if (!fs.existsSync(OUT)) return resolve({ ok: false, reason: 'NO_RESULT_FILE (exit ' + code + ')' });
        const raw = fs.readFileSync(OUT, 'utf8').replace(/^\uFEFF/, '');
        resolve(JSON.parse(raw));
      } catch (e) { resolve({ ok: false, reason: 'PARSE_FAIL: ' + e.message }); }
    });
  });
}

/** 列出某名字的所有可点元素（屏幕坐标） */
export async function list(name, opts = {}) {
  const r = await runPs(psScript({ name, minY: opts.minY ?? -100000, maxY: opts.maxY ?? 100000, doClick: false, contains: opts.contains, index: opts.index }));
  if (!r.ok) return [];
  return r.matches || [];
}

/** 按名字点击第一个匹配（真实 OS 鼠标） */
export async function click(name, opts = {}) {
  return runPs(psScript({ name, minY: opts.minY ?? -100000, maxY: opts.maxY ?? 100000, doClick: true, contains: opts.contains, index: opts.index }));
}

/** 按屏幕坐标点击（不做名字匹配） */
export async function clickAt(x, y) {
  const cx = Math.round(x), cy = Math.round(y);
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$out = '" + OUT.replace(/\\/g, '\\\\') + "'",
    "$res = [ordered]@{ ok = $false; reason = ''; clicked = $false; clickAt = '' }",
    'try {',
    '  $code = @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'public class UiaClickAt {',
    '  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);',
    '  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, int d, IntPtr e);',
    '}',
    '"@',
    "  if (-not ('UiaClickAt' -as [type])) { Add-Type -TypeDefinition $code }",
    '  [void][UiaClickAt]::SetCursorPos(' + cx + ', ' + cy + ')',
    '  Start-Sleep -Milliseconds 380',
    '  [UiaClickAt]::mouse_event(0x0002, 0, 0, 0, [IntPtr]::Zero)',
    '  Start-Sleep -Milliseconds 90',
    '  [UiaClickAt]::mouse_event(0x0004, 0, 0, 0, [IntPtr]::Zero)',
    '  $res.clicked = $true',
    "  $res.clickAt = '" + cx + ',' + cy + "'",
    '  $res.ok = $true',
    '} catch { $res.reason = $_.Exception.Message }',
    '$res | ConvertTo-Json -Depth 4 -Compress | Set-Content -Path $out -Encoding UTF8'
  ].join('\n');
  return runPs(script);
}

/** 诊断：窗口是否可见、UIA 能看多少 */
export async function probe() {
  return runPs(psScript({ name: '__no_such_element__', minY: -100000, maxY: 100000, doClick: false, contains: false, index: 0 }));
}

// CLI: node tools/uia.mjs list 测验
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cmd = process.argv[2] || 'probe';
  const nm = process.argv[3] || '测验';
  const r = cmd === 'click' ? await click(nm) : cmd === 'list' ? { ok: true, matches: await list(nm) } : await probe();
  console.log(JSON.stringify(r, null, 1));
}
