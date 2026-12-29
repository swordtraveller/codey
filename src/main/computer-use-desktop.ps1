# The bootstrap already configured UTF-8. Keep its reader, which may have buffered the first request.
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
using System.Threading;
using System.Windows.Automation;

public static class ComputerUseDesktopNative {
    public class Target {
        public string key, title, app;
        public int pid, left, top, right, bottom;
        public bool foreground;
    }
    public class ScreenshotResult {
        public string png;
        public int width, height;
    }
    public class Observation {
        public Target target;
        public string title, controls, png;
        public int screenshotWidth, screenshotHeight, controlCount;
        public long screenshotMs, accessibilityMs;
    }
    public class PointValue {
        public int x, y;
        public PointValue(int x, int y) { this.x = x; this.y = y; }
    }
    public class ActionReceipt {
        public string operation, targetId;
        public int x, y, count;
        public ActionReceipt(string operation, string targetId, int x = 0, int y = 0, int count = 1) {
            this.operation = operation; this.targetId = targetId; this.x = x; this.y = y; this.count = count;
        }
    }

    [StructLayout(LayoutKind.Sequential)] struct Rect { public int left, top, right, bottom; }
    [StructLayout(LayoutKind.Sequential)] struct Point { public int x, y; }
    [StructLayout(LayoutKind.Sequential)] struct MouseInput { public int dx, dy; public uint mouseData, dwFlags, time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)] struct KeyboardInput { public ushort wVk, wScan; public uint dwFlags, time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Explicit)] struct InputUnion {
        [FieldOffset(0)] public MouseInput mouse;
        [FieldOffset(0)] public KeyboardInput keyboard;
    }
    [StructLayout(LayoutKind.Sequential)] struct Input { public uint type; public InputUnion data; }
    delegate bool WindowCallback(IntPtr window, IntPtr param);

    const uint INPUT_MOUSE = 0, INPUT_KEYBOARD = 1;
    const uint MOUSEEVENTF_LEFTDOWN = 0x0002, MOUSEEVENTF_LEFTUP = 0x0004;
    const uint MOUSEEVENTF_RIGHTDOWN = 0x0008, MOUSEEVENTF_RIGHTUP = 0x0010;
    const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020, MOUSEEVENTF_MIDDLEUP = 0x0040;
    const uint MOUSEEVENTF_WHEEL = 0x0800;
    const uint KEYEVENTF_KEYUP = 0x0002, KEYEVENTF_UNICODE = 0x0004, KEYEVENTF_EXTENDEDKEY = 0x0001;

    [DllImport("user32.dll")] static extern bool EnumWindows(WindowCallback callback, IntPtr param);
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr window);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr window, out int pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int size);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window, out Rect rect);
    [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr window, IntPtr dc, uint flags);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr window);
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern bool GetCursorPos(out Point point);
    [DllImport("user32.dll")] static extern uint SendInput(uint count, Input[] inputs, int size);
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out int value, int size);

    static string WindowTitle(IntPtr window) {
        var title = new StringBuilder(512);
        GetWindowText(window, title, title.Capacity);
        return title.ToString();
    }

    static Target Identify(IntPtr window, bool foreground = false) {
        int pid, cloaked;
        if (!IsWindow(window) || !IsWindowVisible(window) || IsIconic(window)) return null;
        if (DwmGetWindowAttribute(window, 14, out cloaked, 4) == 0 && cloaked != 0) return null;
        string title = WindowTitle(window);
        if (String.IsNullOrWhiteSpace(title)) return null;
        int thread = GetWindowThreadProcessId(window, out pid);
        if (thread == 0) return null;
        try {
            using (var process = Process.GetProcessById(pid)) {
                Rect rect;
                if (!GetWindowRect(window, out rect) || rect.right <= rect.left || rect.bottom <= rect.top) return null;
                return new Target {
                    title = title, app = process.ProcessName, pid = pid,
                    key = window.ToInt64() + ":" + pid + ":" + thread + ":" + process.StartTime.ToFileTimeUtc(),
                    left = rect.left, top = rect.top, right = rect.right, bottom = rect.bottom,
                    foreground = foreground,
                };
            }
        } catch { return null; }
    }

    static IntPtr ParseHandle(string key) {
        if (String.Equals(key, "desktop", StringComparison.Ordinal)) return IntPtr.Zero;
        if (String.IsNullOrWhiteSpace(key)) throw new InvalidOperationException("target window is required");
        string[] parts = key.Split(':');
        if (parts.Length != 4) throw new InvalidOperationException("target identity invalid");
        long value;
        if (!Int64.TryParse(parts[0], out value)) throw new InvalidOperationException("target handle invalid");
        return new IntPtr(value);
    }
    static long ParseStart(string key) { return Int64.Parse(key.Split(':')[3]); }
    static int ParsePid(string key) { return Int32.Parse(key.Split(':')[1]); }
    static int ParseThread(string key) { return Int32.Parse(key.Split(':')[2]); }

    static Target DesktopTarget() {
        int left = GetSystemMetrics(76), top = GetSystemMetrics(77);
        int width = GetSystemMetrics(78), height = GetSystemMetrics(79);
        if (width <= 0 || height <= 0 || (long)width * height > 32000000) throw new InvalidOperationException("desktop bounds are invalid");
        return new Target { key = "desktop", title = "Windows desktop", app = "desktop", pid = 0, left = left, top = top, right = left + width, bottom = top + height, foreground = true };
    }

    static Target Check(IntPtr window, string key) {
        if (String.Equals(key, "desktop", StringComparison.Ordinal)) return DesktopTarget();
        Target target = Identify(window, GetForegroundWindow() == window);
        if (target == null || target.key != key) throw new InvalidOperationException("target window is unavailable or identity changed");
        try {
            using (var process = Process.GetProcessById(target.pid)) {
                int thread;
                GetWindowThreadProcessId(window, out thread);
                if (process.StartTime.ToFileTimeUtc() != ParseStart(key) || thread != ParseThread(key))
                    throw new InvalidOperationException("target window identity changed");
            }
        } catch (InvalidOperationException) { throw; }
        catch { throw new InvalidOperationException("target window process is unavailable"); }
        return target;
    }

    static bool IsHostPid(int pid, int[] hostPids) { return hostPids != null && Array.IndexOf(hostPids, pid) >= 0; }

    public static List<Target> List(int[] hostPids) {
        var result = new List<Target>();
        IntPtr foreground = GetForegroundWindow();
        EnumWindows(delegate(IntPtr window, IntPtr unused) {
            try {
                Target target = Identify(window, window == foreground);
                if (target != null && !IsHostPid(target.pid, hostPids)) result.Add(target);
            } catch { }
            return true;
        }, IntPtr.Zero);
        return result;
    }

    static Target Choose(int[] hostPids, string requested) {
        if (!String.IsNullOrWhiteSpace(requested)) return Check(ParseHandle(requested), requested);
        return DesktopTarget();
    }

    static ScreenshotResult Screenshot(IntPtr window) {
        Rect rect;
        if (!GetWindowRect(window, out rect)) throw new InvalidOperationException("window bounds unavailable");
        int width = rect.right - rect.left, height = rect.bottom - rect.top;
        if (width <= 0 || height <= 0 || (long)width * height > 32000000) throw new InvalidOperationException("window bounds are invalid");
        using (var bitmap = new Bitmap(width, height, PixelFormat.Format24bppRgb)) {
            using (var graphics = Graphics.FromImage(bitmap)) {
                IntPtr dc = graphics.GetHdc();
                try {
                    if (!PrintWindow(window, dc, 2)) throw new InvalidOperationException("window screenshot was rejected");
                } finally { graphics.ReleaseHdc(dc); }
            }
            bool visible = false;
            for (int y = 0; !visible && y < height; y += 12)
                for (int x = 0; x < width; x += 12)
                    if (bitmap.GetPixel(x, y).ToArgb() != Color.Black.ToArgb()) { visible = true; break; }
            if (!visible) throw new InvalidOperationException("window screenshot was blank or protected");
            double scale = Math.Min(1, 2048.0 / Math.Max(width, height));
            Bitmap output = scale == 1 ? new Bitmap(bitmap) : new Bitmap(bitmap, Math.Max(1, (int)(width * scale)), Math.Max(1, (int)(height * scale)));
            try {
                using (var bytes = new MemoryStream()) {
                    output.Save(bytes, ImageFormat.Png);
                    return new ScreenshotResult { png = Convert.ToBase64String(bytes.ToArray()), width = output.Width, height = output.Height };
                }
            } finally { output.Dispose(); }
        }
    }

    static ScreenshotResult DesktopScreenshot(Target target) {
        int width = target.right - target.left, height = target.bottom - target.top;
        using (var bitmap = new Bitmap(width, height, PixelFormat.Format24bppRgb)) {
            using (var graphics = Graphics.FromImage(bitmap))
                graphics.CopyFromScreen(target.left, target.top, 0, 0, new Size(width, height), CopyPixelOperation.SourceCopy);
            bool visible = false;
            for (int y = 0; !visible && y < height; y += 12)
                for (int x = 0; x < width; x += 12)
                    if (bitmap.GetPixel(x, y).ToArgb() != Color.Black.ToArgb()) { visible = true; break; }
            if (!visible) throw new InvalidOperationException("desktop screenshot was blank or protected");
            double scale = Math.Min(1, 2048.0 / Math.Max(width, height));
            using (var output = scale == 1 ? new Bitmap(bitmap) : new Bitmap(bitmap, Math.Max(1, (int)(width * scale)), Math.Max(1, (int)(height * scale))))
            using (var bytes = new MemoryStream()) {
                output.Save(bytes, ImageFormat.Png);
                return new ScreenshotResult { png = Convert.ToBase64String(bytes.ToArray()), width = output.Width, height = output.Height };
            }
        }
    }

    static void Walk(AutomationElement node, int depth, Stopwatch clock, StringBuilder text, ref int remaining, ref int count) {
        if (depth > 24 || remaining-- <= 0 || clock.ElapsedMilliseconds > 2200) return;
        try {
            if (node.Current.IsPassword || node.Current.IsOffscreen) return;
            ControlType type = node.Current.ControlType;
            string name = node.Current.Name ?? "";
            text.Append(type.ProgrammaticName.Substring(12)).Append(": ").AppendLine(name.Substring(0, Math.Min(name.Length, 512)));
            count++;
            if (type == ControlType.Document || type == ControlType.Edit) {
                object pattern;
                if (node.TryGetCurrentPattern(TextPattern.Pattern, out pattern)) {
                    var document = (TextPattern)pattern;
                    foreach (var range in document.GetVisibleRanges()) {
                        if (text.Length >= 16000) break;
                        text.AppendLine(range.GetText(16000 - text.Length));
                    }
                } else if (node.TryGetCurrentPattern(ValuePattern.Pattern, out pattern)) {
                    string value = ((ValuePattern)pattern).Current.Value ?? "";
                    text.AppendLine(value.Substring(0, Math.Min(value.Length, 4096)));
                }
            }
            TreeWalker walker = TreeWalker.ControlViewWalker;
            AutomationElement child = walker.GetFirstChild(node);
            while (child != null && remaining > 0 && text.Length < 16000 && clock.ElapsedMilliseconds <= 2200) {
                Walk(child, depth + 1, clock, text, ref remaining, ref count);
                child = walker.GetNextSibling(child);
            }
        } catch { }
    }

    public static Observation Observe(int[] hostPids, string requested, bool includeDesktopScreenshot) {
        SetThreadDpiAwarenessContext(new IntPtr(-4));
        Target target = Choose(hostPids, requested);
        IntPtr window = ParseHandle(target.key);
        Check(window, target.key);
        Stopwatch clock = Stopwatch.StartNew();
        ScreenshotResult screenshot = target.key == "desktop"
            ? (includeDesktopScreenshot ? DesktopScreenshot(target) : new ScreenshotResult { png = "", width = 1, height = 1 })
            : Screenshot(window);
        long screenshotMs = clock.ElapsedMilliseconds;
        Check(window, target.key);
        var text = new StringBuilder();
        int remaining = 420, count = 0;
        clock.Restart();
        try { Walk(target.key == "desktop" ? AutomationElement.RootElement : AutomationElement.FromHandle(window), 0, clock, text, ref remaining, ref count); } catch { }
        long accessibilityMs = clock.ElapsedMilliseconds;
        Target finalTarget = Check(window, target.key);
        return new Observation {
            target = finalTarget, title = finalTarget.title, controls = text.ToString(), png = screenshot.png,
            screenshotWidth = screenshot.width, screenshotHeight = screenshot.height, controlCount = count,
            screenshotMs = screenshotMs, accessibilityMs = accessibilityMs,
        };
    }

    public static ActionReceipt FocusWindow(string key) {
        Focus(key);
        return new ActionReceipt("focus_window", key);
    }

    static Point ScreenPoint(string key, int x, int y, int imageWidth, int imageHeight, int left, int top, int right, int bottom) {
        Target target = Check(ParseHandle(key), key);
        if (key != "desktop" && (target.left != left || target.top != top || target.right != right || target.bottom != bottom))
            throw new InvalidOperationException("window bounds changed since the screenshot; observe again");
        int targetLeft = key == "desktop" ? left : target.left;
        int targetTop = key == "desktop" ? top : target.top;
        int targetWidth = key == "desktop" ? right - left : target.right - target.left;
        int targetHeight = key == "desktop" ? bottom - top : target.bottom - target.top;
        if (targetWidth <= 0 || targetHeight <= 0) throw new InvalidOperationException("target bounds are invalid");
        int imageW = Math.Max(1, imageWidth), imageH = Math.Max(1, imageHeight);
        if (x < 0 || y < 0 || x >= imageW || y >= imageH) throw new InvalidOperationException("coordinates must be inside the latest screenshot");
        return new Point { x = targetLeft + (int)Math.Floor((double)x * targetWidth / imageW),
            y = targetTop + (int)Math.Floor((double)y * targetHeight / imageH) };
    }

    static void Focus(string key) {
        if (String.Equals(key, "desktop", StringComparison.Ordinal)) return;
        IntPtr window = ParseHandle(key);
        Check(window, key);
        if (!SetForegroundWindow(window)) throw new InvalidOperationException("window activation was rejected");
        BringWindowToTop(window);
        Thread.Sleep(80);
        Check(window, key);
        if (GetForegroundWindow() != window) throw new InvalidOperationException("window did not become foreground");
    }

    static void SendMouse(string key, int x, int y, uint down, uint up, int count) {
        Focus(key);
        if (!SetCursorPos(x, y)) throw new InvalidOperationException("cursor move was rejected");
        if (count < 1 || count > 2) throw new InvalidOperationException("click count is outside the allowed range");
        var inputs = new List<Input>();
        for (int i = 0; i < count; i++) {
            inputs.Add(new Input { type = INPUT_MOUSE, data = new InputUnion { mouse = new MouseInput { dwFlags = down } } });
            inputs.Add(new Input { type = INPUT_MOUSE, data = new InputUnion { mouse = new MouseInput { dwFlags = up } } });
        }
        if (SendInput((uint)inputs.Count, inputs.ToArray(), Marshal.SizeOf(typeof(Input))) != (uint)inputs.Count)
            throw new InvalidOperationException("mouse input was rejected");
    }

    public static ActionReceipt Move(string key, int x, int y, int imageWidth, int imageHeight, int left, int top, int right, int bottom) {
        Point point = ScreenPoint(key, x, y, imageWidth, imageHeight, left, top, right, bottom);
        Focus(key);
        if (!SetCursorPos(point.x, point.y)) throw new InvalidOperationException("cursor move was rejected");
        return new ActionReceipt("move", key, x, y);
    }
    public static ActionReceipt Click(string key, int x, int y, string button, int count, int imageWidth, int imageHeight, int left, int top, int right, int bottom) {
        uint down, up;
        string normalized = (button ?? "left").ToLowerInvariant();
        if (normalized == "left") { down = MOUSEEVENTF_LEFTDOWN; up = MOUSEEVENTF_LEFTUP; }
        else if (normalized == "right") { down = MOUSEEVENTF_RIGHTDOWN; up = MOUSEEVENTF_RIGHTUP; }
        else if (normalized == "middle") { down = MOUSEEVENTF_MIDDLEDOWN; up = MOUSEEVENTF_MIDDLEUP; }
        else throw new InvalidOperationException("unsupported mouse button");
        Point point = ScreenPoint(key, x, y, imageWidth, imageHeight, left, top, right, bottom);
        SendMouse(key, point.x, point.y, down, up, count);
        return new ActionReceipt("click", key, x, y, count);
    }
    public static ActionReceipt Scroll(string key, int x, int y, int delta, int imageWidth, int imageHeight, int left, int top, int right, int bottom) {
        if (delta == 0 || Math.Abs((long)delta) > 4800) throw new InvalidOperationException("scroll amount is outside the allowed range");
        Point point = ScreenPoint(key, x, y, imageWidth, imageHeight, left, top, right, bottom);
        Focus(key);
        if (!SetCursorPos(point.x, point.y)) throw new InvalidOperationException("cursor move was rejected");
        var input = new Input { type = INPUT_MOUSE, data = new InputUnion { mouse = new MouseInput { dwFlags = MOUSEEVENTF_WHEEL, mouseData = (uint)delta } } };
        if (SendInput(1, new[] { input }, Marshal.SizeOf(typeof(Input))) != 1) throw new InvalidOperationException("scroll input was rejected");
        return new ActionReceipt("scroll", key, x, y, delta);
    }
    public static ActionReceipt Drag(string key, int[] xs, int[] ys, string button, int imageWidth, int imageHeight, int left, int top, int right, int bottom) {
        if (xs == null || ys == null || xs.Length != ys.Length || xs.Length < 2 || xs.Length > 32) throw new InvalidOperationException("drag path is invalid");
        var points = new List<Point>();
        for (int i = 0; i < xs.Length; i++) points.Add(ScreenPoint(key, xs[i], ys[i], imageWidth, imageHeight, left, top, right, bottom));
        Focus(key);
        if (!SetCursorPos(points[0].x, points[0].y)) throw new InvalidOperationException("drag start was rejected");
        string normalized = (button ?? "left").ToLowerInvariant();
        uint down = normalized == "left" ? MOUSEEVENTF_LEFTDOWN : normalized == "right" ? MOUSEEVENTF_RIGHTDOWN : normalized == "middle" ? MOUSEEVENTF_MIDDLEDOWN : 0;
        uint up = normalized == "left" ? MOUSEEVENTF_LEFTUP : normalized == "right" ? MOUSEEVENTF_RIGHTUP : normalized == "middle" ? MOUSEEVENTF_MIDDLEUP : 0;
        if (down == 0) throw new InvalidOperationException("unsupported mouse button");
        var start = new Input { type = INPUT_MOUSE, data = new InputUnion { mouse = new MouseInput { dwFlags = down } } };
        if (SendInput(1, new[] { start }, Marshal.SizeOf(typeof(Input))) != 1) throw new InvalidOperationException("drag start was rejected");
        try {
            for (int i = 1; i < xs.Length; i++) {
                if (!SetCursorPos(points[i].x, points[i].y)) throw new InvalidOperationException("drag move was rejected");
                Thread.Sleep(15);
            }
        } finally {
            var end = new Input { type = INPUT_MOUSE, data = new InputUnion { mouse = new MouseInput { dwFlags = up } } };
            if (SendInput(1, new[] { end }, Marshal.SizeOf(typeof(Input))) != 1) throw new InvalidOperationException("drag end was rejected");
        }
        return new ActionReceipt("drag", key, xs[xs.Length - 1], ys[ys.Length - 1], xs.Length);
    }

    static bool IsExtended(string key) {
        string value = (key ?? "").ToLowerInvariant();
        return value.StartsWith("arrow") || value == "delete" || value == "insert" || value == "home" || value == "end" || value == "pageup" || value == "pagedown" || value == "win" || value == "meta";
    }
    static ushort VirtualKey(string key) {
        string value = (key ?? "").Trim();
        if (value.Length == 1) {
            char c = Char.ToUpperInvariant(value[0]);
            if ((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) return (ushort)c;
        }
        string normalized = value.ToLowerInvariant().Replace("_", "").Replace("-", "").Replace(" ", "");
        var map = new Dictionary<string, ushort>(StringComparer.OrdinalIgnoreCase) {
            { "enter", 0x0D }, { "return", 0x0D }, { "tab", 0x09 }, { "escape", 0x1B }, { "esc", 0x1B },
            { "backspace", 0x08 }, { "delete", 0x2E }, { "insert", 0x2D }, { "space", 0x20 },
            { "arrowleft", 0x25 }, { "left", 0x25 }, { "arrowup", 0x26 }, { "up", 0x26 },
            { "arrowright", 0x27 }, { "right", 0x27 }, { "arrowdown", 0x28 }, { "down", 0x28 },
            { "home", 0x24 }, { "end", 0x23 }, { "pageup", 0x21 }, { "pagedown", 0x22 },
            { "f1", 0x70 }, { "f2", 0x71 }, { "f3", 0x72 }, { "f4", 0x73 }, { "f5", 0x74 }, { "f6", 0x75 },
            { "f7", 0x76 }, { "f8", 0x77 }, { "f9", 0x78 }, { "f10", 0x79 }, { "f11", 0x7A }, { "f12", 0x7B },
            { "control", 0x11 }, { "ctrl", 0x11 }, { "shift", 0x10 }, { "alt", 0x12 }, { "win", 0x5B }, { "meta", 0x5B },
        };
        ushort code;
        if (!map.TryGetValue(normalized, out code)) throw new InvalidOperationException("unsupported key");
        return code;
    }
    static Input KeyInput(ushort key, bool up) {
        uint flags = up ? KEYEVENTF_KEYUP : 0;
        return new Input { type = INPUT_KEYBOARD, data = new InputUnion { keyboard = new KeyboardInput { wVk = key, dwFlags = flags } } };
    }
    static Input UnicodeInput(char character, bool up) {
        return new Input { type = INPUT_KEYBOARD, data = new InputUnion { keyboard = new KeyboardInput { wScan = character, dwFlags = KEYEVENTF_UNICODE | (up ? KEYEVENTF_KEYUP : 0) } } };
    }
    static void SendKeys(string key, string[] keys) {
        Focus(key);
        if (keys == null || keys.Length < 1 || keys.Length > 4) throw new InvalidOperationException("hotkey must contain between 1 and 4 keys");
        var inputs = new List<Input>();
        for (int i = 0; i < keys.Length; i++) {
            ushort code = VirtualKey(keys[i]);
            inputs.Add(KeyInput(code, false));
        }
        for (int i = keys.Length - 1; i >= 0; i--) inputs.Add(KeyInput(VirtualKey(keys[i]), true));
        if (SendInput((uint)inputs.Count, inputs.ToArray(), Marshal.SizeOf(typeof(Input))) != (uint)inputs.Count) throw new InvalidOperationException("keyboard input was rejected");
    }
    public static ActionReceipt Key(string key, string name) {
        SendKeys(key, new[] { name });
        return new ActionReceipt("key", key, 0, 0, 1);
    }
    public static ActionReceipt Hotkey(string key, string[] keys) {
        SendKeys(key, keys);
        return new ActionReceipt("hotkey", key, 0, 0, keys == null ? 0 : keys.Length);
    }
    public static ActionReceipt TypeText(string key, string text) {
        Focus(key);
        if (text == null || text.Length > 4000) throw new InvalidOperationException("text is empty or exceeds the 4000 character limit");
        var inputs = new List<Input>();
        foreach (char character in text) {
            inputs.Add(UnicodeInput(character, false));
            inputs.Add(UnicodeInput(character, true));
        }
        if (inputs.Count > 0 && SendInput((uint)inputs.Count, inputs.ToArray(), Marshal.SizeOf(typeof(Input))) != (uint)inputs.Count)
            throw new InvalidOperationException("text input was rejected");
        return new ActionReceipt("type", key, 0, 0, text.Length);
    }
}
"@

while ($true) {
  $line = [Console]::ReadLine()
  if ($null -eq $line) { break }
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  try {
    $request = $line | ConvertFrom-Json
    $hostPids = [int[]]$request.hostPids
    $result = switch ([string]$request.operation) {
      'list_windows' { break }
      'observe' { [ComputerUseDesktopNative]::Observe($hostPids, [string]$request.targetId, [bool]$request.includeDesktopScreenshot); break }
      'focus_window' { [ComputerUseDesktopNative]::FocusWindow([string]$request.targetId); break }
      'move' { [ComputerUseDesktopNative]::Move([string]$request.targetId, [int]$request.x, [int]$request.y, [int]$request.imageWidth, [int]$request.imageHeight, [int]$request.expectedBounds.left, [int]$request.expectedBounds.top, [int]$request.expectedBounds.right, [int]$request.expectedBounds.bottom); break }
      'click' { [ComputerUseDesktopNative]::Click([string]$request.targetId, [int]$request.x, [int]$request.y, [string]$request.button, [int]$request.count, [int]$request.imageWidth, [int]$request.imageHeight, [int]$request.expectedBounds.left, [int]$request.expectedBounds.top, [int]$request.expectedBounds.right, [int]$request.expectedBounds.bottom); break }
      'scroll' { [ComputerUseDesktopNative]::Scroll([string]$request.targetId, [int]$request.x, [int]$request.y, [int]$request.delta, [int]$request.imageWidth, [int]$request.imageHeight, [int]$request.expectedBounds.left, [int]$request.expectedBounds.top, [int]$request.expectedBounds.right, [int]$request.expectedBounds.bottom); break }
      'drag' {
        $xs = @($request.points | ForEach-Object { [int]$_.x })
        $ys = @($request.points | ForEach-Object { [int]$_.y })
        [ComputerUseDesktopNative]::Drag([string]$request.targetId, $xs, $ys, [string]$request.button, [int]$request.imageWidth, [int]$request.imageHeight, [int]$request.expectedBounds.left, [int]$request.expectedBounds.top, [int]$request.expectedBounds.right, [int]$request.expectedBounds.bottom); break
      }
      'type' { [ComputerUseDesktopNative]::TypeText([string]$request.targetId, [string]$request.text); break }
      'key' { [ComputerUseDesktopNative]::Key([string]$request.targetId, [string]$request.key); break }
      'hotkey' { [ComputerUseDesktopNative]::Hotkey([string]$request.targetId, @($request.keys | ForEach-Object { [string]$_ })); break }
      default { throw "unsupported computer use operation: $($request.operation)" }
    }
    if ([string]$request.operation -eq 'list_windows') {
      $response = @{ ok = $true; result = [ComputerUseDesktopNative]::List($hostPids).ToArray() }
    } else {
      $response = @{ ok = $true; result = $result }
    }
  } catch {
    $response = @{ ok = $false; error = $_.Exception.Message }
  }
  [Console]::WriteLine((ConvertTo-Json -InputObject $response -Compress -Depth 12))
  [Console]::Out.Flush()
}

