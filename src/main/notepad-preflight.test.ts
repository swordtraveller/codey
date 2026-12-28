import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NotepadMode, PreflightProgress, PreflightResult } from '../shared/notepad-preflight'
import { NotepadPreflight, type PermitInput } from './notepad-preflight'

const target = { key: 'hidden', title: '无标题', pid: 12, app: 'Notepad' }
const conversation = 'p:one'
function setup() {
  const host = {
    focused: vi.fn(() => true),
    registerStop: vi.fn((_stop: () => void) => true),
    unregisterStop: vi.fn(),
    send: vi.fn(),
  }
  let finish!: (value: PreflightResult) => void
  const adapter = {
    list: vi.fn(async () => [target]),
    check: vi.fn((_target: typeof target, _progress: (state: PreflightProgress) => void, _signal: AbortSignal, _mode: NotepadMode, _permit?: PermitInput) =>
      new Promise<PreflightResult>(resolve => { finish = resolve })),
  }
  const probe = new NotepadPreflight(adapter, host)
  const choose = async (mode: NotepadMode = 'focus') => (await probe.list(conversation, mode))[0].id
  return { host, adapter, probe, choose, finish: (value: PreflightResult) => finish(value) }
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('Notepad focus preflight', () => {
  it('exposes only opaque, single-use choices, binds the exact selected target and makes no input grant', async () => {
    const { probe, host, adapter, finish } = setup()
    const [choice] = await probe.list(conversation)
    expect(choice).toEqual({ id: expect.any(String), label: 'Notepad (12) — 无标题' })
    expect(adapter.check).not.toHaveBeenCalled()
    const result = probe.start(conversation, choice.id)
    const [selected, progress] = adapter.check.mock.calls[0]
    expect(selected).toBe(target)
    expect(adapter.check.mock.calls[0][4]).toBeUndefined()
    host.focused.mockReturnValue(false) // user must leave Codey to focus Notepad
    progress('waiting')
    progress('checking')
    expect(host.send.mock.calls).toEqual([[choice.id, 'waiting'], [choice.id, 'checking']])
    finish('passed')
    expect(await result).toBe('passed')
    expect(probe.active()).toBe(false)
    host.focused.mockReturnValue(true)
    expect(await probe.start(conversation, choice.id)).toBe('changed')
    expect(adapter.check).toHaveBeenCalledOnce()
    expect(host.unregisterStop).toHaveBeenCalledOnce()
  })
  it('rejects stale, expired, cross-session and unfocused requests before starting a helper', async () => {
    const { probe, adapter, choose, host } = setup()
    const old = await choose()
    await choose()
    expect(await probe.start(conversation, old)).toBe('changed')
    expect(await probe.start('p:two', await choose())).toBe('changed')
    const id = await choose()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await probe.start(conversation, id)).toBe('changed')
    host.focused.mockReturnValueOnce(false)
    expect(await probe.start(conversation, await choose())).toBe('changed')
    host.registerStop.mockReturnValueOnce(false)
    expect(await probe.start(conversation, await choose())).toBe('busy')
    expect(adapter.check).not.toHaveBeenCalled()
  })
  it.each(['shortcut', 'button', 'detach', 'timeout'])('holds the lock through helper shutdown on %s', async method => {
    const { probe, adapter, choose, host, finish } = setup()
    const id = await choose()
    const result = probe.start(conversation, id)
    const [, progress, signal] = adapter.check.mock.calls[0]
    probe.stop('stale')
    expect(signal.aborted).toBe(false)
    if (method === 'shortcut') host.registerStop.mock.calls[0][0]()
    if (method === 'button') probe.stop(id)
    if (method === 'detach') probe.detach()
    if (method === 'timeout') await vi.advanceTimersByTimeAsync(45_000)
    expect(signal.aborted).toBe(true)
    expect(probe.active(conversation)).toBe(true)
    expect(probe.activeInProject('p')).toBe(true)
    expect(await probe.start('q:two', id)).toBe('busy')
    await expect(probe.list('q:two')).rejects.toThrow('busy')
    expect(host.unregisterStop).not.toHaveBeenCalled()
    progress('checking')
    expect(host.send).not.toHaveBeenCalled()
    finish('passed')
    expect(await result).toBe(method === 'timeout' ? 'timeout' : 'stopped')
    expect(probe.active()).toBe(false)
    expect(host.unregisterStop).toHaveBeenCalledOnce()
  })
  it('invalidates an outstanding list on detach and sanitizes helper errors', async () => {
    const { probe, adapter, choose, host } = setup()
    const list = probe.list(conversation)
    probe.detach()
    expect(await list).toEqual([])
    adapter.check.mockRejectedValueOnce(new Error('native data'))
    expect(await probe.start(conversation, await choose())).toBe('failed')
    expect(host.unregisterStop).toHaveBeenCalledOnce()
    expect(probe.active()).toBe(false)
  })
})

describe('Notepad single-character authorization', () => {
  it('binds the choice to one explicit mode in both directions', async () => {
    const { probe, adapter, choose } = setup()
    await expect(probe.list(conversation, 'other' as NotepadMode)).rejects.toThrow('Invalid mode')
    expect(await probe.start(conversation, await choose(), 'single')).toBe('changed')
    expect(await probe.start(conversation, await choose('single'))).toBe('changed')
    expect(adapter.check).not.toHaveBeenCalled()
  })
  it('permits only one dispatch and rejects late calls after shutdown', async () => {
    const { probe, adapter, choose, finish } = setup()
    const result = probe.start(conversation, await choose('single'), 'single')
    const permit = adapter.check.mock.calls[0][4]!
    const send = vi.fn(async () => {})
    await permit(1, send)
    await expect(permit(1, send)).rejects.toThrow()
    finish('verified')
    expect(await result).toBe('verified')
    await expect(permit(1, send)).rejects.toThrow()
    expect(send).toHaveBeenCalledOnce()
  })
  it('does not accept verification without the permit or accept a focus-only pass', async () => {
    const { probe, adapter, choose } = setup()
    for (const reply of ['verified', 'passed'] as const) {
      adapter.check.mockResolvedValueOnce(reply)
      expect(await probe.start(conversation, await choose('single'), 'single')).toBe('failed')
    }
  })
  it.each(['stop', 'detach', 'timeout'])('blocks a late request after %s', async method => {
    const { probe, adapter, choose, finish } = setup()
    const id = await choose('single')
    const result = probe.start(conversation, id, 'single')
    const permit = adapter.check.mock.calls[0][4]!
    if (method === 'stop') probe.stop(id)
    if (method === 'detach') probe.detach()
    if (method === 'timeout') await vi.advanceTimersByTimeAsync(45_000)
    const send = vi.fn(async () => {})
    await expect(permit(1, send)).rejects.toThrow()
    expect(send).not.toHaveBeenCalled()
    expect(probe.active()).toBe(true)
    finish('stopped')
    expect(await result).toBe(method === 'timeout' ? 'timeout' : 'stopped')
  })
  it.each(['stop', 'timeout', 'detach'])('keeps a dispatched action uncertain on %s until helper exit', async method => {
    const { probe, adapter, choose, finish, host } = setup()
    const id = await choose('single')
    const result = probe.start(conversation, id, 'single')
    let exit!: () => void
    const permit = adapter.check.mock.calls[0][4]!
    const execution = permit(1, () => new Promise<void>(resolve => { exit = resolve }))
    if (method === 'stop') probe.stop(id)
    if (method === 'detach') probe.detach()
    if (method === 'timeout') await vi.advanceTimersByTimeAsync(45_000)
    expect(probe.active()).toBe(true)
    expect(host.unregisterStop).not.toHaveBeenCalled()
    exit()
    await expect(execution).rejects.toThrow('revoked')
    finish('verified')
    expect(await result).toBe('uncertain')
    expect(probe.active()).toBe(false)
    expect(host.unregisterStop).toHaveBeenCalledOnce()
  })
  it('never retries or assumes no input after a transport error or an invalid reply', async () => {
    const { probe, adapter, choose } = setup()
    const send = vi.fn(async () => {})
    for (const reply of ['error', 'passed', 'failed', 'uncertain', 'notEmpty'] as const) {
      adapter.check.mockImplementationOnce(async (_, _progress, _signal, _mode, permit) => {
        await permit!(1, send)
        if (reply === 'error') throw new Error('helper gone')
        return reply
      })
      expect(await probe.start(conversation, await choose('single'), 'single')).toBe('uncertain')
    }
    expect(send).toHaveBeenCalledTimes(5)
  })
})


describe('Notepad fixed two-line authorization', () => {
  it('requires all three ordered, single-use steps before reporting readback success', async () => {
    const { probe, adapter, choose, finish } = setup()
    const result = probe.start(conversation, await choose('twoLine'), 'twoLine')
    const permit = adapter.check.mock.calls[0][4]!
    const dispatch = vi.fn(async () => {})
    await expect(permit(2, dispatch)).rejects.toThrow()
    await permit(1, dispatch)
    await permit(2, dispatch)
    await permit(3, dispatch)
    await expect(permit(3, dispatch)).rejects.toThrow()
    finish('verified')
    expect(await result).toBe('verified')
    expect(dispatch).toHaveBeenCalledTimes(3)
  })
  it('stops at a revoked in-flight step and treats an incomplete sequence as uncertain', async () => {
    const { probe, adapter, choose, finish, host } = setup()
    const id = await choose('twoLine')
    const result = probe.start(conversation, id, 'twoLine')
    const permit = adapter.check.mock.calls[0][4]!
    await permit(1, async () => {})
    let release!: () => void
    const second = permit(2, () => new Promise<void>(resolve => { release = resolve }))
    probe.stop(id)
    expect(probe.active()).toBe(true)
    expect(host.unregisterStop).not.toHaveBeenCalled()
    release()
    await expect(second).rejects.toThrow('revoked')
    finish('verified')
    expect(await result).toBe('uncertain')
    expect(probe.active()).toBe(false)
    expect(host.unregisterStop).toHaveBeenCalledOnce()
  })
  it('never accepts a final verified reply after fewer than three permitted steps', async () => {
    const { probe, adapter, choose } = setup()
    const send = vi.fn(async () => {})
    adapter.check.mockImplementationOnce(async (_, _progress, _signal, _mode, permit) => {
      await permit!(1, send)
      await permit!(2, send)
      return 'verified'
    })
    expect(await probe.start(conversation, await choose('twoLine'), 'twoLine')).toBe('uncertain')
    expect(send).toHaveBeenCalledTimes(2)
  })
})


describe('Notepad fixed-character replacement authorization', () => {
  it('requires one explicit, single-use permit and a verified native readback', async () => {
    const { probe, adapter, choose, finish } = setup()
    const result = probe.start(conversation, await choose('replace'), 'replace')
    const permit = adapter.check.mock.calls[0][4]!
    const dispatch = vi.fn(async () => {})
    await permit(1, dispatch)
    await expect(permit(2, dispatch)).rejects.toThrow()
    finish('verified')
    expect(await result).toBe('verified')
    expect(dispatch).toHaveBeenCalledOnce()
  })
  it('keeps a dispatched replacement uncertain when the helper cannot verify the result', async () => {
    const { probe, adapter, choose } = setup()
    adapter.check.mockImplementationOnce(async (_, _progress, _signal, _mode, permit) => {
      await permit!(1, async () => {})
      return 'uncertain'
    })
    expect(await probe.start(conversation, await choose('replace'), 'replace')).toBe('uncertain')
  })
})
