import type { ProposedEdit } from '../shared/control-practice'
import { ComputerUseCoordinator } from './computer-use-coordinator'

export type ExternalControlVerification = 'verified' | 'mismatch' | 'uncertain'
export type ExternalControlReceipt = {
  state: 'verified' | 'notVerified' | 'uncertain' | 'rejected'
  sequence?: number
}

/**
 * Native adapter contract for one bounded action in an explicitly selected external window.
 * `dispatch` must re-check target identity and input focus immediately before each native input
 * unit; a prior `observe` is evidence, not an atomic focus lock.
 */
export type ExternalControlAdapter<Snapshot> = {
  observe(targetId: string, signal: AbortSignal): Promise<Snapshot>
  isReady(snapshot: Snapshot, targetId: string): boolean
  sameInputContext(before: Snapshot, current: Snapshot): boolean
  dispatch(snapshot: Snapshot, action: ProposedEdit, signal: AbortSignal): Promise<void>
  verify(before: Snapshot, action: ProposedEdit, after: Snapshot): ExternalControlVerification
}

type Grant = { conversation: string; targetId: string }
type Frame<Snapshot> = { snapshot: Snapshot; targetId: string }
type Run<Snapshot> = {
  id: string
  targetId: string
  signal: AbortSignal
  frames: Map<string, Frame<Snapshot>>
}

function copyAction(action: ProposedEdit): ProposedEdit {
  if (!action || typeof action !== 'object') return action
  if (action.type === 'typeText') return { type: 'typeText', text: action.text }
  if (action.type === 'lineBreak') return { type: 'lineBreak' }
  if (action.type === 'pressKey') return { type: 'pressKey', key: action.key }
  return action
}

/** Trusted-side gate. It never exposes native handles or snapshots as authorization tokens. */
export class ExternalControlSession<Snapshot> {
  private grants = new Map<string, Grant>()
  private run?: Run<Snapshot>

  constructor(
    private readonly adapter: ExternalControlAdapter<Snapshot>,
    private readonly coordinator = new ComputerUseCoordinator(),
  ) {}

  authorize(grantId: string, conversation: string, targetId: string): void {
    if (this.run || !grantId || !conversation || !targetId) throw new Error('Invalid authorization binding')
    this.coordinator.authorize(grantId, conversation, targetId)
    this.grants.set(grantId, { conversation, targetId })
  }

  start(taskId: string, grantId: string, conversation: string): void {
    const grant = this.grants.get(grantId)
    if (!grant || grant.conversation !== conversation || this.run) throw new Error('Authorization mismatch')
    const signal = this.coordinator.startTask(taskId, grantId, conversation)
    this.grants.delete(grantId)
    this.run = { id: taskId, targetId: grant.targetId, signal, frames: new Map() }
  }

  async observeFrame(taskId: string, expected?: Snapshot): Promise<string> {
    const run = this.requireRun(taskId)
    try {
      run.signal.throwIfAborted()
      const snapshot = await this.adapter.observe(run.targetId, run.signal)
      run.signal.throwIfAborted()
      if (this.run !== run || !this.adapter.isReady(snapshot, run.targetId) ||
          (expected !== undefined && !this.adapter.sameInputContext(expected, snapshot))) throw new Error('Target is not ready')
      const frameId = this.coordinator.observeFrame(taskId, run.targetId)
      run.frames.set(frameId, { snapshot, targetId: run.targetId })
      return frameId
    } catch (error) {
      this.stop(taskId)
      throw error
    }
  }

  async execute(taskId: string, frameId: string, proposed: ProposedEdit): Promise<ExternalControlReceipt> {
    const run = this.requireRun(taskId)
    const frame = run.frames.get(frameId)
    run.frames.delete(frameId)
    if (!frame || frame.targetId !== run.targetId) return { state: 'rejected' }

    const action = copyAction(proposed)
    let sequence: number | undefined
    let dispatchStarted = false
    let verification: ExternalControlVerification | undefined
    try {
      await this.coordinator.execute(taskId, frameId, action, async (approved, signal, assignedSequence) => {
        sequence = assignedSequence
        signal.throwIfAborted()
        const current = await this.adapter.observe(run.targetId, signal)
        signal.throwIfAborted()
        if (this.run !== run || !this.adapter.isReady(current, run.targetId) ||
            !this.adapter.sameInputContext(frame.snapshot, current)) {
          throw new Error('Input context changed')
        }
        // The native adapter performs its own last-moment target/focus checks.
        dispatchStarted = true
        await this.adapter.dispatch(current, approved, signal)
        signal.throwIfAborted()
        const after = await this.adapter.observe(run.targetId, signal)
        signal.throwIfAborted()
        if (this.run !== run || !this.adapter.isReady(after, run.targetId)) {
          verification = 'uncertain'
          return
        }
        verification = this.adapter.verify(frame.snapshot, approved, after)
      })
    } catch {
      if (dispatchStarted) {
        this.stop(taskId)
        return { state: 'uncertain', sequence }
      }
      // The coordinator revokes on errors from the executor. Validation failures that happen
      // before dispatch do not consume input, but no stale frame is retained by this session.
      if (this.run === run && run.signal.aborted) this.stop(taskId)
      return { state: 'rejected', sequence }
    }

    if (verification === 'verified') return { state: 'verified', sequence }
    this.stop(taskId)
    return { state: verification === 'mismatch' ? 'notVerified' : 'uncertain', sequence }
  }

  stop(taskId?: string): void {
    if (taskId !== undefined && this.run?.id !== taskId) return
    const run = this.run
    if (run) this.coordinator.stop(run.id)
    else this.coordinator.revoke()
    this.run = undefined
    this.grants.clear()
  }

  private requireRun(taskId: string): Run<Snapshot> {
    if (!this.run || this.run.id !== taskId || this.run.signal.aborted) throw new Error('Task is not active')
    return this.run
  }
}
