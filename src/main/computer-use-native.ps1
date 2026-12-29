$ErrorActionPreference = 'Stop'
$request = [Console]::ReadLine() | ConvertFrom-Json
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies @([System.Drawing.Bitmap].Assembly.Location, 'System.dll') -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;

public static class ComputerUseNative {
  [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public MOUSEINPUT mi; }
  [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx, dy; public uint mouseData, dwFlags, time; public IntPtr dwExtraInfo; }
  const uint INPUT_MOUSE = 0, MOUSEEVENTF_LEFTDOWN = 0x0002, MOUSEEVENTF_LEFTUP = 0x0004;
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern uint SendInput(uint count, INPUT[] inputs, int size);
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr hWnd, IntPtr hdc, uint flags);

  static IntPtr ParseHandle(string key) {
    var parts = key.Split(':');
    if (parts.Length != 4) throw new InvalidOperationException("target identity invalid");
    return new IntPtr(long.Parse(parts[0]));
  }
  static long ParseStart(string key) { return long.Parse(key.Split(':')[3]); }
  static int ParsePid(string key) { return int.Parse(key.Split(':')[1]); }
  static int ParseThread(string key) { return int.Parse(key.Split(':')[2]); }
  static void Validate(string key, IntPtr hwnd) {
    if (!IsWindow(hwnd) || !IsWindowVisible(hwnd) || IsIconic(hwnd)) throw new InvalidOperationException("target window unavailable");
    uint pid; uint thread = GetWindowThreadProcessId(hwnd, out pid);
    if (pid != (uint)ParsePid(key) || thread != (uint)ParseThread(key)) throw new InvalidOperationException("target identity changed");
    using (var process = Process.GetProcessById((int)pid)) {
      if (process.StartTime.ToFileTimeUtc() != ParseStart(key)) throw new InvalidOperationException("target process changed");
    }
  }
  static Bitmap Capture(IntPtr hwnd, out RECT rect) {
    if (!GetWindowRect(hwnd, out rect)) throw new InvalidOperationException("window bounds unavailable");
    int width = rect.Right - rect.Left, height = rect.Bottom - rect.Top;
    if (width < 100 || height < 100 || (long)width * height > 32000000) throw new InvalidOperationException("window bounds invalid");
    var bitmap = new Bitmap(width, height, PixelFormat.Format24bppRgb);
    using (var g = Graphics.FromImage(bitmap)) {
      var dc = g.GetHdc();
      try { if (!PrintWindow(hwnd, dc, 2)) throw new InvalidOperationException("window screenshot unavailable"); }
      finally { g.ReleaseHdc(dc); }
    }
    return bitmap;
  }
  struct PixelPoint {
    public int x, y, area;
    public PixelPoint(int x, int y, int area) { this.x = x; this.y = y; this.area = area; }
  }
  static bool IsBlue(byte r, byte g, byte b) { return b > 125 && b > r + 65 && b > g + 25 && r < 110; }
  static PixelPoint FindBlue(Bitmap bitmap) {
    const int step = 2;
    int width = bitmap.Width, height = bitmap.Height, sw = (width + step - 1) / step, sh = (height + step - 1) / step;
    var mask = new bool[sw * sh];
    var data = bitmap.LockBits(new Rectangle(0, 0, width, height), ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
    try {
      int stride = Math.Abs(data.Stride); var bytes = new byte[stride * height]; Marshal.Copy(data.Scan0, bytes, 0, bytes.Length);
      for (int sy = 0; sy < sh; sy++) for (int sx = 0; sx < sw; sx++) {
        int px = Math.Min(width - 1, sx * step), py = Math.Min(height - 1, sy * step), at = py * stride + px * 3;
        mask[sy * sw + sx] = IsBlue(bytes[at + 2], bytes[at + 1], bytes[at]);
      }
    } finally { bitmap.UnlockBits(data); }
    int bestArea = 0, bestX = -1, bestY = -1; var queue = new int[sw * sh];
    for (int sy = 0; sy < sh; sy++) for (int sx = 0; sx < sw; sx++) {
      int start = sy * sw + sx; if (!mask[start]) continue; mask[start] = false;
      int head = 0, tail = 0, sumX = 0, sumY = 0, area = 0; queue[tail++] = start;
      while (head < tail) {
        int current = queue[head++], cx = current % sw, cy = current / sw; area++; sumX += cx; sumY += cy;
        for (int oy = -1; oy <= 1; oy++) for (int ox = -1; ox <= 1; ox++) {
          if (ox == 0 && oy == 0) continue; int nx = cx + ox, ny = cy + oy;
          if (nx < 0 || ny < 0 || nx >= sw || ny >= sh) continue; int next = ny * sw + nx;
          if (mask[next]) { mask[next] = false; queue[tail++] = next; }
        }
      }
      if (area > bestArea) { bestArea = area; bestX = (int)Math.Round((double)sumX / area) * step; bestY = (int)Math.Round((double)sumY / area) * step; }
    }
    if (bestArea < 120 || bestX < 0 || bestY < 0) throw new InvalidOperationException("blue circle not found in current screenshot");
    return new PixelPoint(bestX, bestY, bestArea * step * step);
  }
  public static object ClickBlueCircle(string key) {
    SetThreadDpiAwarenessContext(new IntPtr(-4));
    IntPtr hwnd = ParseHandle(key); Validate(key, hwnd);
    RECT rect; using (var bitmap = Capture(hwnd, out rect)) {
      var point = FindBlue(bitmap);
      if (!SetForegroundWindow(hwnd)) throw new InvalidOperationException("target activation rejected");
      System.Threading.Thread.Sleep(80);
      Validate(key, hwnd); if (GetForegroundWindow() != hwnd) throw new InvalidOperationException("target is not foreground");
      int screenX = rect.Left + point.x, screenY = rect.Top + point.y;
      if (!SetCursorPos(screenX, screenY)) throw new InvalidOperationException("cursor move rejected");
      var inputs = new INPUT[2];
      inputs[0].type = INPUT_MOUSE; inputs[0].mi.dwFlags = MOUSEEVENTF_LEFTDOWN;
      inputs[1].type = INPUT_MOUSE; inputs[1].mi.dwFlags = MOUSEEVENTF_LEFTUP;
      if (SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT))) != 2) throw new InvalidOperationException("mouse click rejected");
      return new { x = screenX, y = screenY, componentArea = point.area };
    }
  }
}
"@
if ([string]$request.operation -eq 'clickBlueCircle') {
  [Console]::Write((ConvertTo-Json -InputObject ([ComputerUseNative]::ClickBlueCircle([string]$request.targetId)) -Compress -Depth 4))
} else { throw 'unsupported operation' }

