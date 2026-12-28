// Interactive Windows smoke test: only the temporary form below is captured.
// Run with: node scripts/test-window-observation.mjs
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { once } from 'node:events'

assert.equal(process.platform, 'win32')
const script = readFileSync(new URL('../src/main/observe-window.ps1', import.meta.url), 'utf8')
const args = source => ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64')]
const fixture = spawn('powershell.exe', args(`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing -TypeDefinition @"
using System;
using System.Windows.Forms;
using System.Drawing;
using System.Threading;
public class Fixture : Form {
  protected override bool ShowWithoutActivation { get { return true; } }
  TextBox field = new TextBox { Width = 240 };
  public Fixture() {
    Text = "Codey observation test";
    ClientSize = new Size(300, 150);
    Controls.Add(field);
    Controls.Add(new TextBox { Top = 32, Text = "excluded-password", UseSystemPasswordChar = true });
    Shown += delegate {
      new Thread(() => {
        for (int n = 1; n <= 2; n++) {
          Invoke(new Action(() => {
            BackColor = n == 1 ? Color.Blue : Color.Red;
            field.Text = "验收" + n;
            Refresh();
            Console.WriteLine(Handle.ToInt64());
          }));
          if (Console.ReadLine() == null) break;
        }
        BeginInvoke(new Action(Close));
      }) { IsBackground = true }.Start();
    };
  }
}
"@
[Windows.Forms.Application]::Run((New-Object Fixture))
`), { windowsHide: true, timeout: 45000 })
const lines = createInterface({ input: fixture.stdout })[Symbol.asyncIterator]()
function run(key) {
  try {
    return JSON.parse(execFileSync('powershell.exe', args(script), {
      input: JSON.stringify({ key, hostPid: process.pid }), windowsHide: true,
      encoding: 'utf8', maxBuffer: 24 * 1024 * 1024, timeout: 12000, stdio: 'pipe',
    }))
  } catch { throw new Error('Native read failed') }
}
try {
  const handle = (await lines.next()).value
  assert.ok(handle, 'Fixture did not open')
  const target = run().find(item => item.pid === fixture.pid && item.key.startsWith(`${handle}:`))
  assert.ok(target, 'Fixture not available')
  const first = run(target.key)
  assert.ok(Number.isInteger(first.controlCount) && first.controlCount > 0)
  for (const ms of [first.screenshotMs, first.accessibilityMs]) assert.ok(Number.isInteger(ms) && ms >= 0)
  assert.ok(first.controls.includes('验收1'), 'Missing original text')
  assert.ok(!first.controls.includes('excluded-password'), 'Password value must not be read')
  assert.ok(first.png.startsWith('iVBORw0KGgo'), 'Missing PNG')
  fixture.stdin.write('next\n')
  assert.equal((await lines.next()).value, handle)
  const second = run(target.key)
  assert.ok(second.controls.includes('验收2'), 'Missing updated text')
  assert.ok(first.png !== second.png, 'Image did not refresh')
  const exit = once(fixture, 'exit')
  fixture.stdin.end()
  await exit
  assert.throws(() => run(target.key), /Native read failed/)
  console.log('Passed: window selection, UIA text, password exclusion, PNG refresh, closed window rejection.')
} finally {
  if (fixture.exitCode === null) fixture.kill()
}
