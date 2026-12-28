import { randomUUID } from 'node:crypto'
import type { WindowChoice } from '../shared/observation'
import type { ProposedEdit } from '../shared/control-practice'
import { ComputerUseCoordinator } from './computer-use-coordinator'
import { isSafeInsertion, notepadModes, type NotepadMode, type PreflightProgress, type PreflightResult } from '../shared/notepad-preflight'
import type { WindowTarget } from './window-observer'

// The helper asks for each narrowly-scoped step only after settling and only
// while the exact target remains bound. No permit is available to focus checks.
export type PermitInput = (step: number, dispatch: () => Promise<void>) => Promise<void>

export type PreflightAdapter = {
  list(): Promise<WindowTarget[]>
  check(target: WindowTarget, progress: (state: PreflightProgress) => void, signal: AbortSignal, mode: NotepadMode, permit?: PermitInput, text?: string): Promise<PreflightResult>
}

type Host = {
  focused(): boolean
  registerStop(stop: () => void): boolean
  unregisterStop(): void
  send(id: string, state: PreflightProgress): void
}

// All modes share one desktop lock, but never a selection or a grant.
export class NotepadPreflight {
  private coordinator = new ComputerUseCoordinator()
  private choices = new Map<string, { mode: NotepadMode; conversation: string; target: WindowTarget; expires: number }>()
  private run?: { conversation: string; id: string; controller: AbortController }

  constructor(private adapter: PreflightAdapter, private host: Host) {}

  active(conversation?: string): boolean {
    return !!this.run && (conversation === undefined || conversation === this.run.conversation)
  }

  activeInProject(projectId: string): boolean {
    return !!this.run?.conversation.startsWith(projectId + ':')
  }

  async list(conversation: string, mode: NotepadMode = 'focus'): Promise<WindowChoice[]> {
    if (this.run) throw new Error('Desktop busy')
    if (!notepadModes.includes(mode)) throw new Error('Invalid mode')
    const choices: typeof this.choices = new Map()
    this.choices = choices
    const targets = await this.adapter.list()
    if (choices !== this.choices) return []
    const expires = Date.now() + 60_000
    return targets.map(target => {
      const id = randomUUID()
      choices.set(id, { mode, conversation, target, expires })
      return { id, label: `${target.app} (${target.pid}) — ${target.title}` }
    })
  }

  async start(conversation: string, id: string, mode: NotepadMode = 'focus', text?: string): Promise<PreflightResult> {
    if (this.run) return 'busy'
    const choice = this.choices.get(id)
    this.choices.clear()
    if (!choice || choice.mode !== mode || choice.conversation !== conversation || choice.expires <= Date.now() || !this.host.focused()) return 'changed'
    if (mode === 'insert') {
      if (!isSafeInsertion(text)) return 'failed'
    } else if (text !== undefined) return 'failed'
    const actions: ProposedEdit[] = mode === 'single' ? [{ type: 'typeText', text: '验' }]
      : mode === 'twoLine' ? [{ type: 'typeText', text: '验收甲' }, { type: 'lineBreak' }, { type: 'typeText', text: '编号 731' }]
      : mode === 'takeover' ? Array.from({ length: 10 }, (_, index) => [
        { type: 'typeText', text: String(index + 1) } as const,
        ...(index < 9 ? [{ type: 'lineBreak' } as const] : []),
      ]).flat()
      : mode === 'replace' ? [{ type: 'typeText', text: '乙' }]
      : text !== undefined ? [{ type: 'typeText', text }] : []
    const controller = new AbortController()
    if (!this.host.registerStop(() => this.stop(id))) return 'busy'
    this.run = { conversation, id, controller }
    const timer = setTimeout(() => controller.abort('timeout'), mode === 'takeover' ? 58_000 : 45_000)
    const { signal } = controller
    let result: PreflightResult = 'failed'
    let issued = 0
    let acknowledged = 0
    try {
      let permit: PermitInput | undefined
      if (actions.length) {
        const grant = randomUUID()
        this.coordinator.authorize(grant, conversation, choice.target.key)
        this.coordinator.startTask(id, grant, conversation)
        signal.addEventListener('abort', () => this.coordinator.revoke(grant), { once: true })
        permit = async (step, dispatch) => {
          signal.throwIfAborted()
          if (step !== issued + 1 || !actions[step - 1] || this.run?.id !== id) throw new Error('Invalid input request')
          const frame = this.coordinator.observeFrame(id, choice.target.key)
          await this.coordinator.execute(id, frame, actions[step - 1], async () => {
            issued = step
            await dispatch()
          })
          acknowledged = step
        }
      }
      result = await this.adapter.check(choice.target, state => {
        if (!signal.aborted && this.run?.id === id) this.host.send(id, state)
      }, signal, mode, permit, text)
    } catch { /* Do not forward native diagnostics to the UI. */ }
    finally {
      // The adapter settles only after the helper has closed, even on abort.
      this.coordinator.stop(id)
      clearTimeout(timer)
      this.run = undefined
      this.host.unregisterStop()
    }
    // A user stop between readbacks leaves a known prefix. Never say that
    // nothing was written, or that a step still in flight was confirmed.
    if (mode === 'takeover' && signal.aborted && signal.reason !== 'timeout' && issued === acknowledged) return 'stopped'
    // After releasing the one-shot permit, a missing reply cannot prove no input.
    const requiredSteps = actions.length
    if (issued > 0) return !signal.aborted && result === 'verified' && issued === requiredSteps ? 'verified' : 'uncertain'
    if ((result === 'verified' && requiredSteps > 0) || (requiredSteps > 0 && result === 'passed')) return 'failed'
    return signal.aborted ? (signal.reason === 'timeout' ? 'timeout' : 'stopped') : result
  }

  stop(id: string): void {
    if (this.run?.id === id) this.run.controller.abort()
  }

  detach(): void {
    this.choices = new Map()
    this.run?.controller.abort()
  }
}
