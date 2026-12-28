$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase, System.Drawing
$references = @([System.Windows.Automation.AutomationElement].Assembly.Location,
  [System.Windows.Automation.ControlType].Assembly.Location, [System.Windows.Rect].Assembly.Location,
  [System.Drawing.Bitmap].Assembly.Location, 'System.dll')
Add-Type -ReferencedAssemblies $references -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Automation;

public static class WindowReader {
    public class Target {
        public string key, title, app;
        public int pid;
    }
    [StructLayout(LayoutKind.Sequential)] struct Rect { public int left, top, right, bottom; }
    delegate bool WindowCallback(IntPtr window, IntPtr param);
    [DllImport("user32")] static extern bool EnumWindows(WindowCallback callback, IntPtr param);
    [DllImport("user32")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32")] static extern bool IsIconic(IntPtr window);
    [DllImport("user32")] static extern int GetWindowThreadProcessId(IntPtr window, out int pid);
    [DllImport("user32", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int size);
    [DllImport("user32")] static extern bool GetWindowRect(IntPtr window, out Rect rect);
    [DllImport("user32")] static extern bool PrintWindow(IntPtr window, IntPtr dc, uint flags);
    [DllImport("user32")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("dwmapi")] static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out int value, int size);

    static Target Identify(IntPtr window) {
        int pid, cloaked;
        if (!IsWindowVisible(window) || IsIconic(window) ||
            (DwmGetWindowAttribute(window, 14, out cloaked, 4) == 0 && cloaked != 0)) return null;
        var title = new StringBuilder(512);
        if (GetWindowText(window, title, title.Capacity) == 0) return null;
        int thread = GetWindowThreadProcessId(window, out pid);
        if (thread == 0) return null;
        using (var p = Process.GetProcessById(pid)) {
            return new Target { title = title.ToString(), app = p.ProcessName, pid = pid,
                key = window.ToInt64() + ":" + pid + ":" + thread + ":" + p.StartTime.ToFileTimeUtc() };
        }
    }
    public static List<Target> List(int host) {
        var windows = new List<Target>();
        EnumWindows(delegate(IntPtr window, IntPtr unused) {
            try {
                var item = Identify(window);
                if (item != null && item.pid != host) windows.Add(item);
            } catch (Exception) { /* Inaccessible or closed during enumeration. */ }
            return true;
        }, IntPtr.Zero);
        return windows;
    }
    static Target Check(IntPtr window, string key) {
        var target = Identify(window);
        if (target == null || target.key != key) throw new InvalidOperationException();
        return target;
    }
    // Never BitBlt from the desktop: an overlapping window is not authorized.
    static string Screenshot(IntPtr window) {
        Rect rect;
        if (!GetWindowRect(window, out rect)) throw new InvalidOperationException();
        int width = rect.right - rect.left, height = rect.bottom - rect.top;
        if (width <= 0 || height <= 0 || (long)width * height > 32000000) throw new InvalidOperationException();
        using (var bitmap = new Bitmap(width, height, PixelFormat.Format24bppRgb)) {
            using (var g = Graphics.FromImage(bitmap)) {
                var dc = g.GetHdc();
                try {
                    if (!PrintWindow(window, dc, 2)) throw new InvalidOperationException(); // PW_RENDERFULLCONTENT
                } finally { g.ReleaseHdc(dc); }
            }
            // Protected surfaces can report success but return only black pixels.
            bool visible = false;
            for (int y = 0; !visible && y < height; y += 12)
                for (int x = 0; x < width; x += 12)
                    if (bitmap.GetPixel(x, y).ToArgb() != Color.Black.ToArgb()) { visible = true; break; }
            if (!visible) throw new InvalidOperationException();
            using (var bytes = new MemoryStream()) {
                double scale = Math.Min(1, 2048.0 / Math.Max(width, height));
                if (scale == 1) bitmap.Save(bytes, ImageFormat.Png);
                else using (var small = new Bitmap(bitmap, Math.Max(1, (int)(width*scale)), Math.Max(1, (int)(height*scale))))
                    small.Save(bytes, ImageFormat.Png);
                return Convert.ToBase64String(bytes.ToArray());
            }
        }
    }
    static void Walk(AutomationElement node, int depth, Stopwatch clock, StringBuilder text, ref int remaining, ref int count) {
        if (depth > 24 || remaining-- <= 0 || clock.ElapsedMilliseconds > 2200) return;
        try {
            if (node.Current.IsPassword || node.Current.IsOffscreen) return;
            var type = node.Current.ControlType;
            string name = node.Current.Name ?? "";
            text.Append(type.ProgrammaticName.Substring(12)).Append(": ").AppendLine(name.Substring(0, Math.Min(name.Length, 512)));
            count++;
            if (type == ControlType.Document || type == ControlType.Edit) {
                object pattern;
                if (node.TryGetCurrentPattern(TextPattern.Pattern, out pattern)) {
                    var doc = (TextPattern)pattern;
                    foreach (var range in doc.GetVisibleRanges()) {
                        if (text.Length >= 12000) break;
                        text.AppendLine(range.GetText(12000 - text.Length));
                    }
                } else if (node.TryGetCurrentPattern(ValuePattern.Pattern, out pattern)) {
                    string value = ((ValuePattern)pattern).Current.Value ?? "";
                    text.AppendLine(value.Substring(0, Math.Min(value.Length, 4096)));
                }
            }
            var walker = TreeWalker.ControlViewWalker;
            var child = walker.GetFirstChild(node);
            while (child != null && remaining > 0 && text.Length < 12000 && clock.ElapsedMilliseconds <= 2200) {
                Walk(child, depth+1, clock, text, ref remaining, ref count);
                child = walker.GetNextSibling(child);
            }
        } catch (Exception) { /* UIA providers may not expose every subtree. */ }
    }
    public static object Read(string key) {
        SetThreadDpiAwarenessContext(new IntPtr(-4));
        var window = new IntPtr(long.Parse(key.Split(':')[0]));
        Check(window, key);
        var clock = Stopwatch.StartNew();
        string png = Screenshot(window);
        long screenshotMs = clock.ElapsedMilliseconds;
        Check(window, key);
        var text = new StringBuilder();
        int remaining = 300, count = 0;
        clock.Restart();
        try { Walk(AutomationElement.FromHandle(window), 0, clock, text, ref remaining, ref count); }
        catch (Exception) { /* Screenshot-only target. */ }
        long accessibilityMs = clock.ElapsedMilliseconds;
        var target = Check(window, key);
        return new { title = target.title, controls = text.ToString(), png = png,
            screenshotMs = screenshotMs, accessibilityMs = accessibilityMs, controlCount = count };
    }
}
"@
if ($request.key) {
  $result = [WindowReader]::Read($request.key)
} else {
  $result = @([WindowReader]::List($request.hostPid))
}
[Console]::Write((ConvertTo-Json -InputObject $result -Compress -Depth 4))
