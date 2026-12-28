import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { nativeImage } from 'electron'
import { encodeScreenshot } from './screenshot'
import type { WindowAdapter, WindowTarget } from './window-observer'
import script from './observe-window.ps1?raw'

// The bundled program is constant. Neither model nor window text is executable.
const program = Buffer.from(script, 'utf16le').toString('base64')
function run<T>(key?: string, signal?: AbortSignal): Promise<T> {
  if (process.platform !== 'win32') throw new Error('Windows required')
  const executable = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error('Window observation unavailable'))
    const child = execFile(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand', program],
      { signal, windowsHide: true, timeout: 12000, maxBuffer: 24 * 1024 * 1024, encoding: 'utf8' },
      (error, stdout) => {
        // Never propagate native stderr, script command lines or partial images.
        if (error) return fail()
        try { resolve(JSON.parse(stdout)) } catch { fail() }
      })
    child.stdin?.on('error', fail).end(JSON.stringify({ key, hostPid: process.pid }))
  })
}

export const windowsObservation: WindowAdapter = {
  list: () => run<WindowTarget[]>(),
  async read(key, signal) {
    const { title, controls, png, screenshotMs, accessibilityMs, controlCount } = await run<{
      title: string; controls: string; png: string; screenshotMs: number; accessibilityMs: number; controlCount: number
    }>(key, signal)
    signal.throwIfAborted()
    const image = nativeImage.createFromBuffer(Buffer.from(png, 'base64'))
    if (image.isEmpty()) throw new Error('Empty window capture')
    const { attachment, width, height, imageBytes } = encodeScreenshot(image)
    return { title, controls, image: attachment,
      capture: { screenshotMs, accessibilityMs, controlCount, width, height, imageBytes } }
  },
}
