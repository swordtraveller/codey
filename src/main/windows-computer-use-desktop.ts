import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface, type Interface } from 'node:readline'
import { join } from 'node:path'
import bootstrap from './computer-use-bootstrap.ps1?raw'
import script from './computer-use-desktop.ps1?raw'

export type ComputerUseDesktopRequest = {
  operation: string
  hostPids: number[]
  [key: string]: unknown
}

type ComputerUseDesktopResponse<T> = {
  ok: boolean
  result?: T
  error?: string
}

export type ComputerUseDesktopOperation = { operation: string; [key: string]: unknown }

export type ComputerUseDesktop = {
  request<T>(request: ComputerUseDesktopRequest, signal: AbortSignal): Promise<T>
  close(): Promise<void>
}

type Pending = {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}

// Keep the Windows command line small. The bootstrap reads the bundled script once,
// then the helper reads one JSON request per line from the same stream.
const nativeProgram = Buffer.from(bootstrap, 'utf16le').toString('base64')
const source = Buffer.from(script, 'utf8').toString('base64')

export class WindowsComputerUseDesktop {
  private child?: ChildProcessWithoutNullStreams
  private lines?: Interface
  private pending?: Pending
  private queue: Promise<void> = Promise.resolve()
  private closed = false

  request<T>(request: ComputerUseDesktopRequest, signal: AbortSignal): Promise<T> {
    const run = this.queue.then(() => this.requestNow<T>(request, signal))
    this.queue = run.then(() => undefined, () => undefined)
    return run
  }

  private start(): void {
    if (this.child) return
    if (this.closed) throw new Error('Computer Use desktop helper is closed')
    if (process.platform !== 'win32') throw new Error('Computer Use requires Windows')
    const executable = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')
    const child = spawn(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand', nativeProgram], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.child = child
    child.stdout.setEncoding('utf8')
    child.stderr.resume()
    this.lines = createInterface({ input: child.stdout })
    this.lines.on('line', (line: string) => {
      if (this.child !== child) return
      const pending = this.pending
      if (!pending) return
      this.pending = undefined
      try {
        const response = JSON.parse(line) as ComputerUseDesktopResponse<unknown>
        if (!response.ok) pending.reject(new Error(response.error || 'Computer Use desktop operation failed'))
        else pending.resolve(response.result)
      } catch {
        pending.reject(new Error('Computer Use desktop helper returned invalid data'))
      }
    })
    const unavailable = (): void => {
      if (this.child === child) this.stop(new Error('Computer Use desktop helper unavailable'))
    }
    child.on('error', unavailable)
    child.stdin.on('error', unavailable)
    child.on('close', (code) => {
      if (this.child !== child) return
      this.child = undefined
      this.lines?.close()
      this.lines = undefined
      this.failPending(new Error(`Computer Use desktop helper exited (${code ?? 'unknown'})`))
    })
    child.stdin.write(`${source}\n`)
  }

  private failPending(error: Error): void {
    const pending = this.pending
    this.pending = undefined
    pending?.reject(error)
  }

  private stop(error?: Error): void {
    const child = this.child
    this.child = undefined
    this.lines?.close()
    this.lines = undefined
    this.failPending(error ?? new Error('Computer Use desktop helper stopped'))
    if (child && !child.killed) child.kill()
  }

  private requestNow<T>(request: ComputerUseDesktopRequest, signal: AbortSignal): Promise<T> {
    signal.throwIfAborted()
    this.start()
    const child = this.child
    if (!child) return Promise.reject(new Error('Computer Use desktop helper unavailable'))
    return new Promise<T>((resolve, reject) => {
      let settled = false
      const timeout = setTimeout(() => {
        if (settled) return
        settled = true
        this.stop(new Error('Computer Use desktop operation timed out'))
        reject(new Error('Computer Use desktop operation timed out'))
      }, 20_000)
      const abort = (): void => {
        if (settled) return
        settled = true
        this.stop(new Error('Computer Use stopped'))
        reject(new Error('Computer Use stopped'))
      }
      const finish = (callback: () => void): void => {
        if (settled) return
        settled = true
        clearTimeout(timeout)
        signal.removeEventListener('abort', abort)
        callback()
      }
      this.pending = {
        resolve: value => finish(() => resolve(value as T)),
        reject: error => finish(() => reject(error)),
      }
      signal.addEventListener('abort', abort, { once: true })
      try {
        if (signal.aborted) { abort(); return }
        child.stdin.write(`${JSON.stringify(request)}\n`)
      } catch (error) {
        finish(() => reject(error instanceof Error ? error : new Error('Computer Use desktop helper unavailable')))
      }
    })
  }

  async close(): Promise<void> {
    this.closed = true
    this.stop()
    await this.queue.catch(() => undefined)
  }
}
