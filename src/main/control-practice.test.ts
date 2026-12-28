import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PracticeEvent } from '../shared/control-practice'
import { ControlPractice } from './control-practice'

function setup() {
  const events: PracticeEvent[] = []
  const host = {
    focused: vi.fn(() => true),
    send: vi.fn((event: PracticeEvent) => { events.push(event) }),
    registerStop: vi.fn((_callback: () => void) => true),
    unregisterStop: vi.fn(),
  }
  const practice = new ControlPractice(host)
  const authorize = () => practice.authorize('p:conversation', 'pad', 'lines')
  return { host, events, practice, authorize }
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('isolated control practice', () => {
  it('requires focus, a known fixture, a working stop key and explicit readiness', async () => {
    const { practice, host, events, authorize } = setup()
    host.focused.mockReturnValueOnce(false)
    expect(authorize).toThrow('not focused')
    expect(() => practice.authorize('conversation', 'pad', 'other' as never)).toThrow('Unknown')
    host.registerStop.mockReturnValueOnce(false)
    expect(authorize).toThrow('Shortcut')
    const id = authorize()
    await practice.ready('stale', 'pad')
    await vi.advanceTimersByTimeAsync(59_999)
    expect(events).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    await practice.ready(id, 'pad')
    expect(events).toEqual([expect.objectContaining({ type: 'ended', outcome: 'interrupted' })])
    expect(host.unregisterStop).toHaveBeenCalledOnce()
  })
  it('never dispatches to a changed or unfocused target', async () => {
    const { practice, host, events, authorize } = setup()
    await practice.ready(authorize(), 'other')
    const running = practice.ready(authorize(), 'pad')
    host.focused.mockReturnValue(false)
    await vi.advanceTimersByTimeAsync(1000)
    await running
    expect(events.map(e => e.type)).toEqual(['ended', 'ended'])
  })
  it('stops after three lines without resuming or accepting a second session', async () => {
    const { practice, events, authorize, host } = setup()
    const id = authorize()
    const running = practice.ready(id, 'pad')
    expect(practice.activeInProject('p')).toBe(true)
    expect(practice.activeInProject('p2')).toBe(false)
    expect(() => practice.authorize('second', 'pad', 'edit')).toThrow('busy')
    for (let seq = 1; seq <= 5; seq++) {
      await vi.advanceTimersByTimeAsync(seq === 1 || seq % 2 === 0 ? 1000 : 0)
      expect(events.at(-1)).toMatchObject({ type: 'step', sequence: seq })
      practice.acknowledge(id, seq, true)
    }
    await vi.advanceTimersByTimeAsync(0)
    host.registerStop.mock.calls[0][0]()
    await running
    await vi.advanceTimersByTimeAsync(5000)
    expect(events).toHaveLength(6)
    expect(events.at(-1)).toMatchObject({ type: 'ended', outcome: 'stopped', stopMs: 0 })
    expect(practice.active()).toBe(false)
  })
  it('waits for a dispatched step to drain and ignores stale receipts', async () => {
    const { practice, events, authorize } = setup()
    const id = authorize()
    const running = practice.ready(id, 'pad')
    await vi.advanceTimersByTimeAsync(1000)
    practice.stop(id)
    practice.acknowledge('old', 1, true)
    practice.acknowledge(id, 2, true)
    expect(events.at(-1)).toMatchObject({ type: 'stopping' })
    expect(authorize).toThrow('busy')
    practice.acknowledge(id, 1, true)
    await running
    expect(events.at(-1)).toMatchObject({ type: 'ended', outcome: 'stopped' })
    const next = authorize()
    practice.detach(id)
    expect(practice.active()).toBe(true)
    practice.detach(next)
  })
  it('never retries a missing receipt, even after timeout and renderer teardown', async () => {
    const { practice, events, authorize } = setup()
    const running = practice.ready(authorize(), 'pad')
    await vi.advanceTimersByTimeAsync(5000)
    expect(events.map(e => e.type)).toEqual(['step', 'stopping'])
    expect(authorize).toThrow('busy')
    practice.detach()
    await running
    expect(events.at(-1)).toMatchObject({ type: 'ended', outcome: 'interrupted' })
  })
  it('does not resume if a late receipt beats a delayed timeout callback', async () => {
    const { practice, events, authorize } = setup()
    const id = authorize()
    const running = practice.ready(id, 'pad')
    await vi.advanceTimersByTimeAsync(1000)
    const now = vi.spyOn(performance, 'now').mockReturnValue(2001)
    try { practice.acknowledge(id, 1, true) } finally { now.mockRestore() }
    await running
    expect(events).toHaveLength(2)
    expect(events.at(-1)).toMatchObject({ type: 'ended', outcome: 'interrupted' })
  })
  it('does not claim success on failed readback', async () => {
    const { practice, events, authorize } = setup()
    const id = authorize()
    const running = practice.ready(id, 'pad')
    await vi.advanceTimersByTimeAsync(1000)
    practice.acknowledge(id, 1, false)
    await running
    expect(events.at(-1)).toMatchObject({ type: 'ended', outcome: 'interrupted' })
    expect(events).toHaveLength(2)
  })
})
