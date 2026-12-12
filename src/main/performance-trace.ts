import { performance } from 'node:perf_hooks'
import { collectContextDiagnostics } from './context-diagnostics'
import { app } from 'electron'
import { appendFile, copyFile, mkdir, readFile, rename, stat, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { PerformanceTraceEvent, PerformanceTraceFile, PerformanceTraceStatus } from '../shared/types'

const maxFileBytes = 10 * 1024 * 1024
const maxRotatedFiles = 3

const eventLoopSampleMs = 1000
const eventLoopDelayThresholdMs = 100
let eventLoopTimer: ReturnType<typeof setInterval> | undefined
let enabled = false
let writeQueue: Promise<void> = Promise.resolve()

function tracePath(): string {
  return join(app.getPath('userData'), 'performance-traces.jsonl')
}

function traceFileNames(): string[] {
  return ['performance-traces.jsonl', ...Array.from({ length: maxRotatedFiles }, (_, index) => 'performance-traces.jsonl.' + (index + 1))]
}

function resolveTraceFile(name: string): string {
  if (!traceFileNames().includes(name)) throw new Error('Invalid performance trace file')
  return join(app.getPath('userData'), name)
}

function enqueue<T>(operation: () => Promise<T>): Promise<T> {
  const result = writeQueue.then(operation, operation)
  writeQueue = result.then(() => undefined, () => undefined)
  return result
}

async function fileSize(path: string): Promise<number> {
  try {
    return (await stat(path)).size
  } catch {
    return 0
  }
}

async function rotateIfNeeded(incomingBytes: number): Promise<void> {
  const path = tracePath()
  if (await fileSize(path) + incomingBytes <= maxFileBytes) return
  for (let index = maxRotatedFiles - 1; index >= 1; index -= 1) {
    try {
      await unlink(`${path}.${index + 1}`)
    } catch {
      // The destination may not exist yet.
    }
    try {
      await rename(`${path}.${index}`, `${path}.${index + 1}`)
    } catch {
      // Missing rotated files are expected.
    }
  }
  try {
    await unlink(`${path}.1`)
  } catch {
    // The destination may not exist yet.
  }
  try {
    await rename(path, `${path}.1`)
  } catch {
    // The file may have been removed between stat and rotation.
  }
}

function sanitize(event: PerformanceTraceEvent): PerformanceTraceEvent {
  const data = event.data
    ? Object.fromEntries(Object.entries(event.data).map(([key, value]) => [key, typeof value === 'string' ? value.slice(0, 500) : value]))
    : undefined
  return {
    traceId: event.traceId.slice(0, 100),
    scope: event.scope,
    phase: event.phase.slice(0, 120),
    ...(event.projectId ? { projectId: event.projectId.slice(0, 120) } : {}),
    ...(event.conversationId ? { conversationId: event.conversationId.slice(0, 120) } : {}),
    ...(typeof event.durationMs === 'number' ? { durationMs: Math.max(0, Math.round(event.durationMs * 100) / 100) } : {}),
    ...(data ? { data } : {}),
  }
}

export function setPerformanceTracingEnabled(value: boolean): void {
  if (enabled === value) return
  enabled = value
  if (eventLoopTimer) clearInterval(eventLoopTimer)
  eventLoopTimer = undefined
  if (!enabled) return
  let lastSample = performance.now()
  let intervalStartedAt = new Date().toISOString()
  eventLoopTimer = setInterval(() => {
    const now = performance.now()
    const intervalEndedAt = new Date().toISOString()
    const delayMs = Math.max(0, now - lastSample - eventLoopSampleMs)
    if (delayMs >= eventLoopDelayThresholdMs) {
      recordPerformanceTrace({
        traceId: 'main-event-loop', scope: 'main', phase: 'event-loop-delay', durationMs: delayMs,
        data: { intervalStartedAt, intervalEndedAt, sampleIntervalMs: eventLoopSampleMs },
      })
    }
    lastSample = now
    intervalStartedAt = intervalEndedAt
  }, eventLoopSampleMs)
  eventLoopTimer.unref()
}

export function isPerformanceTracingEnabled(): boolean {
  return enabled
}

export function getPerformanceTracePath(): string {
  return tracePath()
}

export async function getPerformanceTraceStatus(): Promise<PerformanceTraceStatus> {
  const path = tracePath()
  return { enabled, path, sizeBytes: await fileSize(path) }
}

export async function listPerformanceTraceFiles(): Promise<PerformanceTraceFile[]> {
  await flushPerformanceTraces()
  const files = await Promise.all(traceFileNames().map(async (name) => {
    try {
      const info = await stat(resolveTraceFile(name))
      return { name, sizeBytes: info.size, modifiedAt: info.mtime.toISOString() }
    } catch {
      return null
    }
  }))
  return files.filter((file): file is PerformanceTraceFile => file !== null)
    .sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt))
}

export async function readPerformanceTraceFile(name: string): Promise<string> {
  await flushPerformanceTraces()
  return readFile(resolveTraceFile(name), 'utf8')
}

export function recordPerformanceTrace(event: PerformanceTraceEvent): void {
  if (!enabled) return
  const line = JSON.stringify({ timestamp: new Date().toISOString(), ...sanitize(event) }) + '\n'
  void enqueue(async () => {
    try {
      await mkdir(dirname(tracePath()), { recursive: true })
      await rotateIfNeeded(Buffer.byteLength(line, 'utf8'))
      await appendFile(tracePath(), line, 'utf8')
    } catch (error) {
      console.warn('Unable to write performance trace', error)
    }
  })
}

export async function flushPerformanceTraces(): Promise<void> {
  await writeQueue
}

export async function exportPerformanceTraces(destination: string): Promise<void> {
  await flushPerformanceTraces()
  await copyFile(tracePath(), destination)
}

/** Measure synchronous preparation without collecting message text or adding work when disabled. */
export function traceSynchronousOperation<T>(event: PerformanceTraceEvent, operation: () => T, countTokens = false): T {
  if (!enabled) return operation()
  const startedAt = performance.now()
  const data = { ...event.data }
  let succeeded = false
  try {
    const result = countTokens ? collectContextDiagnostics(operation, (metrics) => {
      const { stages, ...tokens } = metrics
      Object.assign(data, tokens)
      for (const [phase, duration] of Object.entries(stages)) data['stage_' + phase + 'Ms'] = duration
    }) : operation()
    succeeded = true
    return result
  } finally {
    recordPerformanceTrace({ ...event, durationMs: performance.now() - startedAt, data: { ...data, succeeded } })
  }
}
