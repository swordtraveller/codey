import { randomUUID } from 'node:crypto'
import type { PracticeEvent, PracticeMode, PracticeOutcome, PracticeStep } from '../shared/control-practice'
import { ComputerUseCoordinator } from './computer-use-coordinator'

function wait(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  return new Promise(resolve => {
    const timer = setTimeout(finish, ms)
    function finish(): void {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    signal.addEventListener('abort', finish, { once: true })
  })
}

// Fixed fixtures only: no user text, model actions, OS handles or scripts cross this boundary.
function practicePlan(mode: PracticeMode): (PracticeStep & { delay: number })[] {
  const steps: (PracticeStep & { delay: number })[] = []
  let before = { text: '', caret: 0 }
  function add(edit: PracticeStep['edit'], text: string, delay: number, caret = text.length): void {
    const after = { text, caret }
    steps.push({ edit, before, after, delay })
    before = after
  }
  if (mode === 'lines') {
    for (let n = 1; n <= 10; n++) {
      if (n > 1) add({ type: 'lineBreak' }, before.text + '\n', 1000)
      add({ type: 'typeText', text: String(n) }, before.text + n, n === 1 ? 1000 : 0)
    }
  } else if (mode === 'edit') {
    const initial = '验收甲\n编号 731'
    add({ type: 'typeText', text: '验收甲' }, '验收甲', 1000)
    add({ type: 'lineBreak' }, '验收甲\n', 500)
    add({ type: 'typeText', text: '编号 731' }, initial, 0)
    add({ type: 'pressKey', key: 'Home' }, initial, 1200, 4)
    add({ type: 'pressKey', key: 'ArrowLeft' }, initial, 300, 3)
    add({ type: 'pressKey', key: 'Backspace' }, '验收\n编号 731', 300, 2)
    add({ type: 'typeText', text: '乙' }, '验收乙\n编号 731', 400, 3)
  } else throw new Error('Unknown practice')
  return steps
}

type PracticeHost = {
  focused: () => boolean
  send: (event: PracticeEvent) => void
  registerStop: (stop: () => void) => boolean
  unregisterStop: () => void
}
type Run = {
  id: string
  conversation: string
  target: string
  plan: ReturnType<typeof practicePlan>
  signal: AbortSignal
  deadline: ReturnType<typeof setTimeout>
  started: boolean
  pending?: { sequence: number; expires: number; settle: (verified: boolean) => void }
  stop?: { at: number; outcome: 'stopped' | 'interrupted' }
}

/** The only executor is a synchronous edit on the mounted Codey practice pad. */
export class ControlPractice {
  private coordinator = new ComputerUseCoordinator()
  private run?: Run

  constructor(private host: PracticeHost) {}

  active(conversation?: string): boolean {
    return !!this.run && (conversation === undefined || conversation === this.run.conversation)
  }

  activeInProject(projectId: string): boolean {
    return !!this.run?.conversation.startsWith(projectId + ':')
  }

  authorize(conversation: string, target: string, mode: PracticeMode): string {
    if (this.run) throw new Error('Desktop is busy')
    if (!this.host.focused()) throw new Error('Window not focused')
    const plan = practicePlan(mode)
    const id = randomUUID()
    if (!this.host.registerStop(() => this.stop(id))) throw new Error('Shortcut unavailable')
    try {
      const grant = randomUUID()
      this.coordinator.authorize(grant, conversation, target)
      const signal = this.coordinator.startTask(id, grant, conversation)
      const deadline = setTimeout(() => this.stop(id, 'interrupted'), 60_000)
      this.run = { id, conversation, target, plan, signal, deadline, started: false }
      return id
    } catch (error) {
      this.coordinator.revoke()
      this.host.unregisterStop()
      throw error
    }
  }

  async ready(id: string, target: string): Promise<void> {
    const run = this.run
    if (!run || run.id !== id || run.started || run.stop) return
    run.started = true
    try {
      if (target !== run.target || !this.host.focused()) throw new Error('Target changed')
      for (const { delay, ...step } of run.plan) {
        if (delay) await wait(delay, run.signal)
        run.signal.throwIfAborted()
        if (!this.host.focused()) throw new Error('Focus lost')
        const frame = this.coordinator.observeFrame(id, target)
        await this.coordinator.execute(id, frame, step.edit, async (_, signal, sequence) => {
          signal.throwIfAborted()
          const timeout = setTimeout(() => this.stop(id, 'interrupted'), 1000)
          const verified = await new Promise<boolean>(settle => {
            run.pending = { sequence, expires: performance.now() + 1000, settle }
            this.host.send({ type: 'step', id, sequence, step, expires: Date.now() + 1000 })
          }).finally(() => clearTimeout(timeout))
          if (!verified) throw new Error('Unverified edit')
        })
      }
      this.finish(run, 'verified')
    } catch {
      this.finish(run, 'interrupted')
    }
  }

  acknowledge(id: string, sequence: number, verified: boolean): void {
    const run = this.run
    if (!run || run.id !== id || !run.pending || run.pending.sequence !== sequence) return
    run.pending.settle(verified === true && performance.now() < run.pending.expires)
    run.pending = undefined
  }

  stop(id: string, outcome: 'stopped' | 'interrupted' = 'stopped'): void {
    const run = this.run
    if (!run || run.id !== id || run.stop) return
    run.stop = { at: performance.now(), outcome }
    this.coordinator.stop(id)
    if (!run.started) this.finish(run, outcome)
    else if (run.pending) this.host.send({ type: 'stopping', id })
    // During a delay, abort wakes ready(). During a step, keep ownership until ack or teardown.
  }

  interrupt(): void {
    if (this.run) this.stop(this.run.id, 'interrupted')
  }

  // The renderer has closed its local input gate, unmounted the pad or exited.
  detach(id?: string): void {
    const run = this.run
    if (!run || (id !== undefined && run.id !== id)) return
    run.pending?.settle(false)
    run.pending = undefined
    this.interrupt()
  }

  private finish(run: Run, outcome: PracticeOutcome): void {
    if (this.run !== run) return
    clearTimeout(run.deadline)
    this.coordinator.stop(run.id)
    this.host.unregisterStop()
    this.run = undefined
    this.host.send({ type: 'ended', id: run.id, outcome: run.stop?.outcome ?? outcome,
      stopMs: run.stop && Math.ceil(performance.now() - run.stop.at) })
  }
}
