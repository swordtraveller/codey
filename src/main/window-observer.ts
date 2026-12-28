import { randomUUID } from 'node:crypto'
import type { ImageAttachment } from '../shared/image-attachments'
import type { CaptureMetrics, WindowChoice } from '../shared/observation'

export type WindowTarget = { key: string; title: string; app: string; pid: number }
export type WindowObservation = { title: string; controls: string; image: ImageAttachment; capture?: CaptureMetrics }
export class ObservationUnavailableError extends Error {}
export type Observe = (signal: AbortSignal) => Promise<WindowObservation>
export type WindowAdapter = {
  list(): Promise<WindowTarget[]>
  read(key: string, signal: AbortSignal): Promise<WindowObservation>
}

export class WindowObserver {
  private choices = new Map<string, WindowTarget>()
  private grant?: { id: string; conversation: string; target: WindowTarget; unavailable?: boolean; controller: AbortController }

  constructor(private readonly adapter: WindowAdapter) {}

  async list(): Promise<WindowChoice[]> {
    const choices = new Map<string, WindowTarget>()
    this.choices = choices
    const targets = await this.adapter.list()
    return targets.map(target => {
      const id = randomUUID()
      choices.set(id, target)
      return { id, label: `${target.app} (${target.pid}) — ${target.title}` }
    })
  }

  authorize(conversation: string, choice: string, replaceId?: string): string {
    const target = this.choices.get(choice)
    const previous = this.grant
    // Replacement must be explicit, atomic and limited to this paused grant.
    if (!target || previous?.id !== replaceId || (previous &&
      (!previous.unavailable || previous.conversation !== conversation))) {
      throw new Error('Select an available window first')
    }
    this.choices.clear()
    const id = randomUUID()
    this.grant = { id, target, conversation, controller: new AbortController() }
    previous?.controller.abort()
    return id
  }

  revoke(id?: string): void {
    if (id !== undefined && this.grant?.id !== id) return
    this.grant?.controller.abort()
    this.grant = undefined
    this.choices = new Map()
  }

  get authorized(): boolean {
    return !!this.grant
  }

  active(conversation: string): boolean {
    return this.grant?.conversation === conversation
  }

  // Bind once at dispatch, not after async project/config reads. An expired
  // observation must never become an ordinary tool-enabled development turn.
  bind(conversation: string, id: string) {
    const grant = this.grant
    if (!grant || grant.conversation !== conversation || grant.id !== id) return undefined
    const signal = grant.controller.signal
    return {
      signal,
      read: async (turn: AbortSignal) => {
        const combined = AbortSignal.any([turn, signal])
        combined.throwIfAborted()
        // Keep the mode locked after losing a target. Never retry a potentially
        // recycled handle, switch windows or silently enable development tools.
        if (grant.unavailable) throw new ObservationUnavailableError('Window must be reauthorized')
        try {
          const result = await this.adapter.read(grant.target.key, combined)
          combined.throwIfAborted()
          return result
        } catch {
          combined.throwIfAborted()
          grant.unavailable = true
          throw new ObservationUnavailableError('Window unavailable')
        }
      },
    }
  }
}
