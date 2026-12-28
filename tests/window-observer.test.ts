import { describe, expect, it, vi } from 'vitest'
import { ObservationUnavailableError, WindowObserver, type WindowObservation } from '../src/main/window-observer'

const target = { key: 'private-handle', title: 'Demo', app: 'Editor', pid: 12 }
const frame: WindowObservation = {
  title: 'Demo', controls: 'Text: 733',
  image: { id: 'frame', name: 'window.png', mediaType: 'image/png', dataUrl: 'data:image/png;base64,YQ==' },
}
const signal = new AbortController().signal

function setup() {
  const read = vi.fn(async (_key: string, _signal: AbortSignal) => frame)
  const observer = new WindowObserver({ read, list: async () => [target] })
  return { observer, read }
}

describe('single window authorization', () => {
  it('lists metadata only, invalidates old choices and binds the grant to one conversation', async () => {
    const { observer, read } = setup()
    const [previous] = await observer.list()
    expect(previous).toEqual({ id: expect.any(String), label: 'Editor (12) — Demo' })
    expect(observer.bind('a', previous.id)).toBeUndefined()
    const [choice] = await observer.list()
    expect(() => observer.authorize('a', previous.id)).toThrow()
    const id = observer.authorize('a', choice.id)
    expect(observer.active('a')).toBe(true)
    expect(observer.bind('b', id)).toBeUndefined()
    expect(observer.bind('a', choice.id)).toBeUndefined()
    expect(() => observer.authorize('b', choice.id)).toThrow()
    expect(read).not.toHaveBeenCalled()
  })

  it('reads fresh data from that same target and never falls back after a failed read', async () => {
    const { observer, read } = setup()
    const id = observer.authorize('a', (await observer.list())[0].id)
    const bound = observer.bind('a', id)!
    expect(await bound.read(signal)).toEqual(frame)
    read.mockResolvedValueOnce({ ...frame, controls: 'new' })
    expect((await bound.read(signal)).controls).toBe('new')
    read.mockRejectedValueOnce(new Error('closed'))
    await expect(bound.read(signal)).rejects.toThrow(ObservationUnavailableError)
    expect(observer.active('a')).toBe(true)
    await expect(observer.bind('a', id)!.read(signal)).rejects.toThrow('reauthorized')
    expect(read.mock.calls.map(call => call[0])).toEqual(Array(3).fill(target.key))
  })

  it('does not capture on picker dismissal and invalidates pending choices on teardown', async () => {
    const { observer, read } = setup()
    const [choice] = await observer.list()
    expect(observer.active('a')).toBe(false)
    observer.revoke()
    expect(() => observer.authorize('a', choice.id)).toThrow()
    expect(read).not.toHaveBeenCalled()
  })

  it('replaces only the matching paused grant and retains the lock on cancellation or rejection', async () => {
    const { observer, read } = setup()
    const id = observer.authorize('a', (await observer.list())[0].id)
    const bound = observer.bind('a', id)!
    const [choice] = await observer.list()
    expect(() => observer.authorize('a', choice.id, id)).toThrow()
    read.mockRejectedValueOnce(new Error('closed'))
    await expect(bound.read(signal)).rejects.toThrow(ObservationUnavailableError)
    const [next] = await observer.list()
    expect(() => observer.authorize('a', choice.id, id)).toThrow()
    expect(() => observer.authorize('a', next.id)).toThrow()
    expect(() => observer.authorize('b', next.id, id)).toThrow()
    expect(() => observer.authorize('a', next.id, 'stale')).toThrow()
    expect(observer.active('a')).toBe(true)
    await expect(bound.read(signal)).rejects.toThrow(ObservationUnavailableError)
    const replacement = observer.authorize('a', next.id, id)
    expect(bound.signal.aborted).toBe(true)
    expect(observer.bind('a', id)).toBeUndefined()
    observer.revoke(id)
    expect(read).toHaveBeenCalledTimes(1)
    expect(await observer.bind('a', replacement)!.read(signal)).toEqual(frame)
    observer.revoke()
    expect(observer.active('a')).toBe(false)
    expect(observer.bind('a', replacement)).toBeUndefined()
  })

  it('cancels just the current turn without revoking the observation grant', async () => {
    const { observer, read } = setup()
    const id = observer.authorize('a', (await observer.list())[0].id)
    const turn = new AbortController()
    const pending = observer.bind('a', id)!.read(turn.signal)
    turn.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(read.mock.calls[0][1].aborted).toBe(true)
    read.mockResolvedValueOnce({ ...frame, controls: 'updated' })
    expect((await observer.bind('a', id)!.read(signal)).controls).toBe('updated')
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('aborts in-flight reads, discards late frames and prevents stale authorization reuse', async () => {
    const { observer, read } = setup()
    const id = observer.authorize('a', (await observer.list())[0].id)
    const bound = observer.bind('a', id)!
    const pending = bound.read(signal)
    observer.revoke(id)
    expect(read.mock.calls[0][1].aborted).toBe(true)
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    await expect(bound.read(signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(read).toHaveBeenCalledTimes(1)
    expect(observer.active('a')).toBe(false)
    const next = observer.authorize('a', (await observer.list())[0].id)
    observer.revoke(id)
    expect(observer.bind('a', id)).toBeUndefined()
    expect(observer.bind('a', next)).toBeDefined()
  })
})
