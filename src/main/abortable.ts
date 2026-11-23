/** Stop waiting even when a transport ignores AbortSignal. Late settlements are consumed. */
export function abortable<T>(operation: Promise<T>, signal?: AbortSignal, onLateValue?: (value: T) => void): Promise<T> {
  if (!signal) return operation
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const abort = (): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', abort)
      reject(signal.reason ?? new DOMException('Operation stopped', 'AbortError'))
    }
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    operation.then((value) => {
      if (settled) { onLateValue?.(value); return }
      settled = true
      signal.removeEventListener('abort', abort)
      resolve(value)
    }, (error: unknown) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', abort)
      reject(error)
    }).catch(() => undefined)
  })
}

/** Read non-streaming HTTP bodies through the same cancellable reader as SSE. */
export async function readResponseText(response: Response, signal?: AbortSignal): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  try {
    while (true) {
      const chunk = await abortable(reader.read(), signal)
      if (chunk.done) return text + decoder.decode()
      text += decoder.decode(chunk.value, { stream: true })
    }
  } finally {
    void reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}
