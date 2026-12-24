'use strict';

const path = require('node:path');
const { execFile } = require('node:child_process');

const CURSOR_RECOVERY_SCRIPT = [
  "Add-Type -TypeDefinition @'",
  'using System;',
  'using System.Runtime.InteropServices;',
  'public class CodelexaCursorRecovery {',
  '  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }',
  '  [StructLayout(LayoutKind.Sequential)] public struct CURSORINFO { public int cbSize; public int flags; public IntPtr hCursor; public POINT ptScreenPos; }',
  '  [DllImport("user32.dll")] public static extern bool GetCursorInfo(ref CURSORINFO pci);',
  '  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public MOUSEINPUT mi; }',
  '  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public UIntPtr dwExtraInfo; }',
  '  [DllImport("user32.dll", SetLastError=true)] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);',
  '}',
  "'@ -ErrorAction SilentlyContinue",
  '$ci=New-Object CodelexaCursorRecovery+CURSORINFO',
  '$ci.cbSize=[Runtime.InteropServices.Marshal]::SizeOf($ci)',
  '[CodelexaCursorRecovery]::GetCursorInfo([ref]$ci)|Out-Null',
  'if(($ci.flags -band 1) -eq 0){',
  '  $one=New-Object CodelexaCursorRecovery+INPUT',
  '  $one.type=0',
  '  $one.mi.dx=1',
  '  $one.mi.dy=0',
  '  $one.mi.dwFlags=0x0001',
  '  [CodelexaCursorRecovery]::SendInput(1,@($one),[Runtime.InteropServices.Marshal]::SizeOf($one))|Out-Null',
  '  Start-Sleep -Milliseconds 40',
  '  $two=New-Object CodelexaCursorRecovery+INPUT',
  '  $two.type=0',
  '  $two.mi.dx=-1',
  '  $two.mi.dy=0',
  '  $two.mi.dwFlags=0x0001',
  '  [CodelexaCursorRecovery]::SendInput(1,@($two),[Runtime.InteropServices.Marshal]::SizeOf($two))|Out-Null',
  '  Start-Sleep -Milliseconds 80',
  '  $check=New-Object CodelexaCursorRecovery+CURSORINFO',
  '  $check.cbSize=[Runtime.InteropServices.Marshal]::SizeOf($check)',
  '  [CodelexaCursorRecovery]::GetCursorInfo([ref]$check)|Out-Null',
  "  if(($check.flags -band 1) -ne 0){ Write-Output 'RESTORED' }",
  '}',
].join('\n');

function restoreHiddenWindowsCursor({
  environment = process.env,
  platform = process.platform,
  execFileImpl = execFile,
  timeoutMs = 2000,
} = {}) {
  if (platform !== 'win32') return Promise.resolve(false);
  const systemRoot = String(environment.SystemRoot || environment.SYSTEMROOT || 'C:\\Windows').trim()
    || 'C:\\Windows';
  const powershell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

  return new Promise(resolve => {
    execFileImpl(
      powershell,
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', CURSOR_RECOVERY_SCRIPT],
      { windowsHide: true, timeout: timeoutMs, encoding: 'utf8' },
      (error, stdout) => {
        if (error) {
          resolve(false);
          return;
        }
        resolve(String(stdout || '').includes('RESTORED'));
      }
    );
  });
}

module.exports = {
  CURSOR_RECOVERY_SCRIPT,
  restoreHiddenWindowsCursor,
};