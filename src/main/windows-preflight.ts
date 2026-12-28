import { spawn } from 'node:child_process'
import { join } from 'node:path'
import type { PermitInput, PreflightAdapter } from './notepad-preflight'
import { nativePreflightResults, type NotepadMode, type PreflightProgress } from '../shared/notepad-preflight'
import type { WindowTarget } from './window-observer'
import bootstrap from './notepad-bootstrap.ps1?raw'
import script from './notepad-preflight.ps1?raw'

const source = Buffer.from(script, 'utf8').toString('base64')
const program = Buffer.from(bootstrap, 'utf16le').toString('base64')
const executable = join(process.env.SystemRoot ?? 'C:\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')

// Separate lines for bundled code, JSON data and one-shot, per-step permits.
function run(target?: WindowTarget, progress?: (state: PreflightProgress) => void, signal?: AbortSignal,
  mode: NotepadMode = 'focus', permit?: PermitInput): Promise<string> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    const child = spawn(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand', program], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], timeout: target ? 48_000 : 12_000,
    })
    const terminate = (): void => { child.kill() }
    signal?.addEventListener('abort', terminate, { once: true })
    let failed = false
    let output = ''
    let phase: 'starting' | PreflightProgress = 'starting'
    let execution: Promise<void> | undefined
    let pendingStep: { step: number; resolve: () => void; reject: (error: Error) => void } | undefined
    let lastStep = 0
    const closed = new Promise<void>(done => child.once('close', () => done()))
    child.on('error', () => { failed = true })
    child.stdin.on('error', () => { failed = true })
    child.stdout.setEncoding('utf8').on('data', (data: string) => {
      output += data
      if (output.length > 1024 * 1024) { failed = true; terminate(); return }
      if (!progress) return
      while (output.includes('\n')) {
        const end = output.indexOf('\n')
        const state = output.slice(0, end).trim()
        output = output.slice(end + 1)
        if (failed || signal?.aborted) return
        if ((state === 'waiting' && phase === 'starting') || (state === 'checking' && phase === 'waiting')) {
          phase = state
          progress(state)
        } else if (state === 'ready' && (mode === 'single' || mode === 'replace') && phase === 'checking' && permit && !execution) {
          execution = permit(1, () => {
            child.stdin.end('commit\n')
            return closed // Keep the coordinator occupied through native readback and exit.
          }).catch(() => { failed = true; terminate() })
        } else if (state.startsWith('ready:') && mode === 'twoLine' && phase === 'checking' && permit) {
          const step = Number(state.slice('ready:'.length))
          if (step !== lastStep + 1 || step > 3 || pendingStep || execution) {
            failed = true; terminate(); return
          }
          let acknowledge!: () => void
          let rejectAcknowledge!: (error: Error) => void
          const acknowledged = new Promise<void>((done, fail) => { acknowledge = done; rejectAcknowledge = fail })
          pendingStep = { step, resolve: acknowledge, reject: rejectAcknowledge }
          execution = permit(step, async () => {
            child.stdin.write('commit:' + step + '\n')
            await acknowledged
          }).then(() => {
            // A step is complete only after its native readback has emitted
            // `step:n`. Clear the in-flight marker before opening the next
            // handshake; otherwise `ready:n+1` is mistaken for a protocol
            // violation even though the previous permit has settled.
            execution = undefined
            if (step < 3) child.stdin.write('next:' + step + '\n')
          }).catch(() => { failed = true; terminate() })
        } else if (state.startsWith('step:') && mode === 'twoLine') {
          const step = Number(state.slice('step:'.length))
          if (!pendingStep || pendingStep.step !== step || step !== lastStep + 1) {
            failed = true; terminate(); return
          }
          lastStep = step
          const current = pendingStep
          pendingStep = undefined
          current.resolve()
        } else { failed = true; terminate(); return }
      }
    })
    child.once('close', async code => {
      signal?.removeEventListener('abort', terminate)
      if (pendingStep) {
        pendingStep.reject(new Error('Input step ended without readback'))
        pendingStep = undefined
      }
      await execution
      if (failed || code !== 0 || signal?.aborted) reject(new Error('Preflight unavailable'))
      else resolve(output.trim())
    })
    const request = target ? { key: target.key, title: target.title, mode } : {}
    child.stdin.write(source + '\n' + JSON.stringify(request) + '\n')
    if (!permit) child.stdin.end()
  })
}

export const windowsPreflight: PreflightAdapter = {
  async list() { return JSON.parse(await run()) },
  async check(target, progress, signal, mode, permit) {
    const result = await run(target, progress, signal, mode, permit)
    return nativePreflightResults.find(value => value === result) ?? 'failed'
  },
}
