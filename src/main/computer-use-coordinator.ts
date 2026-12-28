/** Safety state machine for the next Computer Use phase. It deliberately has no OS input implementation. */
export type ProposedEdit =
  | { type: 'typeText'; text: string }
  | { type: 'pressKey'; key: 'Backspace' | 'Delete' | 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown' | 'Home' | 'End' }
export type EditExecutor = (action: ProposedEdit, signal: AbortSignal) => Promise<void>
type Grant = { id: string; conversation: string; targetId: string }
type Task = { id: string; grantId: string; conversation: string; frameId?: string; lastSequence: number; controller: AbortController }

/** One active desktop task globally; stop invalidates authorization before awaiting an in-flight fake/native executor. */
export class ComputerUseCoordinator {
  private grant?: Grant
  private task?: Task
  private executorBusy = false
  private generation = 0

  authorize(id: string, conversation: string, targetId: string): void {
    if (!id || !conversation || !targetId) throw new Error('Invalid authorization binding')
    this.revoke()
    this.grant = { id, conversation, targetId }
  }

  revoke(grantId?: string): void {
    if (grantId !== undefined && this.grant?.id !== grantId) return
    this.generation++
    this.task?.controller.abort()
    this.task = undefined
    this.grant = undefined
  }

  startTask(id: string, grantId: string, conversation: string): void {
    if (this.executorBusy || this.task) throw new Error('Desktop is busy')
    if (!this.grant || this.grant.id !== grantId || this.grant.conversation !== conversation) throw new Error('Authorization mismatch')
    this.task = { id, grantId, conversation, lastSequence: 0, controller: new AbortController() }
  }

  observeFrame(taskId: string, frameId: string): void {
    const task = this.requireTask(taskId)
    if (!frameId) throw new Error('Invalid frame')
    task.frameId = frameId
  }

  async execute(taskId: string, frameId: string, sequence: number, action: ProposedEdit, executor: EditExecutor): Promise<void> {
    const task = this.requireTask(taskId)
    if (this.executorBusy) throw new Error('Desktop is busy')
    if (task.frameId !== frameId || !Number.isSafeInteger(sequence) || sequence <= task.lastSequence) throw new Error('Stale frame or sequence')
    if (!action || typeof action !== 'object') throw new Error('Action rejected')
    if (action.type === 'typeText') {
      if (typeof action.text !== 'string' || !action.text || action.text.length > 120 || /[\r\n]/.test(action.text)) throw new Error('Text action rejected')
    } else if (action.type === 'pressKey') {
      if (!['Backspace', 'Delete', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(action.key)) throw new Error('Key action rejected')
    } else throw new Error('Action rejected')
    task.lastSequence = sequence
    this.executorBusy = true
    const generation = this.generation
    try {
      task.controller.signal.throwIfAborted()
      await executor(action, task.controller.signal)
      if (generation !== this.generation || this.task !== task) throw new Error('Task revoked')
    } finally {
      this.executorBusy = false
    }
  }

  stop(taskId: string): void {
    if (this.task?.id !== taskId) return
    this.generation++
    this.task.controller.abort()
    this.task = undefined
  }

  private requireTask(id: string): Task {
    if (!this.task || this.task.id !== id || this.task.controller.signal.aborted) throw new Error('Task is not active')
    return this.task
  }
}
