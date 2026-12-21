export type CoreEventEnvelope<T> = Readonly<{
  sequence: number
  at: number
  event: T
}>

export type CoreEventBus<T> = Readonly<{
  subscribe(listener: (envelope: CoreEventEnvelope<T>) => void | Promise<void>): () => void
  publish(event: T): Promise<void>
  flush(): Promise<void>
  lastSequence(): number
}>

/** Delivers events in publication order and isolates observers from task execution. */
export function createCoreEventBus<T>(now: () => number = Date.now): CoreEventBus<T> {
  const listeners = new Set<(envelope: CoreEventEnvelope<T>) => void | Promise<void>>()
  let sequence = 0
  let delivery = Promise.resolve()

  return Object.freeze({
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    publish(event) {
      const envelope = Object.freeze({ sequence: ++sequence, at: now(), event })
      const recipients = [...listeners]
      const next = delivery.then(async () => {
        for (const listener of recipients) {
          try { await listener(envelope) } catch { /* Observers cannot fail Core work. */ }
        }
      })
      delivery = next.catch(() => undefined)
      return next
    },
    flush: () => delivery,
    lastSequence: () => sequence,
  })
}