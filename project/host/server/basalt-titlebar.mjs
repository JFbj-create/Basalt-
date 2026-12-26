import { spawn } from 'node:child_process';

// The installed 0.2.43 shell may still be running while the host is replaced.
// Apply the same Windows-default caption policy from the host so that the
// deployed update fixes its existing native window without requiring a new exe.
export function restoreWindowsTitlebar() {
  if (process.platform !== 'win32') return;
  const source = String.raw`
Add-Type @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class BasaltCaption {
  private delegate bool EnumProc(IntPtr hwnd, IntPtr lParam);
  [DllImport("user32.dll")] private static extern bool EnumWindows(EnumProc callback, IntPtr data);
  [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int count);
  [DllImport("dwmapi.dll")] private static extern int DwmSetWindowAttribute(IntPtr hwnd, uint attribute, ref uint value, uint size);
  public static void Apply() {
    uint defaultColor = 0xffffffff;
    EnumWindows((hwnd, data) => {
      if (!IsWindowVisible(hwnd)) return true;
      var text = new StringBuilder(256);
      GetWindowText(hwnd, text, text.Capacity);
      var title = text.ToString();
      if (!title.StartsWith("Basalt", StringComparison.OrdinalIgnoreCase)) return true;
      DwmSetWindowAttribute(hwnd, 35, ref defaultColor, 4);
      DwmSetWindowAttribute(hwnd, 34, ref defaultColor, 4);
      DwmSetWindowAttribute(hwnd, 36, ref defaultColor, 4);
      return false;
    }, IntPtr.Zero);
  }
}
'@
for ($i = 0; $i -lt 80; $i++) {
  [BasaltCaption]::Apply()
  Start-Sleep -Milliseconds 250
}
`;
  const encoded = Buffer.from(source, 'utf16le').toString('base64');
  const child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
    windowsHide: true,
    stdio: 'ignore',
  });
  child.unref();
}
