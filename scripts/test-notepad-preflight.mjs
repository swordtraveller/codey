// Windows only. No foreground changes, keyboard input, live titles or screenshots.
// Run with: node scripts/test-notepad-preflight.mjs
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

assert.equal(process.platform, 'win32')
const name = `Local\\Codey.PreflightTest.${randomUUID()}`
const script = readFileSync(new URL('../src/main/notepad-preflight.ps1', import.meta.url), 'utf8')
  .replace('Local\\Codey.ComputerUse.Desktop', name)
assert.ok(script.includes(name))
const exe = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
const args = source => ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64')]
const bootstrap = readFileSync(new URL('../src/main/notepad-bootstrap.ps1', import.meta.url), 'utf8')
const input = (source, data) => Buffer.from(source).toString('base64') + '\n' + JSON.stringify(data) + '\n'
assert.ok(args(bootstrap).at(-1).length < 32000)
const check = () => execFileSync(exe, args(bootstrap), {
  input: input(script, { key: '0:0:0:0', title: '无效窗口' }), timeout: 12000,
  stdio: 'pipe', encoding: 'utf8', windowsHide: true,
}).trim().split(/\r?\n/)
const externalScript = readFileSync(new URL('../src/main/windows-external-control.ps1', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
let externalExitCode = 0
try {
  execFileSync(exe, args(bootstrap), {
    input: input(externalScript, { operation: 'observe', targetId: '0:0:0:0' }), timeout: 12000,
    stdio: 'pipe', encoding: 'utf8', windowsHide: true,
  })
} catch (error) { externalExitCode = error.status }
assert.equal(externalExitCode, 3, 'External-control PowerShell/C# guard must compile then reject an invalid target')
const classCheckDispatch = `    $snapshot = [WindowInputProbe]::Observe([string]$request.targetId)
    [Console]::Write((ConvertTo-Json -InputObject $snapshot -Compress -Depth 4))`
const classCheckScript = externalScript.replace(classCheckDispatch,
  '    [Console]::Write(([WindowInputProbe]::IsSupportedClass([string]$request.className)).ToString().ToLowerInvariant())')
assert.notEqual(classCheckScript, externalScript, 'External class check dispatch must be found')
for (const [className, supported] of [
  ['WindowsForms10.EDIT.app.0.2bf8098_r8_ad1', true],
  ['WindowsForms10.BUTTON.app.0.2bf8098_r8_ad1', false],
  ['WindowsForms10.EDITX.app.0.2bf8098_r8_ad1', false],
  ['Edit', true],
]) {
  const result = execFileSync(exe, args(bootstrap), {
    input: input(classCheckScript, { operation: 'observe', targetId: '0:0:0:0', className }), timeout: 12000,
    stdio: 'pipe', encoding: 'utf8', windowsHide: true,
  })
  assert.equal(result.trim(), String(supported), `Production Edit-class guard for ${className}`)
}

// Exercise production PowerShell conversion into its nested C# Snapshot type.
// The native dispatch statement is replaced, so the smoke test never edits a control.
const typeTextDispatch = `    $receipt = [WindowInputProbe]::TypeText([string]$request.targetId, $snapshot, [string]$request.text)
    [Console]::Write((ConvertTo-Json -InputObject $receipt -Compress -Depth 3))`
const typeTextShapeScript = externalScript.replace(typeTextDispatch,
  '    [Console]::Write((ConvertTo-Json -InputObject $snapshot -Compress -Depth 4))')
assert.notEqual(typeTextShapeScript, externalScript, 'External typeText dispatch block must be found')
const typeTextSnapshot = {
  targetId: '123:456:789:321', windowHandle: '123', processId: 456, threadId: 789,
  title: 'Shape smoke test', focusHandle: '987', focusThreadId: 789,
  className: 'Edit', automationId: 'body', text: '验收', caret: 2, selectionStart: 2, selectionEnd: 2,
  foreground: true, visible: true, enabled: true, editable: true, password: false,
}
const marshalledSnapshot = execFileSync(exe, args(bootstrap), {
  input: input(typeTextShapeScript, { operation: 'typeText', targetId: typeTextSnapshot.targetId,
    snapshot: typeTextSnapshot, text: '甲' }), timeout: 12000,
  stdio: 'pipe', encoding: 'utf8', windowsHide: true,
})
assert.deepEqual(JSON.parse(marshalledSnapshot.trim()), typeTextSnapshot,
  'typeText snapshot fields must survive PowerShell-to-C# marshalling and JSON output')

const holder = spawn(exe, args(`
$ErrorActionPreference = 'Stop'
$mutex = [Threading.Mutex]::new($true, '${name}')
try {
  [Console]::WriteLine('held')
  [void][Console]::ReadLine()
} finally { $mutex.ReleaseMutex(); $mutex.Dispose() }
`), { windowsHide: true, timeout: 20000 })
try {
  const [ready] = await Promise.race([once(holder.stdout, 'data'), once(holder, 'close')])
  assert.equal(ready?.toString().trim(), 'held')
  assert.deepEqual(check(), ['busy'])
  const closed = once(holder, 'close')
  holder.stdin.end()
  assert.equal((await closed)[0], 0)
  assert.deepEqual(check(), ['waiting', 'changed'])
  console.log('Passed: native preflight, session mutex contention, invalid target rejection and external-control request marshalling.')
} finally {
  if (holder.exitCode === null) holder.kill()
}

// Exercise the production editor checks and sampling loop with a virtual clock and
// synthetic Win32/UIA providers. No desktop calls or test-only switches in Codey.
const fixture = script.replace(/    delegate bool WindowCallback[\s\S]*?(?=    static string Focus\()/, `
    static string scenario;
    static long now;
    static IntPtr windowId = new IntPtr(1);
    static string content;
    static int requestedStep, completedSteps, charOffset, sends, reads, permits, acknowledgements, selectedStart = -1, selectedEnd = -1;
    static bool requested, selectionMutationApplied;
    static bool IsTwoLine() { return scenario.StartsWith("twoLine"); }
    static bool IsTakeover() { return scenario.StartsWith("takeover"); }
    static bool IsReplace() { return scenario.StartsWith("replace"); }
    static bool IsInsert() { return scenario.StartsWith("insert"); }
    const string insertion = " 自7";
    static bool IsInput() { return scenario.StartsWith("input") || IsTwoLine() || IsTakeover() || IsReplace() || IsInsert(); }
    static Target Identify(IntPtr window) {
        string key = ((scenario == "inputReplaced" && requested) ||
            (scenario == "inputAfterReplaced" && sends > 0) ||
            (scenario == "twoLineReplaced" && requestedStep >= 2) ||
            (scenario == "replaceReplaced" && sends > 0)) ? "2" : "1";
        return new Target { key = key, title = sends > 0 ? "*test" : "test", pid = 42 };
    }
    static IntPtr GetForegroundWindow() {
        if (!selectionMutationApplied && selectedStart >= 0 && scenario == "replaceEditedAfterSelect") {
            content += "用户修改";
            selectionMutationApplied = true;
        }
        if (!selectionMutationApplied && selectedStart >= 0 && scenario == "replaceSelectionChanged") {
            selectedStart = selectedEnd = 4;
            selectionMutationApplied = true;
        }
        return (scenario == "blur" && now >= 300) || (scenario == "inputLost" && requested) ||
            (scenario == "inputAfterLost" && sends > 0) || (scenario == "insertLost" && sends > 0) ||
            ((scenario == "twoLineFocusLost" && completedSteps >= 1) || (scenario == "takeoverFocusLost" && completedSteps >= 4)) ||
            (scenario == "replaceFocusLost" && requested) ? IntPtr.Zero : windowId;
    }
    const int messageFlags = 0x22;
    const char sample = '\u9a8c';
    static long PackedCaret(int position) { return (long)position * 0x10001L; }
    static long Query(IntPtr field, int message) {
        if (field.ToInt64() != 2) return -1;
        if (message == textLength) {
            if (scenario == "inputUnavailable") return -1;
            if (scenario == "inputNonempty" || (scenario == "inputTakeover" && now >= 300) ||
                (scenario == "inputLate" && requested) || (scenario == "inputExtra" && sends > 0)) return 2;
            return content.Length;
        }
        if (message == selection) {
            if (IsInsert()) {
                if (scenario == "insertSelection") return 0x50004;
                if (scenario == "insertMoved" && now >= 300 || scenario == "insertLateMove" && requested ||
                    scenario == "insertAfterMove" && sends > 0) return 0;
                return PackedCaret(4 + sends);
            }
            if (IsReplace() && selectedStart >= 0) return ((long)selectedEnd << 16) | (uint)selectedStart;
            if (scenario == "inputSelection") return 1;
            if ((scenario == "inputCaret" || scenario == "twoLineCaret") && sends > 0) return 0;
            if (scenario == "replaceCaret") return PackedCaret(CaretPosition(content) - 1);
            return PackedCaret(CaretPosition(content));
        }
        return -1;
    }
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
        if (requested || (!scenario.StartsWith("input") && !IsReplace() && !IsInsert())) throw new Exception("Unexpected permit");
        requested = true;
        if (scenario == "inputStale") now += 251;
        return scenario != "inputOrphan";
    }
    static string Chunk(int step) { return step == 1 ? "验收甲" : step == 2 ? "\\r" : "编号 731"; }
    static string TestChunk(int step) { return IsTwoLine() ? Chunk(step) : step % 2 == 1 ? ((step + 1) / 2).ToString() : "\\r"; }
    static bool RequestPermit(int step) {
        if ((!IsTwoLine() && !IsTakeover()) || step != requestedStep + 1) throw new Exception("Unexpected step permit");
        requestedStep = step;
        charOffset = 0;
        permits++;
        return scenario != "twoLinePermitLost" || step != 2;
    }
    static bool AcknowledgeStep(int step, bool last) {
        if ((!IsTwoLine() && !IsTakeover()) || step != completedSteps + 1) throw new Exception("Unexpected step acknowledgement");
        acknowledgements++;
        if (scenario == "twoLineAckLost" && step == 1) return false;
        completedSteps = step;
        if (scenario == "twoLineExtra" && step == 1) content += "x";
        return true;
    }
    static IntPtr Send(IntPtr field, int msg, IntPtr w, IntPtr l, int flags, int ms, out IntPtr result) {
        if (!IsInput() || field.ToInt64() != 2) throw new Exception("Unexpected destination");
        result = IntPtr.Zero;
        if (IsInsert() && msg == 0x102) {
            if (!requested || sends >= insertion.Length || (char)w.ToInt64() != insertion[sends]) throw new Exception("Wrong insertion");
            content = content.Insert(5 + sends++, ((char)w.ToInt64()).ToString());
            if (scenario == "insertTimeout") return IntPtr.Zero;
        } else if (IsReplace() && msg == 0xB1) {
            if (!requested || w.ToInt64() != 2 || l.ToInt64() != 3 || selectedStart >= 0) throw new Exception("Wrong replacement selection");
            selectedStart = 2; selectedEnd = 3;
        } else if (IsReplace() && msg == 0x102) {
            if (!requested || w.ToInt64() != 0x4E59 || l.ToInt64() != 1 || selectedStart != 2 || selectedEnd != 3 || ++sends != 1) throw new Exception("Wrong replacement action");
            content = content.Remove(2, 1).Insert(2, "乙");
            selectedStart = selectedEnd = 3;
        } else if (msg == 0x100 && (IsTwoLine() || IsTakeover()) && TestChunk(requestedStep) == "\\r" && charOffset == 0) {
            if (scenario == "twoLineTimeout") return IntPtr.Zero;
            charOffset++;
            sends++;
            content += "\\r\\n";
        } else if (msg == 0x101 && (IsTwoLine() || IsTakeover()) && TestChunk(requestedStep) == "\\r" && charOffset == 1) {
            // Key-up completes the one committed Return action; it does not add text.
        } else if (msg == 0x102) {
            if (IsTwoLine() || IsTakeover()) {
                string chunk = TestChunk(requestedStep);
                if (requestedStep <= 0 || charOffset >= chunk.Length || (char)w.ToInt64() != chunk[charOffset]) throw new Exception("Wrong two-line action");
                if (scenario == "twoLineTimeout" && requestedStep == 2) return IntPtr.Zero;
                char value = (char)w.ToInt64();
                charOffset++;
                sends++;
                content += value.ToString();
            } else {
                if (!requested || w.ToInt64() != 0x9a8c || l.ToInt64() != 1 || ++sends != 1) throw new Exception("Wrong action");
                content += "验";
                if (scenario == "inputTimeout") return IntPtr.Zero;
            }
        } else if (msg == textLength) {
            long value = Query(field, msg);
            if (value < 0) return IntPtr.Zero;
            result = new IntPtr(value);
        } else if (msg == selection) {
            long value = Query(field, msg);
            if (value < 0) return IntPtr.Zero;
            result = new IntPtr(value);
        } else throw new Exception("Unexpected message");
        return new IntPtr(1);
    }
    static IntPtr Read(IntPtr field, int msg, IntPtr w, StringBuilder text, int flags, int ms, out IntPtr result) {
        if (field.ToInt64() != 2 || msg != 0xD || !IsInput()) throw new Exception("Unexpected read");
        reads++;
        string value = scenario == "inputMismatch" || scenario == "twoLineMismatch" || scenario == "replaceMismatch" && sends > 0 ? "?" : content;
        if (scenario == "insertMismatch" && sends > 0 || scenario == "insertEdited" && now >= 300) value = "!" + value.Substring(1);
        text.Append(value);
        result = new IntPtr(value.Length);
        return new IntPtr(1);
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
            if (value == '\\r') {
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
    static int CaretPosition(string text) {
        int position = text.Length;
        for (int i = 0; i + 1 < text.Length; i++) if (text[i] == '\\r' && text[i + 1] == '\\n') position--;
        return position;
    }
    static bool CaretAt(IntPtr field, string text) { return Query(field, selection) == PackedCaret(CaretPosition(text)); }
    static bool CaretAtPosition(IntPtr field, int position) { return Query(field, selection) == PackedCaret(position); }
    const string replaceBefore = "验收甲\\r\\n编号 731";
    const string replaceAfter = "验收乙\\r\\n编号 731";
    static string ReplaceSourceIssue(IntPtr field) {
        long length = Query(field, textLength);
        if (length < 0) return "unreadable";
        if (length != replaceBefore.Length || !ReadExact(field, replaceBefore)) return "notEmpty";
        return CaretAt(field, replaceBefore) ? null : "unreadable";
    }
    static bool SelectRange(IntPtr field, int start, int end) {
        IntPtr result;
        long expected = ((long)end << 16) | (uint)start;
        return Send(field, 0xB1, new IntPtr(start), new IntPtr(end), messageFlags, 150, out result) != IntPtr.Zero && Query(field, selection) == expected;
    }
    static bool ReplaceSelectionReady(IntPtr field) {
        long expected = ((long)3 << 16) | (uint)2;
        return Query(field, textLength) == replaceBefore.Length && ReadExact(field, replaceBefore) && Query(field, selection) == expected;
    }
    static int GetWindowThreadProcessId(IntPtr h, out int pid) {
        bool child = h != windowId;
        pid = child && scenario == "foreign" ? 43 : 42;
        if (child && scenario == "invalid") return 0;
        if (child && (scenario.StartsWith("multi") || (scenario == "reused" && now >= 300))) return 8;
        return 7;
    }
    static bool GetGUIThreadInfo(int thread, ref Gui info) {
        info.active = windowId;
        info.focus = new IntPtr(scenario == "switch" && now >= 300 ? 3 : 2);
        if (thread == 8) {
            if (scenario == "multiMismatch" || (scenario == "multiLost" && now >= 300)) info.focus = new IntPtr(3);
            if (scenario == "multiInactive") info.active = IntPtr.Zero;
            if (scenario == "multiMenu") info.flags = 4;
            if (scenario == "multiUnavailable") return false;
        }
        return scenario != "settle" || now >= 200;
    }
    static IntPtr GetAncestor(IntPtr h, int flag) { return scenario == "wrongRoot" ? new IntPtr(4) : windowId; }
    static bool IsWindowEnabled(IntPtr h) { return scenario != "disabled"; }
    static bool IsWindowVisible(IntPtr h) { return scenario != "hidden"; }
    static string ClassName(IntPtr h) { return "RICHEDITD2DPT"; }
    static int GetStyle(IntPtr h, int index) { return scenario == "search" ? 0 : scenario == "readonly" ? 0x804 : 4; }
    class AutomationElement {
        static AutomationElement editor = new AutomationElement();
        public static AutomationElement FromHandle(IntPtr h) { return editor; }
        public static AutomationElement FocusedElement { get {
            if ((scenario == "inputUiaLost" && requested) || (scenario == "twoLineUiaLost" && requestedStep >= 2) ||
                scenario == "other" || scenario == "multiOther" || (scenario == "settle" && now < 500) || (scenario == "lost" && now >= 300))
                return new AutomationElement();
            return editor;
        } }
        public AutomationElement Current { get { return this; } }
        public int ProcessId = 42;
        public bool IsPassword = false, IsEnabled = true, IsOffscreen = false, HasKeyboardFocus = false;
        public ControlType ControlType = System.Windows.Automation.ControlType.Document;
    }
    class Automation { public static bool Compare(AutomationElement a, AutomationElement b) { return a == b; } }
    public static string Run(string test) {
        scenario = test;
        now = 0;
        requested = false;
        selectionMutationApplied = false;
        requestedStep = completedSteps = charOffset = sends = reads = permits = acknowledgements = 0;
        selectedStart = selectedEnd = -1;
        content = IsReplace() ? (scenario == "replaceNonempty" ? "not the fixed text" : "验收甲\\r\\n编号 731") :
            scenario == "inputNonempty" || scenario == "twoLineNonempty" || scenario == "takeoverNonempty" ? "xx" : "";
        if (IsInsert()) {
            content = "首行\\r\\n左右";
            if (scenario == "insertFull") content = new string('x', 4094);
            if (scenario == "insertTooLong") content = new string('x', 4097);
            string input = scenario == "insertSeparator" ? "a\\u2028b" : scenario == "insertFormat" ? "a\\u202eb" : insertion;
            string outcome = Monitor("1", "test", "insert", input);
            if (outcome == "verified" && content != "首行\\r\\n左 自7右") throw new Exception("Surrounding text changed");
            return outcome + ":" + now + ":" + sends + ":" + (requested ? 1 : 0);
        }
        string mode = scenario.StartsWith("input") ? "single" : IsTwoLine() ? "twoLine" : IsTakeover() ? "takeover" : IsReplace() ? "replace" : "focus";
        string result = Monitor("1", "test", mode) + ":" + now;
        if (scenario.StartsWith("input")) return result + ":" + sends + ":" + reads;
        if (IsReplace()) return result + ":" + sends + ":" + (requested ? 1 : 0) + ":" + (selectedStart >= 0 ? 1 : 0);
        if (IsTwoLine() || IsTakeover()) return result + ":" + sends + ":" + reads + ":" + permits + ":" + acknowledgements;
        return result;
    }
`)
  .replace('var clock = Stopwatch.StartNew();', 'Stopwatch clock = null;')
  .replaceAll('clock.ElapsedMilliseconds', 'NotepadProbe.now')
  .replace('Thread.Sleep(100);', 'NotepadProbe.now += 100;')
  .replace(/if \(\$request.key\)[\s\S]*$/, `
foreach ($test in $request.tests) { [Console]::WriteLine([NotepadProbe]::Run($test)) }
`)
assert.ok(!fixture.includes('DllImport') && fixture.includes('static string Monitor('))
const expectations = {
  settle: 'passed:5500', other: 'uiaFocus:2000', search: 'notMultiline:2000', readonly: 'protectedEditor:2000',
  wrongRoot: 'wrongRoot:2000', foreign: 'wrongProcess:2000', invalid: 'wrongProcess:2000',
  disabled: 'disabledField:2000', hidden: 'hiddenField:2000', multi: 'passed:5000',
  multiMismatch: 'threadFocus:2000', multiInactive: 'threadFocus:2000', multiUnavailable: 'threadFocus:2000',
  multiMenu: 'menuActive:2000', multiOther: 'uiaFocus:2000', multiLost: 'lost:300', reused: 'lost:300',
  lost: 'lost:300', blur: 'lost:300', switch: 'lost:300',
}
Object.assign(expectations, {
  inputOk: 'verified:5000:1:1', inputNonempty: 'notEmpty:0:0:0', inputTakeover: 'notEmpty:300:0:0',
  inputSelection: 'unreadable:0:0:0', inputUnavailable: 'unreadable:0:0:0', inputLate: 'notEmpty:5000:0:0',
  inputUiaLost: 'lost:5000:0:0', inputLost: 'lost:5000:0:0', inputReplaced: 'changed:5000:0:0', inputStale: 'lost:5251:0:0', inputOrphan: 'lost:5000:0:0',
  inputTimeout: 'uncertain:5000:1:0', inputAfterLost: 'uncertain:5000:1:0', inputAfterReplaced: 'uncertain:5000:1:0',
  inputExtra: 'uncertain:5000:1:0', inputMismatch: 'uncertain:5000:1:1', inputCaret: 'uncertain:5000:1:1',
  takeoverOk: 'verified:5000:20:37:19:19', takeoverNonempty: 'notEmpty:0:0:0:0:0',
  takeoverFocusLost: 'uncertain:5000:4:7:5:4',
  twoLineOk: 'verified:5000:10:5:3:3', twoLineNonempty: 'notEmpty:0:0:0:0:0',
  twoLinePermitLost: 'lost:5000:3:1:2:1', twoLineFocusLost: 'uncertain:5000:3:1:2:1',
  twoLineReplaced: 'uncertain:5000:3:1:2:1', twoLineUiaLost: 'uncertain:5000:3:1:2:1',
  twoLineMismatch: 'uncertain:5000:3:1:1:0', twoLineCaret: 'uncertain:5000:3:1:1:0',
  twoLineAckLost: 'lost:5000:3:1:1:1', twoLineExtra: 'uncertain:5000:3:2:2:1',
  twoLineTimeout: 'uncertain:5000:3:2:2:1',
  insertOk: 'verified:5000:3:1', insertSelection: 'unreadable:0:0:0', insertMoved: 'unreadable:300:0:0',
  insertFull: 'tooLong:0:0:0', insertTooLong: 'tooLong:0:0:0', insertEdited: 'unreadable:300:0:0',
  insertSeparator: 'unreadable:0:0:0', insertFormat: 'unreadable:0:0:0', insertLateMove: 'uncertain:5000:0:1',
  insertMismatch: 'uncertain:5000:1:1', insertAfterMove: 'uncertain:5000:1:1', insertLost: 'uncertain:5000:1:1',
  insertTimeout: 'uncertain:5000:1:1',
  replaceOk: 'verified:5000:1:1:1', replaceNonempty: 'notEmpty:0:0:0:0', replaceCaret: 'unreadable:0:0:0:0',
  replaceMismatch: 'uncertain:5000:1:1:1', replaceFocusLost: 'lost:5000:0:1:0', replaceReplaced: 'uncertain:5000:1:1:1',
  replaceEditedAfterSelect: 'uncertain:5000:0:1:1', replaceSelectionChanged: 'uncertain:5000:0:1:1',
})
const actual = execFileSync(exe, args(bootstrap), {
  input: input(fixture, { tests: Object.keys(expectations) }), timeout: 12000,
  stdio: 'pipe', encoding: 'utf8', windowsHide: true,
}).trim().split(/\r?\n/)
assert.deepEqual(actual, Object.values(expectations).flatMap(result =>
  result.startsWith('passed:') || result.startsWith('lost:') || (result.split(':').length >= 4 && result.split(':')[1] !== '0') ? ['waiting', 'checking', result] : ['waiting', result]))
console.log(`Passed: ${Object.keys(expectations).length} simulated focus, editor, input, two-line, fixed replacement, custom insertion and readback checks.`)
// Exercise the actual line protocol with open stdin, including parent exit at ready.
const handshake = fixture.replace(/    static bool RequestPermit\(\) \{[\s\S]*?\n    \}/, `
    static bool RequestPermit() {
        requested = true;
        Console.WriteLine("ready");
        return Console.ReadLine() == "commit";
    }`)
assert.ok(!handshake.includes('DllImport') && handshake.includes('Console.ReadLine() == "commit"'))
for (const scenario of ['inputOk', 'replaceOk', 'insertOk']) {
  for (const permit of ['commit\n', '']) {
    const child = spawn(exe, args(bootstrap), { windowsHide: true, timeout: 12000 })
    let output = ''
    child.stdout.setEncoding('utf8').on('data', data => {
      output += data
      if (output.trimEnd().endsWith('ready')) child.stdin.end(permit)
    })
    const closed = once(child, 'close')
    child.stdin.write(input(handshake, { tests: [scenario] }))
    assert.equal((await closed)[0], 0)
    const committed = expectations[scenario]
    const rejected = scenario === 'insertOk' ? 'lost:5000:0:1' : scenario === 'inputOk' ? 'lost:5000:0:0' : 'lost:5000:0:1:0'
    assert.deepEqual(output.trim().split(/\r?\n/), ['waiting', 'checking', 'ready', permit ? committed : rejected])
  }
}
console.log('Passed: live single-input, replacement and insertion handshakes, commit permits, and EOF rejection with simulated controls.')



// Exercise each multi-step permit and readback acknowledgement through real stdin.
const sequenceHandshake = fixture
  .replace(/    static bool RequestPermit\(int step\) \{[\s\S]*?\n    \}/, `
    static bool RequestPermit(int step) {
        if ((!IsTwoLine() && !IsTakeover()) || step != requestedStep + 1) throw new Exception("Unexpected step permit");
        requestedStep = step;
        charOffset = 0;
        permits++;
        Console.WriteLine("ready:" + step);
        return Console.ReadLine() == "commit:" + step;
    }`)
  .replace(/    static bool AcknowledgeStep\(int step, bool last\) \{[\s\S]*?\n    \}/, `
    static bool AcknowledgeStep(int step, bool last) {
        if ((!IsTwoLine() && !IsTakeover()) || step != completedSteps + 1) throw new Exception("Unexpected step acknowledgement");
        acknowledgements++;
        Console.WriteLine("step:" + step);
        if (!last && Console.ReadLine() != "next:" + step) return false;
        completedSteps = step;
        return true;
    }`)
assert.ok(sequenceHandshake.includes('Console.ReadLine() == "commit:" + step'))
assert.ok(sequenceHandshake.includes('Console.ReadLine() != "next:" + step'))
async function runSequenceProtocol(stopAt) {
  const takeover = stopAt.startsWith('takeover')
  const maxSteps = takeover ? 19 : 3
  const child = spawn(exe, args(bootstrap), { windowsHide: true, timeout: 12000 })
  const lines = []
  let buffer = ''
  child.stdout.setEncoding('utf8').on('data', data => {
    buffer += data
    while (buffer.includes('\n')) {
      const end = buffer.indexOf('\n')
      const line = buffer.slice(0, end).trim()
      buffer = buffer.slice(end + 1)
      lines.push(line)
      const ready = /^ready:(\d+)$/.exec(line)
      const step = /^step:(\d+)$/.exec(line)
      if (ready) {
        const number = Number(ready[1])
        if (stopAt === `eof-ready-${number}`) child.stdin.end()
        else child.stdin.write(stopAt === 'wrong-first' && number === 1 ? 'commit:2\n' : `commit:${number}\n`)
      } else if (step && Number(step[1]) < maxSteps) {
        const number = Number(step[1])
        if (stopAt === 'stop-after-first' && number === 1 || stopAt === 'takeover-stop-after-third' && number === 6) child.stdin.end()
        else child.stdin.write(stopAt === 'wrong-next' && number === 1 ? 'next:2\n' : `next:${number}\n`)
      }
    }
  })
  child.stdin.write(input(sequenceHandshake, { tests: [takeover ? 'takeoverOk' : 'twoLineOk'] }))
  assert.equal((await once(child, 'close'))[0], 0)
  return lines
}
assert.deepEqual(await runSequenceProtocol('complete'), [
  'waiting', 'checking', 'ready:1', 'step:1', 'ready:2', 'step:2', 'ready:3', 'step:3', 'verified:5000:10:5:3:3',
])
assert.deepEqual(await runSequenceProtocol('eof-ready-1'), [
  'waiting', 'checking', 'ready:1', 'lost:5000:0:0:1:0',
])
assert.deepEqual(await runSequenceProtocol('eof-ready-2'), [
  'waiting', 'checking', 'ready:1', 'step:1', 'ready:2', 'lost:5000:3:1:2:1',
])
assert.deepEqual(await runSequenceProtocol('stop-after-first'), [
  'waiting', 'checking', 'ready:1', 'step:1', 'lost:5000:3:1:1:1',
])
assert.deepEqual(await runSequenceProtocol('wrong-first'), [
  'waiting', 'checking', 'ready:1', 'lost:5000:0:0:1:0',
])
assert.deepEqual(await runSequenceProtocol('wrong-next'), [
  'waiting', 'checking', 'ready:1', 'step:1', 'lost:5000:3:1:1:1',
])
const takeoverSteps = []
for (let step = 1; step <= 19; step++) takeoverSteps.push('ready:' + step, 'step:' + step)
assert.deepEqual(await runSequenceProtocol('takeover-complete'), [
  'waiting', 'checking', ...takeoverSteps, 'verified:5000:20:37:19:19',
])
assert.deepEqual(await runSequenceProtocol('takeover-stop-after-third'), [
  'waiting', 'checking', ...takeoverSteps.slice(0, 12), 'lost:5000:6:11:6:6',
])
console.log('Passed: two-line and paced 10-line per-step permits, exact readback, and stop after line 3.')
// Exercise the real cross-process marshalling against two private, never-shown
// controls. No window enumeration, activation, keyboard queue or user document.
const controls = spawn(exe, args(`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$plain = New-Object System.Windows.Forms.TextBox
$plain.Multiline = $true
$rich = New-Object System.Windows.Forms.RichTextBox
try {
  [Console]::WriteLine("$($plain.Handle.ToInt64()) $($rich.Handle.ToInt64())")
  while ($true) { [Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 5 }
} finally { $plain.Dispose(); $rich.Dispose() }
`), { windowsHide: true, timeout: 20000 })
try {
  const [handles] = await Promise.race([once(controls.stdout, 'data'), once(controls, 'close')])
  assert.match(String(handles).trim(), /^\d+ \d+$/)
  const probe = script.slice(0, script.indexOf('    static string Focus(')) +
    script.slice(script.indexOf('    static string InsertionPoint('), script.indexOf('    static bool ValidInsertion(')) + `
    const int textLength = 0xE, selection = 0xB0;
    public static string Verify(long handle, int pid) {
        var field = new IntPtr(handle);
        int owner;
        if (GetWindowThreadProcessId(field, out owner) == 0 || owner != pid || IsWindowVisible(field)) throw new Exception();
        if (Query(field, textLength) != 0 || Query(field, selection) != 0) return "initial state";
        if (!SendTextOnce(field, "验收甲") || Query(field, textLength) != 3 || !ReadExact(field, "验收甲") || !CaretAt(field, "验收甲")) return "first line";
        if (!SendTextOnce(field, "\\r") || Query(field, textLength) != 5 || !ReadExact(field, "验收甲\\r\\n") || !CaretAt(field, "验收甲\\r\\n")) return "line break";
        if (!SendTextOnce(field, "编号 731") || Query(field, textLength) != 11 || !ReadExact(field, "验收甲\\r\\n编号 731") || !CaretAt(field, "验收甲\\r\\n编号 731")) return "second line";
        if (ReplaceSourceIssue(field) != null) return "replacement source";
        if (!SelectRange(field, 2, 3) || !ReplaceSelectionReady(field) || !SendTextOnce(field, "乙")) return "replacement dispatch";
        if (Query(field, textLength) != 11 || !ReadExact(field, "验收乙\\r\\n编号 731") || !CaretAtPosition(field, 3)) return "replacement readback";
        int caret;
        string document;
        int middle = CaretPosition(field, "验收乙\\r\\n编号 ");
        if (!SelectRange(field, middle, middle + 1) || InsertionPoint(field, 2, out document, out caret) != "unreadable") return "selection not rejected";
        if (!SelectRange(field, middle, middle) || InsertionPoint(field, 2, out document, out caret) != null || caret != 8) return "insertion point";
        if (!SendTextOnce(field, "新5") || InsertionPoint(field, 0, out document, out caret) != null ||
            document != "验收乙\\r\\n编号 新5731" || caret != 10) return "insertion readback";
        return "verified";
    }
}
"@
foreach ($handle in $request.handles) { [Console]::WriteLine([NotepadProbe]::Verify($handle, $request.owner)) }
`
  const readback = execFileSync(exe, args(bootstrap), {
    input: input(probe, { handles: String(handles).trim().split(' '), owner: controls.pid }),
    timeout: 12000, stdio: 'pipe', encoding: 'utf8', windowsHide: true,
  })
  assert.deepEqual(readback.trim().split(/\r?\n/), ['verified', 'verified'])
  console.log('Passed: cross-process two-line entry, fixed character replacement, custom insertion, caret and readback on private Edit and RichEdit controls.')
} finally {
  if (controls.exitCode === null) controls.kill()
}
