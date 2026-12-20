import type { ParallelAgentsViewData } from '../../shared/parallel-agents-view'

export const PARALLEL_AGENTS_REFRESH_MS = 5_000

type Options = {
  read: (revision?: number) => Promise<ParallelAgentsViewData | null>
  onData: (data: ParallelAgentsViewData) => void
  onError: (failed: boolean) => void
  isVisible: () => boolean
  onVisibilityChange: (listener: () => void) => () => void
}

/** One request at a time; unchanged revisions carry no snapshot payload. */
export function startParallelAgentsRefresh({ read, onData, onError, isVisible, onVisibilityChange }: Options): () => void {
  let stopped = false
  let finished = false
  let inFlight = false
  let revision: number | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const clearTimer = (): void => { clearTimeout(timer); timer = undefined }
  const refresh = async (): Promise<void> => {
    clearTimer()
    if (stopped || finished || inFlight || !isVisible()) return
    inFlight = true
    try {
      const data = await read(revision)
      if (stopped) return
      if (data) {
        revision = data.revision
        finished = data.finished
        onData(data)
      }
      onError(false)
    } catch { if (!stopped) onError(true) }
    finally {
      inFlight = false
      if (!stopped && !finished && isVisible()) timer = setTimeout(() => void refresh(), PARALLEL_AGENTS_REFRESH_MS)
    }
  }
  const unsubscribe = onVisibilityChange(() => {
    clearTimer()
    if (isVisible()) void refresh()
  })
  void refresh()
  return () => { stopped = true; clearTimer(); unsubscribe() }
}
