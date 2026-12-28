import { afterEach, describe, expect, it, vi } from 'vitest'
import { ComputerUseCoordinator } from './computer-use-coordinator'
import { ExternalControlSession, type ExternalControlAdapter } from './external-control-session'

type Snapshot = { target: string; focus: string; ready: boolean; text: string }
const initial = (): Snapshot => ({ target: 'window-1', focus: 'edit-1', ready: true, text: '' })

function setup(coordinator = new ComputerUseCoordinator()) {
  let current = initial()
  const adapter: ExternalControlAdapter<Snapshot> = {
    observe: vi.fn(async () => ({ ...current })),
    isReady: (snapshot, targetId) => snapshot.target === targetId && snapshot.ready,
    sameInputContext: (before, now) => before.target === now.target && before.focus === now.focus,
    dispatch: vi.fn(async (_snapshot, action) => {
      const inserted = action.type === 'typeText' ? action.text : action.type === 'lineBreak' ? '\n' : ''
      current = { ...current, text: current.text + inserted }
    }),
    verify: vi.fn((before, action, after) => {
      const inserted = action.type === 'typeText' ? action.text : action.type === 'lineBreak' ? '\n' : ''
      return after.text === before.text + inserted ? 'verified' : 'mismatch'
    })
  }
  const session = new ExternalControlSession(adapter, coordinator)
  session.authorize('grant', 'conversation', 'window-1')
  session.start('task', 'grant', 'conversation')
  return { session, adapter, coordinator, setCurrent: (snapshot: Snapshot) => { current = snapshot } }
}

afterEach(() => vi.useRealTimers())

describe('ExternalControlSession (adapter isolated; no OS input)', () => {
  it('requires an exact grant and produces a one-use, verified step receipt', async () => {
    const coordinator = new ComputerUseCoordinator()
    const session = new ExternalControlSession({
      observe: vi.fn(async () => initial()),
      isReady: () => true,
      sameInputContext: () => true,
      dispatch: vi.fn(async () => {}),
      verify: () => 'verified',
    }, coordinator)
    expect(() => session.start('task', 'unknown', 'conversation')).toThrow('Authorization mismatch')
    session.authorize('grant', 'conversation', 'window-1')
    session.start('task', 'grant', 'conversation')
    const frame = await session.observeFrame('task')
    const result = await session.execute('task', frame, { type: 'typeText', text: 'A' })
    expect(result).toEqual({ state: 'verified', sequence: 1 })
    expect(await session.execute('task', frame, { type: 'typeText', text: 'A' })).toEqual({ state: 'rejected' })
  })

  it('rejects a changed focus before dispatch and does not send input', async () => {
    const { session, adapter, setCurrent } = setup()
    const frame = await session.observeFrame('task')
    setCurrent({ ...initial(), focus: 'other-edit' })
    expect(await session.execute('task', frame, { type: 'typeText', text: 'A' })).toEqual({ state: 'rejected', sequence: 1 })
    expect(adapter.dispatch).not.toHaveBeenCalled()
  })

  it('fails closed if the selected target is not ready during observation', async () => {
    const { session, adapter, setCurrent } = setup()
    setCurrent({ ...initial(), ready: false })
    await expect(session.observeFrame('task')).rejects.toThrow('Target is not ready')
    expect(adapter.dispatch).not.toHaveBeenCalled()
    expect(() => session.start('again', 'grant', 'conversation')).toThrow('Authorization mismatch')
  })

  it('does not retry after dispatch ambiguity and revokes the task', async () => {
    const { session, adapter } = setup()
    const dispatch = vi.mocked(adapter.dispatch)
    dispatch.mockRejectedValueOnce(new Error('native acknowledgement lost'))
    const frame = await session.observeFrame('task')
    expect(await session.execute('task', frame, { type: 'typeText', text: 'A' })).toEqual({ state: 'uncertain', sequence: 1 })
    expect(dispatch).toHaveBeenCalledTimes(1)
    await expect(session.observeFrame('task')).rejects.toThrow('Task is not active')
  })

  it('stops after a readback mismatch instead of permitting an automatic retry', async () => {
    const { session, adapter } = setup()
    vi.mocked(adapter.verify).mockReturnValue('mismatch')
    const frame = await session.observeFrame('task')
    expect(await session.execute('task', frame, { type: 'typeText', text: 'A' })).toEqual({ state: 'notVerified', sequence: 1 })
    expect(adapter.dispatch).toHaveBeenCalledTimes(1)
    await expect(session.observeFrame('task')).rejects.toThrow('Task is not active')
  })

  it('keeps the shared desktop lock until a stopped in-flight dispatch settles', async () => {
    const coordinator = new ComputerUseCoordinator()
    const { session, adapter } = setup(coordinator)
    let finish!: () => void
    vi.mocked(adapter.dispatch).mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
    const frame = await session.observeFrame('task')
    const pending = session.execute('task', frame, { type: 'typeText', text: 'A' })
    await vi.waitFor(() => expect(adapter.dispatch).toHaveBeenCalledOnce())
    session.stop('task')

    const competing = new ExternalControlSession({
      observe: vi.fn(async () => initial()),
      isReady: () => true,
      sameInputContext: () => true,
      dispatch: vi.fn(async () => {}),
      verify: () => 'verified',
    }, coordinator)
    expect(() => competing.authorize('other', 'other-conversation', 'window-2')).toThrow('busy')
    finish()
    expect((await pending).state).toBe('uncertain')
    competing.authorize('other', 'other-conversation', 'window-2')
  })

  it('does not expose a grant to a different conversation', async () => {
    const session = new ExternalControlSession({
      observe: vi.fn(async () => initial()),
      isReady: () => true,
      sameInputContext: () => true,
      dispatch: vi.fn(async () => {}),
      verify: () => 'verified',
    })
    session.authorize('grant', 'conversation', 'window-1')
    expect(() => session.start('task', 'grant', 'other-conversation')).toThrow('Authorization mismatch')
    session.start('task', 'grant', 'conversation')
    await expect(session.observeFrame('task')).resolves.toBeTypeOf('string')
  })

})



