import { spawn } from 'node:child_process'
import { join } from 'node:path'
import bootstrap from './computer-use-bootstrap.ps1?raw'
import script from './computer-use-native.ps1?raw'

export type ComputerUseClickReceipt = { x: number; y: number; componentArea: number }

function run<T>(request: unknown, signal: AbortSignal): Promise<T> {
  if (process.platform !== 'win32') return Promise.reject(new Error('Computer Use requires Windows'))
  const executable = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')
  const program = Buffer.from(bootstrap, 'utf16le').toString('base64')
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const child = spawn(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand', program], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    })
    let output = ''
    let errorOutput = ''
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
    const timer = setTimeout(() => { terminate(); finish(new Error('Computer Use click timed out')) }, 20_000)
    signal.addEventListener('abort', terminate, { once: true })
    child.on('error', () => finish(new Error('Computer Use native helper unavailable')))
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      output += chunk
      if (output.length > 256 * 1024) { terminate(); finish(new Error('Computer Use native response rejected')) }
    })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      if (errorOutput.length < 8 * 1024) errorOutput += chunk.slice(0, 8 * 1024 - errorOutput.length)
    })
    child.once('close', code => {
      if (signal.aborted) return finish(new Error('Computer Use stopped'))
      if (code !== 0) {
        const diagnostic = errorOutput.trim()
        return finish(new Error(diagnostic
          ? `Computer Use native click failed: ${diagnostic}`
          : `Computer Use native click rejected (exit ${code})`))
      }
      try { finish(undefined, JSON.parse(output.trim()) as T) }
      catch { finish(new Error('Computer Use native response rejected')) }
    })
    child.stdin.on('error', () => finish(new Error('Computer Use native helper unavailable')))
    child.stdin.end(Buffer.from(script, 'utf8').toString('base64') + '\n' + JSON.stringify(request) + '\n')
  })
}

export const windowsComputerUseNative = {
  clickBlueCircle: (targetId: string, signal: AbortSignal): Promise<ComputerUseClickReceipt> =>
    run<ComputerUseClickReceipt>({ operation: 'clickBlueCircle', targetId }, signal),
}