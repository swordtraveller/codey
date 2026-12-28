import { spawn } from 'node:child_process'
import { join } from 'node:path'
import bootstrap from './notepad-bootstrap.ps1?raw'
import script from './windows-external-control.ps1?raw'

import { createWindowsExternalControlAdapter, type WindowsEditSnapshot, type NativeBridge } from './windows-external-control'

function runPowerShell<T>(request: unknown, signal: AbortSignal): Promise<T> {
  if (process.platform !== 'win32') return Promise.reject(new Error('Windows control unavailable'))
  const executable = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')
  const program = Buffer.from(bootstrap, 'utf16le').toString('base64')
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const child = spawn(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand', program], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    })
    let output = ''
    let settled = false
    const finish = (error?: Error, value?: T): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', terminate)
      if (error) reject(error)
      else resolve(value as T)
    }
    const terminate = (): void => { child.kill() }
    const timer = setTimeout(() => {
      terminate()
      finish(new Error('Windows control timed out'))
    }, 20_000)
    signal.addEventListener('abort', terminate, { once: true })
    child.on('error', () => finish(new Error('Windows control unavailable')))
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      output += chunk
      if (output.length > 256 * 1024) {
        terminate()
        finish(new Error('Windows control response rejected'))
      }
    })
    child.once('close', code => {
      if (signal.aborted) return finish(new Error('Windows control stopped'))
      if (code !== 0) return finish(new Error('Windows control unavailable'))
      try { finish(undefined, JSON.parse(output.trim()) as T) }
      catch { finish(new Error('Windows control response rejected')) }
    })
    child.stdin.on('error', () => finish(new Error('Windows control unavailable')))
    child.stdin.end(Buffer.from(script, 'utf8').toString('base64') + '\n' + JSON.stringify(request) + '\n')
  })
}

const native: NativeBridge = {
  observe: (targetId, signal) => runPowerShell<WindowsEditSnapshot>({ operation: 'observe', targetId }, signal),
  async typeText(snapshot, text, signal) {
    const result = await runPowerShell<{ state: string }>({ operation: 'typeText', targetId: snapshot.targetId, snapshot, text }, signal)
    if (result.state !== 'verified') throw new Error('Windows edit was not verified')
  },
}

export const windowsExternalControlAdapter = createWindowsExternalControlAdapter(native)
