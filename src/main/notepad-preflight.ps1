$request = [Console]::ReadLine() | ConvertFrom-Json
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
$references = @([System.Windows.Automation.AutomationElement].Assembly.Location,
  [System.Windows.Automation.ControlType].Assembly.Location, [System.Windows.Rect].Assembly.Location, 'System.dll')
Add-Type -ReferencedAssemblies $references -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;

public static class NotepadProbe {
    public class Target {
        public string key, title, app;
        public int pid;
    }
    [StructLayout(LayoutKind.Sequential)] struct Gui {
        public int size, flags;
        public IntPtr active, focus, capture, menu, move, caret;
        public int left, top, right, bottom;
    }
    delegate bool WindowCallback(IntPtr window, IntPtr param);
    [DllImport("user32")] static extern bool EnumWindows(WindowCallback callback, IntPtr param);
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
    [DllImport("dwmapi")] static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out int value, int size);
    [DllImport("kernel32", CharSet=CharSet.Unicode, ExactSpelling=true)]
    static extern int GetPackageFamilyName(IntPtr process, ref int size, StringBuilder name);

    // All messages are below WM_USER. Only address the bound editor, never the
    // foreground queue. Abort on a hung/destroyed window; do not retry a send.
    const int messageFlags = 0x22; // SMTO_ABORTIFHUNG | SMTO_ERRORONEXIT
    [DllImport("user32", EntryPoint="SendMessageTimeoutW", ExactSpelling=true)]
    static extern IntPtr Send(IntPtr field, int message, IntPtr w, IntPtr l, int flags, int ms, out IntPtr result);
    [DllImport("user32", EntryPoint="SendMessageTimeoutW", ExactSpelling=true, CharSet=CharSet.Unicode)]
    static extern IntPtr Read(IntPtr field, int message, IntPtr w, [Out] StringBuilder text, int flags, int ms, out IntPtr result);
    static long Query(IntPtr field, int message) {
        IntPtr result;
        return Send(field, message, IntPtr.Zero, IntPtr.Zero, messageFlags, 150, out result) == IntPtr.Zero
            ? -1 : result.ToInt64();
    }
    const char sample = '\u9a8c';
    static bool SendSample(IntPtr field) {
        IntPtr result;
        return Send(field, 0x102, new IntPtr((int)sample), new IntPtr(1), messageFlags, 250, out result) != IntPtr.Zero;
    }
    static bool ReadSample(IntPtr field) {
        IntPtr result;
        var text = new StringBuilder(3);
        return Read(field, 0xD, new IntPtr(text.Capacity), text, messageFlags, 150, out result) != IntPtr.Zero &&
            result.ToInt64() == 1 && text.Length == 1 && text[0] == sample;
    }
    static bool RequestPermit() {
        Console.WriteLine("ready");
        return Console.ReadLine() == "commit";
    }
    static bool RequestPermit(int step) {
        Console.WriteLine("ready:" + step);
        return Console.ReadLine() == "commit:" + step;
    }
    static bool AcknowledgeStep(int step, bool last) {
        Console.WriteLine("step:" + step);
        return last || Console.ReadLine() == "next:" + step;
    }
    static bool SendReturnOnce(IntPtr field) {
        IntPtr result;
        if (ClassName(field).IndexOf("RichEdit", StringComparison.OrdinalIgnoreCase) >= 0) {
            if (Send(field, 0x100, new IntPtr(0x0D), new IntPtr(1), messageFlags, 250, out result) == IntPtr.Zero) return false;
            return Send(field, 0x101, new IntPtr(0x0D), new IntPtr(unchecked((int)0xC0000001)), messageFlags, 250, out result) != IntPtr.Zero;
        }
        return Send(field, 0x102, new IntPtr(0x0D), new IntPtr(1), messageFlags, 250, out result) != IntPtr.Zero;
    }
    static bool SendTextOnce(IntPtr field, string text) {
        foreach (char value in text) {
            if (value == '\r') {
                if (!SendReturnOnce(field)) return false;
                continue;
            }
            IntPtr result;
            if (Send(field, 0x102, new IntPtr((int)value), new IntPtr(1), messageFlags, 250, out result) == IntPtr.Zero) return false;
        }
        return true;
    }
    static bool ReadExact(IntPtr field, string expected) {
        var text = new StringBuilder(expected.Length + 2);
        IntPtr result;
        return Read(field, 0xD, new IntPtr(text.Capacity), text, messageFlags, 150, out result) != IntPtr.Zero &&
            result.ToInt64() == expected.Length && text.ToString() == expected;
    }
    static int CaretPosition(IntPtr field, string text) {
        int position = text.Length;
        if (ClassName(field).IndexOf("RichEdit", StringComparison.OrdinalIgnoreCase) >= 0) {
            for (int i = 0; i + 1 < text.Length; i++) if (text[i] == '\r' && text[i + 1] == '\n') position--;
        }
        return position;
    }
    static bool CaretAtPosition(IntPtr field, int position) {
        return Query(field, selection) == (position * 0x10001L);
    }
    static bool CaretAt(IntPtr field, string text) {
        return CaretAtPosition(field, CaretPosition(field, text));
    }
    const string replaceBefore = "验收甲\r\n编号 731";
    const string replaceAfter = "验收乙\r\n编号 731";
    static string ReplaceSourceIssue(IntPtr field) {
        long length = Query(field, textLength);
        if (length < 0) return "unreadable";
        if (length != replaceBefore.Length || !ReadExact(field, replaceBefore)) return "notEmpty";
        return CaretAt(field, replaceBefore) ? null : "unreadable";
    }
    static bool SelectRange(IntPtr field, int start, int end) {
        IntPtr result;
        long expected = ((long)end << 16) | (uint)start;
        return Send(field, 0xB1, new IntPtr(start), new IntPtr(end), messageFlags, 150, out result) != IntPtr.Zero &&
            Query(field, selection) == expected;
    }
    static bool ReplaceSelectionReady(IntPtr field) {
        long expected = ((long)3 << 16) | (uint)2;
        return Query(field, textLength) == replaceBefore.Length && ReadExact(field, replaceBefore) &&
            Query(field, selection) == expected;
    }
    static string ClassName(IntPtr window) {
        var name = new StringBuilder(128);
        GetClassName(window, name, name.Capacity);
        return name.ToString();
    }
    static bool IsNotepad(Process process) {
        if (!String.Equals(process.ProcessName, "Notepad", StringComparison.OrdinalIgnoreCase)) return false;
        string path = process.MainModule.FileName;
        string windows = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
        foreach (string folder in new string[] { "", "System32", "SysWOW64" }) {
            if (String.Equals(path, Path.Combine(windows, folder, "notepad.exe"), StringComparison.OrdinalIgnoreCase)) return true;
        }
        int size = 256;
        var family = new StringBuilder(size);
        return GetPackageFamilyName(process.Handle, ref size, family) == 0 &&
            family.ToString() == "Microsoft.WindowsNotepad_8wekyb3d8bbwe";
    }
    static Target Identify(IntPtr window) {
        int pid, cloaked;
        if (!IsWindowVisible(window) || IsIconic(window) || !IsWindowEnabled(window) || ClassName(window) != "Notepad" ||
            DwmGetWindowAttribute(window, 14, out cloaked, 4) != 0 || cloaked != 0) return null;
        int thread = GetWindowThreadProcessId(window, out pid);
        var title = new StringBuilder(1024);
        int length = GetWindowText(window, title, title.Capacity);
        if (thread == 0 || length == 0 || length == title.Capacity - 1) return null;
        using (var p = Process.GetProcessById(pid)) {
            if (!IsNotepad(p)) return null;
            return new Target { title = title.ToString(), app = p.ProcessName, pid = pid,
                key = window.ToInt64() + ":" + pid + ":" + thread + ":" + p.StartTime.ToFileTimeUtc() };
        }
    }
    public static List<Target> List() {
        var targets = new List<Target>();
        EnumWindows(delegate(IntPtr window, IntPtr unused) {
            try {
                var target = Identify(window);
                if (target != null) targets.Add(target);
            } catch (Exception) { /* Skip unavailable windows. */ }
            return true;
        }, IntPtr.Zero);
        return targets;
    }
    static string Focus(int thread, IntPtr window, out IntPtr field) {
        field = IntPtr.Zero;
        var info = new Gui { size = Marshal.SizeOf(typeof(Gui)) };
        if (!GetGUIThreadInfo(thread, ref info) || info.active != window || info.focus == IntPtr.Zero) return "noFocus";
        if ((info.flags & 30) != 0 || info.menu != IntPtr.Zero) return "menuActive";
        field = info.focus;
        return null;
    }
    static string Editor(IntPtr window, int pid, out IntPtr field, out int fieldThread) {
        field = IntPtr.Zero;
        fieldThread = 0;
        int owner;
        int thread = GetWindowThreadProcessId(window, out owner);
        if (thread == 0 || owner != pid || GetForegroundWindow() != window) return "noFocus";
        string issue = Focus(thread, window, out field);
        if (issue != null) return issue;
        if (GetAncestor(field, 2) != window) return "wrongRoot";
        fieldThread = GetWindowThreadProcessId(field, out owner);
        if (fieldThread == 0 || owner != pid) return "wrongProcess";
        if (!IsWindowEnabled(field)) return "disabledField";
        if (!IsWindowVisible(field)) return "hiddenField";
        // A child can have a different UI thread. Require both threads to agree on
        // the active window and exact focused HWND; never search for another editor.
        if (fieldThread != thread) {
            IntPtr other;
            issue = Focus(fieldThread, window, out other);
            if (issue == "menuActive") return issue;
            if (issue != null || other != field) return "threadFocus";
        }
        string name = ClassName(field);
        if (!String.Equals(name, "Edit", StringComparison.OrdinalIgnoreCase) &&
            !String.Equals(name, "RichEditD2DPT", StringComparison.OrdinalIgnoreCase) &&
            !String.Equals(name, "RichEditD2D", StringComparison.OrdinalIgnoreCase)) return "notEditor";
        int style = GetStyle(field, -16);
        if ((style & 0x820) != 0) return "protectedEditor"; // ES_PASSWORD or ES_READONLY
        if ((style & 4) == 0) return "notMultiline";
        return null;
    }
    static string Accessible(IntPtr field, int pid) {
        try {
            var element = AutomationElement.FromHandle(field);
            if (element == null) return "uiaUnavailable";
            var info = element.Current;
            if (info.ProcessId != pid || info.IsPassword || !info.IsEnabled || info.IsOffscreen) return "uiaState";
            if (info.ControlType != ControlType.Document && info.ControlType != ControlType.Edit) return "uiaRole";
            if (info.HasKeyboardFocus) return null;
            // Some providers expose focus via GetFocusedElement rather than the HWND proxy's flag.
            // Require the very same UIA element, not another control in the same window.
            var focused = AutomationElement.FocusedElement;
            return focused != null && focused.Current.ProcessId == pid && Automation.Compare(element, focused)
                ? null : "uiaFocus";
        } catch (ElementNotAvailableException) { return "uiaUnavailable"; }
          catch (InvalidOperationException) { return "uiaUnavailable"; }
          catch (COMException) { return "uiaUnavailable"; }
    }
    const int textLength = 0xE, selection = 0xB0; // WM_GETTEXTLENGTH, EM_GETSEL
    static string Empty(IntPtr field) {
        long length = Query(field, textLength);
        if (length > 0) return "notEmpty";
        return length == 0 && Query(field, selection) == 0 ? null : "unreadable";
    }
    static bool StillFocused(IntPtr window, Target target, IntPtr bound, int thread) {
        IntPtr field;
        int current;
        return Editor(window, target.pid, out field, out current) == null && field == bound && current == thread;
    }
    static string Single(IntPtr window, Target target, IntPtr bound, int thread, Stopwatch clock, long last) {
        // Never arm a delayed write at startup. EOF (including parent death) is not a permit.
        if (!RequestPermit()) return "lost";
        var before = Identify(window);
        if (before == null || before.key != target.key || before.title != target.title) return "changed";
        if (!StillFocused(window, target, bound, thread) || Accessible(bound, target.pid) != null) return "lost";
        string issue = Empty(bound);
        if (issue != null) return issue;
        if (!StillFocused(window, target, bound, thread) || clock.ElapsedMilliseconds - last > 250) return "lost";
        // This is the only write. From here on, every inconclusive outcome is terminal.
        if (!SendSample(bound)) return "uncertain";
        // Notepad may mark the title dirty or derive it from the first line.
        var after = Identify(window);
        if (after == null || after.key != target.key || !StillFocused(window, target, bound, thread) ||
            Accessible(bound, target.pid) != null || Query(bound, textLength) != 1 || !ReadSample(bound) ||
            Query(bound, selection) != 0x10001 || !StillFocused(window, target, bound, thread)) return "uncertain";
        return "verified";
    }
    static string Sequence(IntPtr window, Target target, IntPtr bound, int thread, bool takeover) {
        string[] chunks = takeover
            ? new string[] { "1", "\r", "2", "\r", "3", "\r", "4", "\r", "5", "\r", "6", "\r", "7", "\r", "8", "\r", "9", "\r", "10" }
            : new string[] { "验收甲", "\r", "编号 731" };
        string expected = "";
        // Each step needs a new parent permit and the exact prior readback.
        for (int step = 1; step <= chunks.Length; step++) {
            if (!RequestPermit(step)) return "lost";
            var current = Identify(window);
            if (current == null || current.key != target.key || (step == 1 && current.title != target.title)) return step == 1 ? "changed" : "uncertain";
            if (!StillFocused(window, target, bound, thread) || Accessible(bound, target.pid) != null) return step == 1 ? "lost" : "uncertain";
            if (step == 1) {
                string issue = Empty(bound);
                if (issue != null) return issue;
            } else if (!ReadExact(bound, expected) || !CaretAt(bound, expected)) return "uncertain";
            if (!StillFocused(window, target, bound, thread) || Accessible(bound, target.pid) != null) return step == 1 ? "lost" : "uncertain";
            string chunk = chunks[step - 1];
            if (!SendTextOnce(bound, chunk)) return "uncertain";
            expected += chunk == "\r" ? "\r\n" : chunk;
            var after = Identify(window);
            if (after == null || after.key != target.key || !StillFocused(window, target, bound, thread) ||
                Accessible(bound, target.pid) != null || Query(bound, textLength) != expected.Length ||
                !ReadExact(bound, expected) || !CaretAt(bound, expected) || !StillFocused(window, target, bound, thread)) return "uncertain";
            if (!AcknowledgeStep(step, step == chunks.Length)) return "lost";
        }
        return "verified";
    }
    static string Replace(IntPtr window, Target target, IntPtr bound, int thread) {
        if (!RequestPermit()) return "lost";
        var before = Identify(window);
        if (before == null || before.key != target.key || !StillFocused(window, target, bound, thread) || Accessible(bound, target.pid) != null) return "lost";
        string issue = ReplaceSourceIssue(bound);
        if (issue != null) return issue;
        if (!StillFocused(window, target, bound, thread) || Accessible(bound, target.pid) != null) return "lost";
        // Select only the fixed third character. Immediately before writing, verify
        // the original document and selection still match; user edits during the
        // selection/focus transition must not be overwritten.
        if (!SelectRange(bound, 2, 3)) return "uncertain";
        var selectedTarget = Identify(window);
        if (selectedTarget == null || selectedTarget.key != target.key ||
            !StillFocused(window, target, bound, thread) || Accessible(bound, target.pid) != null ||
            !ReplaceSelectionReady(bound) || !StillFocused(window, target, bound, thread)) return "uncertain";
        if (!SendTextOnce(bound, "乙")) return "uncertain";
        var after = Identify(window);
        if (after == null || after.key != target.key || !StillFocused(window, target, bound, thread) ||
            Accessible(bound, target.pid) != null || Query(bound, textLength) != replaceAfter.Length ||
            !ReadExact(bound, replaceAfter) || !CaretAtPosition(bound, 3) ||
            !StillFocused(window, target, bound, thread)) return "uncertain";
        return "verified";
    }
    // EM_GETSEL counts a RichEdit CRLF as one unit; WM_GETTEXT returns both.
    // Keep the bounded document and its UTF-16 offset inside the helper only.
    static string InsertionPoint(IntPtr field, int extra, out string text, out int offset) {
        text = null;
        offset = -1;
        long length = Query(field, textLength);
        if (length < 0) return "unreadable";
        if (length > 4096 - extra) return "tooLong";
        var buffer = new StringBuilder((int)length + 2);
        IntPtr result;
        if (Read(field, 0xD, new IntPtr(buffer.Capacity), buffer, messageFlags, 150, out result) == IntPtr.Zero ||
            result.ToInt64() != length || buffer.Length != length) return "unreadable";
        text = buffer.ToString();
        long packed = Query(field, selection);
        int position = (int)(packed & 0xffff);
        if (packed != position * 0x10001L || position > length) return "unreadable";
        offset = position;
        string name = ClassName(field);
        if (name.Length == 0) return "unreadable";
        if (name.IndexOf("RichEdit", StringComparison.OrdinalIgnoreCase) >= 0) {
            for (int i = 0; i < offset && i + 1 < text.Length; i++) {
                if (text[i] == '\r' && text[i + 1] == '\n') { offset++; i++; }
            }
        }
        if (offset > length || (offset > 0 && offset < length &&
            (Char.IsSurrogatePair(text, offset - 1) || (text[offset - 1] == '\r' && text[offset] == '\n')))) return "unreadable";
        return null;
    }
    static bool ValidInsertion(string input) {
        if (String.IsNullOrEmpty(input) || input.Length > 32) return false;
        foreach (char value in input) {
            if (Char.IsControl(value) || Char.IsSurrogate(value) || value == '\u2028' || value == '\u2029' ||
                Char.GetUnicodeCategory(value) == System.Globalization.UnicodeCategory.Format) return false;
        }
        return true;
    }
    static string Insert(IntPtr window, Target target, IntPtr bound, int thread, string input,
                         string expected, int caret, Stopwatch clock, long last) {
        if (!RequestPermit()) return "lost";
        // One parent permit, not a blind batch: each readback also guards the next character.
        for (int i = 0; i <= input.Length; i++) {
            var current = Identify(window);
            string text;
            int offset;
            if (current == null || current.key != target.key || (i == 0 && current.title != target.title) ||
                !StillFocused(window, target, bound, thread) || Accessible(bound, target.pid) != null ||
                InsertionPoint(bound, input.Length - i, out text, out offset) != null || text != expected || offset != caret ||
                !StillFocused(window, target, bound, thread) || clock.ElapsedMilliseconds - last > 750) return "uncertain";
            if (i == input.Length) return "verified";
            last = clock.ElapsedMilliseconds;
            string next = input[i].ToString();
            if (!SendTextOnce(bound, next)) return "uncertain";
            expected = expected.Insert(caret, next);
            caret++;
        }
        return "uncertain";
    }
    static string Monitor(string key, string title, string mode, string input = null) {
        IntPtr window = new IntPtr(long.Parse(key.Split(':')[0]));
        var clock = Stopwatch.StartNew();
        IntPtr bound = IntPtr.Zero;
        int boundThread = 0, initialCaret = -1;
        string initialText = null;
        long activated = -1, started = -1, last = -1;
        Console.WriteLine("waiting");
        while (true) {
            var target = Identify(window);
            if (target == null || target.key != key || target.title != title) return "changed";
            if (bound == IntPtr.Zero && clock.ElapsedMilliseconds >= 30000) return "timeout";
            if (GetForegroundWindow() == window) {
                if (activated < 0) activated = clock.ElapsedMilliseconds;
                IntPtr field, confirmed;
                int fieldThread, confirmedThread;
                string issue = Editor(window, target.pid, out field, out fieldThread);
                if (bound != IntPtr.Zero && (issue != null || bound != field || boundThread != fieldThread)) return "lost";
                if (issue == null) {
                    issue = Accessible(field, target.pid);
                    string recheck = Editor(window, target.pid, out confirmed, out confirmedThread);
                    if (recheck != null) issue = recheck;
                    else if (confirmed != field || confirmedThread != fieldThread) issue = "noFocus";
                }
                long now = clock.ElapsedMilliseconds;
                if (bound == IntPtr.Zero && now >= 30000) return "timeout";
                if (issue != null) {
                    // Foreground activation may precede keyboard focus and UIA updates. Never
                    // count this settling time toward verification or retry after binding.
                    if (bound != IntPtr.Zero) return "lost";
                    if (now - activated >= 2000) return issue;
                } else {
                    if (mode == "single" || mode == "twoLine" || mode == "takeover") {
                        string empty = Empty(field);
                        if (empty != null) return empty;
                    } else if (mode == "replace") {
                        string sourceIssue = ReplaceSourceIssue(field);
                        if (sourceIssue != null) return sourceIssue;
                    }
                    if (mode == "insert") {
                        if (!ValidInsertion(input)) return "unreadable";
                        string text;
                        int caret;
                        string problem = InsertionPoint(field, input.Length, out text, out caret);
                        if (problem != null) return problem;
                        if (initialText != null && (initialText != text || initialCaret != caret)) return "unreadable";
                        initialText = text;
                        initialCaret = caret;
                        now = clock.ElapsedMilliseconds;
                    }
                    if (bound == IntPtr.Zero) {
                        bound = field;
                        boundThread = fieldThread;
                        started = now;
                        Console.WriteLine("checking");
                    } else if (now - last > 750) return "lost";
                    last = now;
                    if (now - started >= 5000) {
                        var final = Identify(window);
                        if (final == null || final.key != key || final.title != title) return "changed";
                        if (!StillFocused(window, target, bound, boundThread)) return "lost";
                        if (mode == "single") return Single(window, final, bound, boundThread, clock, now);
                        if (mode == "twoLine" || mode == "takeover") return Sequence(window, final, bound, boundThread, mode == "takeover");
                        if (mode == "replace") return Replace(window, final, bound, boundThread);
                        if (mode == "insert") return Insert(window, final, bound, boundThread, input, initialText, initialCaret, clock, now);
                        return "passed";
                    }
                }
            } else if (activated >= 0) return "lost";
            Thread.Sleep(100);
        }
    }
    public static string Check(string key, string title, string mode, string input = null) {
        using (var mutex = new Mutex(false, @"Local\Codey.ComputerUse.Desktop")) {
            try { if (!mutex.WaitOne(0)) return "busy"; }
            catch (AbandonedMutexException) { /* The previous helper has exited. */ }
            try { return Monitor(key, title, mode, input); }
            finally { mutex.ReleaseMutex(); }
        }
    }
}
"@
if ($request.key) {
  [Console]::Write([NotepadProbe]::Check($request.key, $request.title, $request.mode, [string]$request.text))
} else {
  $targets = @([NotepadProbe]::List())
  [Console]::Write((ConvertTo-Json -InputObject $targets -Compress -Depth 3))
}
