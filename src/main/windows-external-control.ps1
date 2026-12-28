$ErrorActionPreference = 'Stop'
$request = [Console]::ReadLine() | ConvertFrom-Json
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
$references = @([System.Windows.Automation.AutomationElement].Assembly.Location,
  [System.Windows.Automation.ControlType].Assembly.Location, [System.Windows.Rect].Assembly.Location, 'System.dll')
Add-Type -ReferencedAssemblies $references -TypeDefinition @"
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Automation;
using System.Collections.Generic;
using System.Globalization;
using System.Text.RegularExpressions;

public static class WindowInputProbe {
    public class Snapshot {
        public string targetId, windowHandle, title, focusHandle, className, automationId, text;
        public int processId, threadId, focusThreadId, caret, selectionStart, selectionEnd;
        public bool foreground, visible, enabled, editable, password;
    }
    public class Receipt { public string state; }
    [StructLayout(LayoutKind.Sequential)] struct Gui {
        public int size, flags;
        public IntPtr active, focus, capture, menu, move, caret;
        public int left, top, right, bottom;
    }
    [DllImport("user32")] static extern bool IsWindow(IntPtr window);
    [DllImport("user32")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32")] static extern bool IsWindowEnabled(IntPtr window);
    [DllImport("user32")] static extern bool IsIconic(IntPtr window);
    [DllImport("user32")] static extern int GetWindowThreadProcessId(IntPtr window, out int pid);
    [DllImport("user32", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int size);
    [DllImport("user32", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder name, int size);
    [DllImport("user32")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32")] static extern bool GetGUIThreadInfo(int thread, ref Gui info);
    [DllImport("user32")] static extern IntPtr GetAncestor(IntPtr window, int flag);
    [DllImport("user32", EntryPoint="GetWindowLongW")] static extern int GetStyle(IntPtr window, int index);
    [DllImport("user32", EntryPoint="SendMessageTimeoutW", ExactSpelling=true)]
    static extern IntPtr Send(IntPtr field, int message, IntPtr w, IntPtr l, int flags, int ms, out IntPtr result);
    [DllImport("user32", EntryPoint="SendMessageTimeoutW", ExactSpelling=true, CharSet=CharSet.Unicode)]
    static extern IntPtr Read(IntPtr field, int message, IntPtr w, [Out] StringBuilder text, int flags, int ms, out IntPtr result);
    const int messageFlags = 0x22;
    const int WM_GETTEXT = 0xD, WM_GETTEXTLENGTH = 0xE, EM_GETSEL = 0xB0, WM_CHAR = 0x102;

    static IntPtr Number(string value) { return new IntPtr(long.Parse(value, CultureInfo.InvariantCulture)); }
    static string ClassName(IntPtr window) {
        var name = new StringBuilder(128);
        if (GetClassName(window, name, name.Capacity) <= 0) throw new InvalidOperationException();
        return name.ToString();
    }
    public static bool IsSupportedClass(string name) {
        return String.Equals(name, "Edit", StringComparison.OrdinalIgnoreCase) ||
            String.Equals(name, "RichEdit20W", StringComparison.OrdinalIgnoreCase) ||
            String.Equals(name, "RichEdit50W", StringComparison.OrdinalIgnoreCase) ||
            String.Equals(name, "RichEditD2D", StringComparison.OrdinalIgnoreCase) ||
            String.Equals(name, "RichEditD2DPT", StringComparison.OrdinalIgnoreCase) ||
            Regex.IsMatch(name, @"^WindowsForms\d+\.EDIT(?:\.[A-Za-z0-9_-]+)+$",
                RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    }
    static string Identity(IntPtr window, string targetId, out int pid, out int thread, out string title) {
        pid = 0; thread = GetWindowThreadProcessId(window, out pid); title = "";
        if (!IsWindow(window) || thread == 0 || !IsWindowVisible(window) || IsIconic(window) || !IsWindowEnabled(window))
            throw new InvalidOperationException();
        var caption = new StringBuilder(1024);
        int length = GetWindowText(window, caption, caption.Capacity);
        if (length <= 0 || length >= caption.Capacity - 1) throw new InvalidOperationException();
        title = caption.ToString();
        using (var process = Process.GetProcessById(pid)) {
            string actual = window.ToInt64().ToString(CultureInfo.InvariantCulture) + ":" + pid.ToString(CultureInfo.InvariantCulture) + ":" +
                thread.ToString(CultureInfo.InvariantCulture) + ":" + process.StartTime.ToFileTimeUtc().ToString(CultureInfo.InvariantCulture);
            if (!String.Equals(actual, targetId, StringComparison.Ordinal)) throw new InvalidOperationException();
        }
        return title;
    }
    static IntPtr Focus(IntPtr window, int thread) {
        if (GetForegroundWindow() != window) throw new InvalidOperationException();
        var info = new Gui(); info.size = Marshal.SizeOf(typeof(Gui));
        if (!GetGUIThreadInfo(thread, ref info) || info.active != window || info.focus == IntPtr.Zero ||
            (info.flags & 30) != 0 || info.menu != IntPtr.Zero) throw new InvalidOperationException();
        IntPtr focus = info.focus;
        int owner;
        int focusThread = GetWindowThreadProcessId(focus, out owner);
        if (GetAncestor(focus, 2) != window || focusThread == 0 || !IsWindowVisible(focus) ||
            !IsWindowEnabled(focus) || owner != GetWindowProcess(window)) throw new InvalidOperationException();
        if (focusThread != thread) {
            var childInfo = new Gui(); childInfo.size = Marshal.SizeOf(typeof(Gui));
            if (!GetGUIThreadInfo(focusThread, ref childInfo) || childInfo.active != window || childInfo.focus != focus ||
                (childInfo.flags & 30) != 0 || childInfo.menu != IntPtr.Zero) throw new InvalidOperationException();
        }
        return focus;
    }
    static int GetWindowProcess(IntPtr window) { int pid; GetWindowThreadProcessId(window, out pid); return pid; }
    static bool Accessible(IntPtr focus, int pid, out bool password, out string automationId) {
        password = true; automationId = "";
        try {
            var element = AutomationElement.FromHandle(focus);
            if (element == null) return false;
            var info = element.Current;
            password = info.IsPassword;
            automationId = info.AutomationId ?? "";
            if (info.ProcessId != pid || info.IsPassword || !info.IsEnabled || info.IsOffscreen ||
                (info.ControlType != ControlType.Edit && info.ControlType != ControlType.Document)) return false;
            if (info.HasKeyboardFocus) return true;
            var focused = AutomationElement.FocusedElement;
            return focused != null && focused.Current.ProcessId == pid && Automation.Compare(element, focused);
        } catch (ElementNotAvailableException) { return false; }
          catch (InvalidOperationException) { return false; }
          catch (System.Runtime.InteropServices.COMException) { return false; }
    }
    static long Query(IntPtr field, int message) {
        IntPtr result;
        return Send(field, message, IntPtr.Zero, IntPtr.Zero, messageFlags, 200, out result) == IntPtr.Zero ? -1 : result.ToInt64();
    }
    static int NativeToTextOffset(string text, int position, bool rich) {
        if (position < 0) return -1;
        if (!rich) return position <= text.Length ? position : -1;
        int units = 0, offset = 0;
        while (offset < text.Length && units < position) {
            if (text[offset] == '\r' && offset + 1 < text.Length && text[offset + 1] == '\n') offset += 2;
            else offset++;
            units++;
        }
        return units == position ? offset : -1;
    }
    static Snapshot Read(string targetId) {
        int pid, thread; string title;
        IntPtr window = Number(targetId.Split(':')[0]);
        Identity(window, targetId, out pid, out thread, out title);
        IntPtr focus = Focus(window, thread);
        string name = ClassName(focus);
        if (!IsSupportedClass(name) || (GetStyle(focus, -16) & 0x820) != 0) throw new InvalidOperationException();
        bool password; string automationId;
        if (!Accessible(focus, pid, out password, out automationId) || password) throw new InvalidOperationException();
        long length = Query(focus, WM_GETTEXTLENGTH);
        if (length < 0 || length > 4096) throw new InvalidOperationException();
        var value = new StringBuilder((int)length + 1);
        IntPtr result;
        if (Read(focus, WM_GETTEXT, new IntPtr(value.Capacity), value, messageFlags, 200, out result) == IntPtr.Zero ||
            result.ToInt64() != length || value.Length != length) throw new InvalidOperationException();
        long packed = Query(focus, EM_GETSEL);
        if (packed < 0) throw new InvalidOperationException();
        uint pair = unchecked((uint)packed);
        int nativeStart = (int)(pair & 0xffff), nativeEnd = (int)((pair >> 16) & 0xffff);
        bool rich = name.IndexOf("RichEdit", StringComparison.OrdinalIgnoreCase) >= 0;
        int start = NativeToTextOffset(value.ToString(), nativeStart, rich);
        int end = NativeToTextOffset(value.ToString(), nativeEnd, rich);
        if (start < 0 || end < 0 || start > end) throw new InvalidOperationException();
        int focusProcess;
        int focusThread = GetWindowThreadProcessId(focus, out focusProcess);
        if (focusThread == 0 || focusProcess != pid) throw new InvalidOperationException();
        return new Snapshot { targetId = targetId, windowHandle = window.ToInt64().ToString(CultureInfo.InvariantCulture),
            processId = pid, threadId = thread, title = title, focusHandle = focus.ToInt64().ToString(CultureInfo.InvariantCulture),
            focusThreadId = focusThread, className = name, automationId = automationId,
            text = value.ToString(), caret = end, selectionStart = start, selectionEnd = end, foreground = true,
            visible = true, enabled = true, editable = true, password = false };
    }
    static bool SameControl(Snapshot before, Snapshot current) {
        return before.targetId == current.targetId && before.windowHandle == current.windowHandle &&
            before.processId == current.processId && before.threadId == current.threadId &&
            before.focusHandle == current.focusHandle && before.focusThreadId == current.focusThreadId &&
            before.className == current.className && before.automationId == current.automationId;
    }
    static void SendCharacter(IntPtr focus, char value) {
        IntPtr result;
        if (Send(focus, WM_CHAR, new IntPtr((int)value), new IntPtr(1), messageFlags, 250, out result) == IntPtr.Zero)
            throw new InvalidOperationException();
    }
    public static Snapshot Observe(string targetId) { return Read(targetId); }
    static Receipt TypeTextLocked(string targetId, Snapshot baseline, string text) {
        if (baseline == null || text == null || text.Length == 0 || text.Length > 32 || baseline.targetId != targetId ||
            baseline.selectionStart != baseline.selectionEnd || baseline.caret != baseline.selectionEnd) throw new InvalidOperationException();
        for (int i = 0; i < text.Length; i++) if (Char.IsControl(text[i]) || Char.IsSurrogate(text[i])) throw new InvalidOperationException();
        Snapshot initial = Read(targetId);
        if (!SameControl(baseline, initial) || baseline.text != initial.text || baseline.caret != initial.caret ||
            baseline.selectionStart != initial.selectionStart || baseline.selectionEnd != initial.selectionEnd) throw new InvalidOperationException();
        string expected = baseline.text;
        int caret = baseline.caret;
        IntPtr focus = Number(baseline.focusHandle);
        for (int i = 0; i < text.Length; i++) {
            Snapshot before = Read(targetId);
            if (!SameControl(baseline, before) || before.text != expected || before.caret != caret ||
                before.selectionStart != caret || before.selectionEnd != caret) throw new InvalidOperationException();
            SendCharacter(focus, text[i]);
            expected = expected.Substring(0, caret) + text[i] + expected.Substring(caret);
            caret++;
            Snapshot after = Read(targetId);
            if (!SameControl(baseline, after) || after.text != expected || after.caret != caret ||
                after.selectionStart != caret || after.selectionEnd != caret) throw new InvalidOperationException();
        }
        return new Receipt { state = "verified" };
    }
    public static Receipt TypeText(string targetId, Snapshot baseline, string text) {
        using (var mutex = new System.Threading.Mutex(false, @"Local\Codey.ComputerUse.Desktop")) {
            bool acquired = false;
            try { acquired = mutex.WaitOne(0); }
            catch (System.Threading.AbandonedMutexException) { acquired = true; }
            if (!acquired) throw new InvalidOperationException();
            try { return TypeTextLocked(targetId, baseline, text); }
            finally { mutex.ReleaseMutex(); }
        }
    }
}
"@
try {
  if ($request.operation -eq 'observe') {
    $snapshot = [WindowInputProbe]::Observe([string]$request.targetId)
    [Console]::Write((ConvertTo-Json -InputObject $snapshot -Compress -Depth 4))
  } elseif ($request.operation -eq 'typeText') {
    $snapshot = New-Object WindowInputProbe+Snapshot
    foreach ($name in @('targetId','windowHandle','title','focusHandle','className','automationId','text')) { $snapshot.$name = [string]$request.snapshot.$name }
    foreach ($name in @('processId','threadId','focusThreadId','caret','selectionStart','selectionEnd')) { $snapshot.$name = [int]$request.snapshot.$name }
    foreach ($name in @('foreground','visible','enabled','editable','password')) { $snapshot.$name = [bool]$request.snapshot.$name }
    $receipt = [WindowInputProbe]::TypeText([string]$request.targetId, $snapshot, [string]$request.text)
    [Console]::Write((ConvertTo-Json -InputObject $receipt -Compress -Depth 3))
  } else { throw 'Unsupported operation' }
} catch {
  [Console]::Error.WriteLine('External control rejected.')
  exit 3
}
