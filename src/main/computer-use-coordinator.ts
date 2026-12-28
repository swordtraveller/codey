import type { ProposedEdit } from '../shared/control-practice'
import { randomUUID } from 'node:crypto'

type Grant = { id: string; conversation: string; targetId: string; expires: number }
type Task = { id: string; frame?: { id: string; expires: number }; sequence: number; controller: AbortController }
type EditExecutor = (action: ProposedEdit, signal: AbortSignal, sequence: number) => Promise<void>

/** One owner. Revoking closes admission immediately, but an outstanding edit still holds the lock. */
export class ComputerUseCoordinator {
  private grant?: Grant
  private task?: Task
  private executorBusy = false

  authorize(id: string, conversation: string, targetId: string): void {
    if (!id || !conversation || !targetId) throw new Error('Invalid authorization binding')
    if (this.grant || this.executorBusy) throw new Error('Desktop is busy')
    this.grant = { id, conversation, targetId, expires: performance.now() + 60_000 }
  }

  revoke(grantId?: string): void {
    if (grantId !== undefined && this.grant?.id !== grantId) return
    const task = this.task
    this.task = undefined
    this.grant = undefined
    task?.controller.abort()
  }

  startTask(id: string, grantId: string, conversation: string): AbortSignal {
    if (this.executorBusy || this.task) throw new Error('Desktop is busy')
    if (!id || !this.grant || this.grant.id !== grantId || this.grant.conversation !== conversation ||
        performance.now() >= this.grant.expires) throw new Error('Authorization mismatch')
    this.task = { id, sequence: 0, controller: new AbortController() }
    return this.task.controller.signal
  }

  observeFrame(taskId: string, targetId: string): string {
    const task = this.requireTask(taskId)
    if (this.executorBusy) throw new Error('Desktop is busy')
    if (targetId !== this.grant?.targetId) {
      this.revoke()
      throw new Error('Target changed')
    }
    task.frame = { id: randomUUID(), expires: performance.now() + 1000 }
    return task.frame.id
  }

  async execute(taskId: string, frameId: string, action: ProposedEdit, executor: EditExecutor): Promise<void> {
    const task = this.requireTask(taskId)
    if (this.executorBusy) throw new Error('Desktop is busy')
    if (!task.frame || task.frame.id !== frameId || performance.now() >= task.frame.expires) throw new Error('Stale frame')
    if (!action || typeof action !== 'object') throw new Error('Action rejected')
    if (action.type === 'typeText') {
      if (typeof action.text !== 'string' || !action.text || action.text.length > 120 || /[\x00-\x1f\x7f]/.test(action.text)) throw new Error('Text action rejected')
    } else if (action.type === 'pressKey') {
      if (!['Backspace', 'Delete', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(action.key)) throw new Error('Key action rejected')
    } else if (action.type !== 'lineBreak') throw new Error('Action rejected')
    task.frame = undefined
    this.executorBusy = true
    try {
      await executor(action, task.controller.signal, ++task.sequence)
      if (this.task !== task) throw new Error('Task revoked')
    } catch (error) {
      this.stop(taskId) // Unknown outcome: never retry under the same authorization.
      throw error
    } finally {
      this.executorBusy = false
    }
  }

  stop(taskId: string): void {
    if (this.task?.id === taskId) this.revoke()
  }

  private requireTask(id: string): Task {
    if (!this.task || this.task.id !== id || !this.grant || performance.now() >= this.grant.expires) throw new Error('Task is not active')
    return this.task
  }
}
