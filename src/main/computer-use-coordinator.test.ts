import { describe, expect, it, vi } from 'vitest'
import { ComputerUseCoordinator } from './computer-use-coordinator'

const setup = () => {
  const c = new ComputerUseCoordinator()
  c.authorize('grant', 'conversation', 'window')
  c.startTask('task', 'grant', 'conversation')
  c.observeFrame('task', 'frame-1')
  return c
}
const noop = vi.fn(async () => {})

describe('ComputerUseCoordinator (no OS input)', () => {
  it('rejects missing or cross-conversation authorization with zero executor calls', async () => {
    const c = new ComputerUseCoordinator()
    c.authorize('g', 'c1', 'w')
    expect(() => c.startTask('t', 'g', 'c2')).toThrow('Authorization mismatch')
    expect(noop).not.toHaveBeenCalled()
  })
  it('serializes desktop tasks globally and rejects stale, duplicate and oversized actions', async () => {
    const c = setup()
    expect(() => c.startTask('other', 'grant', 'conversation')).toThrow('Desktop is busy')
    await expect(c.execute('task', 'old-frame', 1, { type: 'typeText', text: 'x' }, noop)).rejects.toThrow('Stale frame')
    await expect(c.execute('task', 'frame-1', 1, { type: 'typeText', text: 'x'.repeat(121) }, noop)).rejects.toThrow('Text action')
    await expect(c.execute('task', 'frame-1', 1, { type: 'pressKey', key: 'Enter' } as never, noop)).rejects.toThrow('Key action')
    expect(noop).not.toHaveBeenCalled()
    await c.execute('task', 'frame-1', 1, { type: 'typeText', text: 'ok' }, noop)
    await expect(c.execute('task', 'frame-1', 1, { type: 'pressKey', key: 'Backspace' }, noop)).rejects.toThrow('Stale frame')
    expect(noop).toHaveBeenCalledTimes(1)
  })
  it('revokes before a delayed executor settles and rejects later actions', async () => {
    const c = setup()
    let finish!: () => void
    const delayed = vi.fn((_action, _signal) => new Promise<void>(resolve => { finish = resolve }))
    const pending = c.execute('task', 'frame-1', 1, { type: 'pressKey', key: 'Delete' }, delayed)
    c.stop('task')
    expect(() => c.observeFrame('task', 'frame-2')).toThrow('Task is not active')
    finish()
    await expect(pending).rejects.toThrow('Task revoked')
    expect(delayed).toHaveBeenCalledTimes(1)
  })
  it('ignores stale grant revocation ids', async () => {
    const c = setup()
    const executor = vi.fn(async () => {})
    c.revoke('other')
    c.observeFrame('task', 'frame-2')
    await c.execute('task', 'frame-2', 1, { type: 'pressKey', key: 'Backspace' }, executor)
    expect(executor).toHaveBeenCalledTimes(1)
  })
})
