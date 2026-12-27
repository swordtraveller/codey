import { afterEach, expect, it, vi } from 'vitest'
import { isParallelAgentsWindowComplete, startParallelAgentsRefresh, PARALLEL_AGENTS_REFRESH_MS } from './parallel-agents-refresh'
import type { ParallelAgentsViewData } from '../../shared/parallel-agents-view'

const snapshot = (revision = 0, finished = false): ParallelAgentsViewData => ({ id: 'call', agents: [], revision, finished })
function setup(read = vi.fn<(_revision?: number) => Promise<ParallelAgentsViewData | null>>().mockResolvedValue(null), isComplete?: typeof isParallelAgentsWindowComplete) {
  let visible = true
  let listener: () => void = () => undefined
  const unsubscribe = vi.fn()
  const onData = vi.fn(), onError = vi.fn()
  const stop = startParallelAgentsRefresh({ isComplete, read, onData, onError,
    isVisible: () => visible,
    onVisibilityChange: callback => { listener = callback; return unsubscribe },
  })
  return { read, onData, onError, stop, unsubscribe, visibility: (value: boolean) => { visible = value; listener() } }
}
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers() })

it('reads immediately, then once per five seconds with revision; terminal data stops polling', async () => {
  vi.useFakeTimers()
  const first = snapshot(2), last = snapshot(4, true)
  const read = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(null).mockResolvedValue(last)
  const view = setup(read)
  await vi.advanceTimersByTimeAsync(0)
  expect(read).toHaveBeenNthCalledWith(1, undefined)
  await vi.advanceTimersByTimeAsync(PARALLEL_AGENTS_REFRESH_MS - 1)
  expect(read).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(read).toHaveBeenNthCalledWith(2, 2)
  expect(view.onData).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(PARALLEL_AGENTS_REFRESH_MS)
  expect(view.onData).toHaveBeenLastCalledWith(last)
  await vi.advanceTimersByTimeAsync(60_000)
  view.visibility(false); view.visibility(true)
  expect(read).toHaveBeenCalledTimes(3)
  view.stop()
})

it('pauses while hidden, refreshes on return, and unsubscribes on close', async () => {
  vi.useFakeTimers()
  const view = setup()
  await vi.advanceTimersByTimeAsync(0)
  view.visibility(false)
  await vi.advanceTimersByTimeAsync(30_000)
  expect(view.read).toHaveBeenCalledTimes(1)
  view.visibility(true)
  await vi.advanceTimersByTimeAsync(0)
  expect(view.read).toHaveBeenCalledTimes(2)
  view.stop()
  await vi.advanceTimersByTimeAsync(30_000)
  expect(view.read).toHaveBeenCalledTimes(2)
  expect(view.unsubscribe).toHaveBeenCalledOnce()
})

it('never overlaps slow requests and ignores an in-flight response after cleanup', async () => {
  vi.useFakeTimers()
  let resolve!: (value: ParallelAgentsViewData) => void
  const view = setup(vi.fn(() => new Promise<ParallelAgentsViewData>(done => { resolve = done })))
  await vi.advanceTimersByTimeAsync(30_000)
  view.visibility(false); view.visibility(true)
  expect(view.read).toHaveBeenCalledOnce()
  resolve(snapshot(1))
  await vi.advanceTimersByTimeAsync(0)
  await vi.advanceTimersByTimeAsync(PARALLEL_AGENTS_REFRESH_MS)
  expect(view.read).toHaveBeenCalledTimes(2)
  view.stop()
  resolve(snapshot(2))
  await vi.advanceTimersByTimeAsync(30_000)
  expect(view.onData).toHaveBeenCalledTimes(1)
  expect(vi.getTimerCount()).toBe(0)
})

it('retries transient errors at the normal interval and keeps the last revision', async () => {
  vi.useFakeTimers()
  const read = vi.fn().mockResolvedValueOnce(snapshot(3)).mockRejectedValueOnce(new Error('IPC unavailable')).mockResolvedValue(null)
  const view = setup(read)
  await vi.advanceTimersByTimeAsync(PARALLEL_AGENTS_REFRESH_MS)
  expect(view.onError).toHaveBeenLastCalledWith(true)
  expect(view.onData).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(PARALLEL_AGENTS_REFRESH_MS)
  expect(read).toHaveBeenNthCalledWith(3, 3)
  expect(view.onError).toHaveBeenLastCalledWith(false)
  view.stop()
})

it('keeps the viewer polling completed tasks until their changes are resolved', async () => {
  vi.useFakeTimers()
  const agent = { index: 0, agentId: 'a', task: 'Edit', state: 'completed', truncated: false } as const
  const active = { ...snapshot(1, true), agents: [{ ...agent, workspaceStatus: 'active' }] }
  const applied = { ...snapshot(2, true), agents: [{ ...agent, workspaceStatus: 'applied' }] }
  const read = vi.fn().mockResolvedValueOnce(active).mockResolvedValue(applied)
  const view = setup(read, isParallelAgentsWindowComplete)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(read).toHaveBeenCalledTimes(2)
  expect(read).toHaveBeenLastCalledWith(1)
  expect(view.onData).toHaveBeenLastCalledWith(applied)
  view.stop()
})
