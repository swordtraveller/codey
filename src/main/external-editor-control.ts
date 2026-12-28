import { randomUUID } from 'node:crypto'
import type { WindowChoice } from '../shared/observation'
import { isSafeExternalEditorText, type ExternalEditorProgress, type ExternalEditorResult } from '../shared/external-editor'
import type { WindowTarget } from './window-observer'
import type { WindowsEditSnapshot } from './windows-external-control'
import { ExternalControlSession, type ExternalControlAdapter } from './external-control-session'

type Host = {
  focused(): boolean
  registerStop(stop: () => void): boolean
  unregisterStop(): void
  send(id: string, state: ExternalEditorProgress): void
}

type Timing = { readyMs: number; stableMs: number; pollMs: number }
type Choice = { conversation: string; target: WindowTarget; expires: number }
type Run = { id: string; conversation: string; taskId: string; controller: AbortController; session: ExternalControlSession<WindowsEditSnapshot> }

const defaultTiming: Timing = { readyMs: 30_000, stableMs: 5_000, pollMs: 100 }

function pause(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(done, ms)
    const abort = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      reject(new Error('Stopped'))
    }
    function done(): void {
      signal.removeEventListener('abort', abort)
      resolve()
    }
    signal.addEventListener('abort', abort, { once: true })
  })
}

/** One explicitly selected standard Edit/RichEdit target, one user-authored insertion, one readback. */
export class ExternalEditorControl {
  private choices = new Map<string, Choice>()
  private run?: Run

  constructor(
    private readonly listWindows: () => Promise<WindowTarget[]>,
    private readonly adapter: ExternalControlAdapter<WindowsEditSnapshot>,
    private readonly host: Host,
    private readonly timing: Timing = defaultTiming,
  ) {}

  active(conversation?: string): boolean {
    return !!this.run && (conversation === undefined || this.run.conversation === conversation)
  }

  activeInProject(projectId: string): boolean {
    return !!this.run?.conversation.startsWith(projectId + ':')
  }

  async list(conversation: string): Promise<WindowChoice[]> {
    if (this.run) throw new Error('Desktop busy')
    const choices = new Map<string, Choice>()
    this.choices = choices
    const targets = await this.listWindows()
    if (choices !== this.choices) return []
    const expires = Date.now() + 60_000
    return targets.map(target => {
      const id = randomUUID()
      choices.set(id, { conversation, target, expires })
      return { id, label: `${target.app} (${target.pid}) — ${target.title}` }
    })
  }

  async start(conversation: string, id: string, text: string): Promise<ExternalEditorResult> {
    if (this.run) return 'busy'
    const choice = this.choices.get(id)
    this.choices.clear()
    if (!choice || choice.conversation !== conversation || choice.expires <= Date.now() ||
        !this.host.focused() || !isSafeExternalEditorText(text)) return 'rejected'
    if (!this.host.registerStop(() => this.stop(id))) return 'busy'

    const taskId = randomUUID()
    const controller = new AbortController()
    const session = new ExternalControlSession(this.adapter)
    const run: Run = { id, conversation, taskId, controller, session }
    this.run = run
    let dispatchAttempted = false
    try {
      const grantId = randomUUID()
      session.authorize(grantId, conversation, choice.target.key)
      session.start(taskId, grantId, conversation)

      let baseline: WindowsEditSnapshot | undefined
      let stableAt = 0
      const deadline = performance.now() + this.timing.readyMs
      this.host.send(id, 'waiting')
      while (true) {
        controller.signal.throwIfAborted()
        if (!baseline && performance.now() >= deadline) return 'timeout'
        let current: WindowsEditSnapshot | undefined
        try { current = await this.adapter.observe(choice.target.key, controller.signal) }
        catch {
          controller.signal.throwIfAborted()
          if (baseline) return 'changed'
        }
        controller.signal.throwIfAborted()
        const now = performance.now()
        if (!baseline && now >= deadline) return 'timeout'
        if (current && current.title !== choice.target.title) return 'changed'
        if (current && this.adapter.isReady(current, choice.target.key)) {
          if (!baseline) {
            baseline = current
            stableAt = now
            this.host.send(id, 'checking')
          } else if (!this.adapter.sameInputContext(baseline, current)) {
            return 'changed'
          }
          if (now - stableAt >= this.timing.stableMs) break
        } else if (baseline) {
          return 'changed'
        }
        await pause(this.timing.pollMs, controller.signal)
      }

      const frame = await session.observeFrame(taskId, baseline)
      dispatchAttempted = true
      const receipt = await session.execute(taskId, frame, { type: 'typeText', text })
      return receipt.state
    } catch {
      return controller.signal.aborted ? 'stopped' : dispatchAttempted ? 'uncertain' : 'rejected'
    } finally {
      session.stop(taskId)
      if (this.run === run) this.run = undefined
      this.host.unregisterStop()
    }
  }

  stop(id: string): void {
    const run = this.run
    if (!run || (id !== run.id && id !== run.taskId)) return
    run.controller.abort()
    run.session.stop(run.taskId)
  }

  detach(): void {
    this.choices = new Map()
    if (this.run) this.stop(this.run.taskId)
  }
}
