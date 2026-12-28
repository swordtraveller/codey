import { afterEach, describe, expect, it, vi } from 'vitest'
import { ComputerUseCoordinator } from './computer-use-coordinator'

const setup = () => {
  const c = new ComputerUseCoordinator()
  c.authorize('grant', 'conversation', 'window')
  const signal = c.startTask('task', 'grant', 'conversation')
  const frame = c.observeFrame('task', 'window')
  return { c, frame, signal, executor: vi.fn(async () => {}) }
}
const edit = { type: 'typeText', text: 'ok' } as const

afterEach(() => vi.useRealTimers())

describe('ComputerUseCoordinator (no OS input)', () => {
  it('requires an exact single-use grant and refuses competing authorizations', () => {
    const c = new ComputerUseCoordinator()
    expect(() => c.startTask('t', 'g', 'c1')).toThrow('Authorization mismatch')
    c.authorize('g', 'c1', 'w')
    expect(() => c.startTask('t', 'g', 'c2')).toThrow('Authorization mismatch')
    c.startTask('t', 'g', 'c1')
    expect(() => c.authorize('other', 'c2', 'w')).toThrow('busy')
    expect(() => c.startTask('other', 'g', 'c1')).toThrow('busy')
    c.stop('t')
    expect(() => c.startTask('t', 'g', 'c1')).toThrow('Authorization mismatch')
  })
  it('rejects stale frames and unsafe actions before invoking an executor', async () => {
    const { c, frame, executor } = setup()
    await expect(c.execute('task', 'old', edit, executor)).rejects.toThrow('Stale frame')
    for (const text of ['x'.repeat(121), 'a\nb', 'a\tb', '']) {
      await expect(c.execute('task', frame, { type: 'typeText', text }, executor)).rejects.toThrow('Text action')
    }
    await expect(c.execute('task', frame, { type: 'pressKey', key: 'Enter' } as never, executor)).rejects.toThrow('Key action')
    expect(executor).not.toHaveBeenCalled()
  })
  it('consumes a frame once, assigns sequences and ignores stale grant revocations', async () => {
    const { c, frame, executor, signal } = setup()
    c.revoke('other')
    await c.execute('task', frame, edit, executor)
    await expect(c.execute('task', frame, edit, executor)).rejects.toThrow('Stale frame')
    await c.execute('task', c.observeFrame('task', 'window'), edit, executor)
    expect(executor).toHaveBeenCalledTimes(2)
    expect(executor).toHaveBeenLastCalledWith(edit, signal, 2)
  })
  it('rejects expired frames and changed targets without input', async () => {
    vi.useFakeTimers()
    const { c, frame, executor, signal } = setup()
    vi.advanceTimersByTime(1000)
    await expect(c.execute('task', frame, edit, executor)).rejects.toThrow('Stale frame')
    expect(() => c.observeFrame('task', 'other')).toThrow('Target changed')
    expect(signal.aborted).toBe(true)
    expect(executor).not.toHaveBeenCalled()
  })
  it('revokes before a delayed executor settles, keeping the lock until silence', async () => {
    const { c, frame, signal } = setup()
    let finish!: () => void
    const pending = c.execute('task', frame, edit, () => new Promise<void>(resolve => { finish = resolve }))
    expect(() => c.observeFrame('task', 'window')).toThrow('busy')
    c.stop('task')
    expect(signal.aborted).toBe(true)
    expect(() => c.authorize('new', 'conversation', 'window')).toThrow('busy')
    finish()
    await expect(pending).rejects.toThrow('Task revoked')
    c.authorize('new', 'conversation', 'window')
  })
  it('does not retry after an unknown outcome', async () => {
    const { c, frame, signal } = setup()
    await expect(c.execute('task', frame, edit, async () => { throw new Error('lost') })).rejects.toThrow('lost')
    expect(signal.aborted).toBe(true)
    expect(() => c.observeFrame('task', 'window')).toThrow('not active')
  })
})
