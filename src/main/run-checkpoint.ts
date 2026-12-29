import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { applyDevelopmentProgressUpdate, createDevelopmentProgressState } from '../shared/development-progress'
import type { AgentContextMessage, ChatMessage, Conversation, ConversationTurnRecord, DevelopmentProgressState, DevelopmentProgressUpdate } from '../shared/types'

export type RunSnapshot = {
  version: 1
  runId: string
  userMessageId: string
  updatedAt: number
  revision: number
  state: DevelopmentProgressState
  messages?: AgentContextMessage[]
  lastUsedModelId?: string
  contextTimelineLength?: number
}

async function writeAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporary = path + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(temporary, JSON.stringify(value), 'utf8')
    await rename(temporary, path)
  } finally { await unlink(temporary).catch(() => undefined) }
}

/** Small progress snapshots are throttled; full context is written only at execution boundaries. */
export class RunCheckpoint {
  state = createDevelopmentProgressState()
  private revision = 0
  private timer?: ReturnType<typeof setTimeout>
  private queue: Promise<void> = Promise.resolve()
  private failure?: unknown
  private closed = false
  private context?: Pick<RunSnapshot, 'messages' | 'lastUsedModelId' | 'contextTimelineLength'>
  constructor(private path: string, private runId: string, private userMessageId: string,
    private onError: (error: unknown) => void) {}

  private snapshot(): RunSnapshot {
    return { version: 1, runId: this.runId, userMessageId: this.userMessageId,
      updatedAt: Date.now(), revision: this.revision, state: this.state }
  }

  current(): RunSnapshot { return { ...this.snapshot(), ...this.context } }

  update(update: DevelopmentProgressUpdate): void {
    if (this.closed) return
    this.state = applyDevelopmentProgressUpdate(this.state, update)
    this.revision++
    if (!this.timer) this.timer = setTimeout(() => {
      this.timer = undefined
      void this.flush().catch(this.onError)
    }, 1000)
  }

  private enqueue(write: () => Promise<void>): Promise<void> {
    const pending = this.queue.then(async () => {
      if (this.failure) throw this.failure
      await write()
    })
    this.queue = pending.catch((error: unknown) => { this.failure = error })
    return pending
  }

  flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    return this.enqueue(() => writeAtomic(this.path, this.snapshot()))
  }

  saveContext(messages: AgentContextMessage[], lastUsedModelId?: string): Promise<void> {
    this.revision++
    // Freeze at this boundary; subsequent UI updates must not mutate its recovery baseline.
    const snapshot = structuredClone({ ...this.snapshot(), messages, lastUsedModelId })
    this.context = { messages: snapshot.messages, lastUsedModelId, contextTimelineLength: snapshot.state.timeline.length }
    return this.enqueue(() => writeAtomic(this.path + '.context', snapshot))
  }

  async close(): Promise<void> {
    this.closed = true
    await this.flush()
  }
}

export async function readRunSnapshot(path: string): Promise<RunSnapshot | undefined> {
  const read = async (file: string): Promise<RunSnapshot | undefined> => {
    try {
      const value = JSON.parse(await readFile(file, 'utf8')) as RunSnapshot
      if (value.version !== 1 || typeof value.runId !== 'string' || typeof value.userMessageId !== 'string'
        || !Number.isFinite(value.updatedAt) || !Number.isFinite(value.revision)
        || !Array.isArray(value.state?.timeline) || !Array.isArray(value.state?.streamingBlocks)
        || (value.messages !== undefined && !Array.isArray(value.messages))) throw new Error('Invalid run checkpoint')
      return value
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }
  const [progress, context] = await Promise.all([read(path), read(path + '.context')])
  if (!progress) return context
  if (!context || context.runId !== progress.runId) return progress
  const newest = context.revision > progress.revision ? context : progress
  return { ...newest, messages: context.messages, lastUsedModelId: context.lastUsedModelId, contextTimelineLength: context.state.timeline.length }
}

export async function removeRunSnapshot(path: string): Promise<void> {
  for (const file of [path, path + '.context']) {
    await unlink(file).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error })
  }
}

export const interruptedRunMessage = 'Application exited before this turn finished. Recovered saved progress; unfinished tool results are unknown. Review the progress before continuing.'

export function snapshotMessages(snapshot: RunSnapshot, interrupted = false): ChatMessage[] {
  const messages: ChatMessage[] = []
  let blocks: NonNullable<ChatMessage['blocks']> = []
  const append = (fields: Partial<ChatMessage>): void => {
    messages.push({ id: snapshot.runId + ':reply:' + messages.length, role: 'assistant', content: '',
      createdAt: new Date(snapshot.updatedAt).toISOString(), ...fields })
  }
  const flush = (): void => {
    if (!blocks.length) return
    append({ blocks, content: blocks.filter((b) => b.type === 'content').map((b) => b.content).join('\n\n') })
    blocks = []
  }
  for (const item of [...snapshot.state.timeline, ...snapshot.state.streamingBlocks.map((block) => ({ type: 'block' as const, block }))]) {
    if (item.type === 'block') {
      const block = item.block
      blocks.push(interrupted && block.type === 'function_call' && block.result === undefined
        ? { ...block, result: interruptedRunMessage, resultError: true } : block)
    } else {
      flush()
      append(item.type === 'compression' ? { compression: item.compression } : { modelRequest: item.event })
    }
  }
  flush()
  return messages
}

/** Called inside the conversation's serialized writer, or once during initial loading. */
export function applyRunSnapshot(conversation: Conversation, snapshot: RunSnapshot, turn: ConversationTurnRecord, interrupted = false): void {
  const user = conversation.messages.find((message) => message.id === snapshot.userMessageId)
  if (!user || user.turn?.runId !== snapshot.runId) return
  const recovered = snapshotMessages(snapshot, interrupted)
  const existingIds = new Set(conversation.messages.map((message) => message.id))
  const position = conversation.messages.indexOf(user) + 1
  conversation.messages.splice(position, 0, ...recovered.filter((message) => !existingIds.has(message.id)))
  if (snapshot.messages) {
    const history = structuredClone(snapshot.messages)
    if (interrupted) {
      // A crash during a batch leaves tool calls without results. Preserve the calls and
      // explicitly record uncertainty; never imply a tool succeeded or automatically rerun it.
      const completedBlocks = new Map(snapshot.state.timeline.flatMap((item) =>
        item.type === 'block' && item.block.type === 'function_call' && item.block.result !== undefined
          ? [[item.block.id, item.block] as const] : []))
      // A progress flush can win the race with the next context checkpoint.
      // Include newly committed replies and their tool calls before repairing result pairs.
      const newer = snapshot.state.timeline.slice(snapshot.contextTimelineLength ?? snapshot.state.timeline.length)
      let replyBlocks: NonNullable<ChatMessage['blocks']> = []
      const addReply = (): void => {
        if (!replyBlocks.length) return
        const calls = replyBlocks.flatMap((block) => block.type === 'function_call'
          ? [{ id: block.id, type: 'function', function: { name: block.name, arguments: block.parameters } }] : [])
        history.push({ id: randomUUID(), role: 'assistant',
          content: replyBlocks.filter((block) => block.type === 'content').map((block) => block.content).join('\n'),
          ...(calls.length ? { toolCalls: calls } : {}) })
        replyBlocks = []
      }
      for (const item of newer) {
        if (item.type === 'block') replyBlocks.push(item.block)
        else addReply()
      }
      addReply()
      for (let index = 0; index < history.length; index++) {
        const message = history[index]
        if (!message.toolCalls?.length) continue
        let end = index + 1
        while (end < history.length && history[end].role === 'tool') end++
        const completed = new Set(history.slice(index + 1, end).map((entry) => entry.toolCallId))
        const missing = message.toolCalls.flatMap((call) => {
          const id = (call as { id?: string }).id
          return id && !completed.has(id) ? [{ id: randomUUID(), role: 'tool' as const,
            toolCallId: id, content: completedBlocks.get(id)?.result ?? interruptedRunMessage }] : []
        })
        history.splice(end, 0, ...missing)
        index = end + missing.length - 1
      }
      const partial = snapshot.state.streamingBlocks.filter((block) => block.type === 'content').map((block) => block.content).join('\n')
      if (partial) history.push({ role: 'assistant', content: partial, id: snapshot.runId + ':partial' })
    }
    conversation.agentMessages = history
  }
  if (snapshot.lastUsedModelId) conversation.lastUsedModelId = snapshot.lastUsedModelId
  user.turn = user.turn.computerUse ? { ...turn, computerUse: true } : turn
}
