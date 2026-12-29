import { readFile, writeFile } from 'node:fs/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTemporaryDirectory, removeTemporaryDirectory } from './helpers'
const electronState = vi.hoisted(() => ({ userData: '' }))
vi.mock('electron', () => ({ app: { getPath: () => electronState.userData } }))
import { addMessage, createProject, finishConversationRun, getProject, getProjectsForRenderer, runCheckpointPath, saveConversationContext, taskRunJournalPath } from '../src/main/workspace'
import { RunCheckpoint, readRunSnapshot, interruptedRunMessage } from '../src/main/run-checkpoint'
import { TaskRunJournal } from '../src/main/task-run-journal'

async function reload(): Promise<void> {
  const directory = electronState.userData
  const reset = await createTemporaryDirectory('codey-recovery-reset-')
  electronState.userData = reset
  await getProjectsForRenderer()
  electronState.userData = directory
  await removeTemporaryDirectory(reset)
}
async function seed(computerUse = false) {
  const project = await createProject('Recovery')
  const conversationId = project.conversations[0].id
  await addMessage(project.id, conversationId, 'user', 'Make the change', undefined, undefined, undefined, undefined,
    { startedAt: 1000, result: 'processing', runId: 'run', computerUse }, undefined, undefined, 'user')
  await saveConversationContext(project.id, conversationId, [{ id: 'user', role: 'user', content: 'Make the change' }], undefined)
  const path = runCheckpointPath(project.id, conversationId)
  return { projectId: project.id, conversationId, path }
}

describe('interrupted run persistence and recovery', () => {
  beforeEach(async () => { electronState.userData = await createTemporaryDirectory('codey-run-recovery-') })
  afterEach(async () => { vi.useRealTimers(); await removeTemporaryDirectory(electronState.userData) })

  it('recovers partial output, completed tools and pending tool uncertainty, once across restarts', async () => {
    const { projectId, conversationId, path } = await seed()
    const checkpoint = new RunCheckpoint(path, 'run', 'user', (error) => { throw error })
    checkpoint.update({ type: 'commit-stream', items: [
      { type: 'block', block: { type: 'content', content: 'Completed the change' } },
      { type: 'block', block: { type: 'function_call', id: 'done', name: 'git_commit', parameters: '{}', result: 'commit abc', resultError: false } },
      { type: 'block', block: { type: 'function_call', id: 'pending', name: 'git_status', parameters: '{}' } },
    ] })
    await checkpoint.saveContext([
      { id: 'user', role: 'user', content: 'Make the change' },
      { role: 'assistant', content: 'Completed the change', toolCalls: [{ id: 'done' }, { id: 'pending' }] },
      { role: 'tool', toolCallId: 'done', content: 'commit abc' },
    ], 'faro')
    checkpoint.update({ type: 'replace-stream', blocks: [{ type: 'content', content: 'Further analysis, partially received' }] })
    await checkpoint.close()
    const saved = await readRunSnapshot(path)
    await reload()
    const conversation = (await getProject(projectId, conversationId)).conversations[0]
    expect(conversation.messages[0].turn).toMatchObject({ result: 'other', endedAt: saved!.updatedAt, error: interruptedRunMessage })
    expect(conversation.messages[1].content).toContain('Further analysis, partially received')
    expect(conversation.messages[1].blocks).toContainEqual(expect.objectContaining({ id: 'done', result: 'commit abc', resultError: false }))
    expect(conversation.messages[1].blocks).toContainEqual(expect.objectContaining({ id: 'pending', result: interruptedRunMessage, resultError: true }))
    expect(conversation.agentMessages).toContainEqual(expect.objectContaining({ role: 'tool', toolCallId: 'pending', content: interruptedRunMessage }))
    expect(conversation.agentMessages.at(-1)?.content).toBe('Further analysis, partially received')
    expect(conversation.lastUsedModelId).toBe('faro')
    expect(await readRunSnapshot(path)).toBeUndefined()
    const journal = await TaskRunJournal.open(taskRunJournalPath(projectId, conversationId))
    expect(journal.all().filter((event) => event.type === 'run-finished')).toHaveLength(1)
    const messages = conversation.messages
    await reload()
    expect((await getProject(projectId, conversationId)).conversations[0].messages).toEqual(messages)
  })

  it('repairs legacy processing turns without inventing elapsed time through app downtime', async () => {
    const { projectId, conversationId } = await seed()
    const journal = await TaskRunJournal.open(taskRunJournalPath(projectId, conversationId))
    const last = await journal.append('run', { type: 'run-started', userMessageId: 'user', taskId: 'run' })
    await reload()
    const conversation = (await getProject(projectId, conversationId)).conversations[0]
    expect(conversation.messages).toHaveLength(1)
    expect(conversation.messages[0].turn).toMatchObject({ result: 'other', endedAt: Date.parse(last.at) })
    expect(conversation.agentMessages[0].content).toBe('Make the change')
  })

  it('recovers known usage without treating an in-flight call as free', async () => {
    const { projectId, conversationId } = await seed()
    const journal = await TaskRunJournal.open(taskRunJournalPath(projectId, conversationId))
    await journal.append('run', { type: 'run-started', userMessageId: 'user', taskId: 'run' })
    await journal.append('run', { type: 'model-call', callId: 'a', model: 'm', requestIndex: 1, phase: 'finished',
      usage: { source: 'provider', totalTokens: 1250 } })
    await journal.append('run', { type: 'model-call', callId: 'b', model: 'm', requestIndex: 2, phase: 'started' })
    await reload()
    const conversation = (await getProject(projectId, conversationId)).conversations[0]
    expect(conversation.messages[0].turn?.tokenUsage).toEqual({ totalTokens: 1250, partial: true })
  })

  it('keeps the Computer Use completion indicator available after reopening a conversation', async () => {
    const { projectId, conversationId, path } = await seed(true)
    const checkpoint = new RunCheckpoint(path, 'run', 'user', vi.fn())
    await checkpoint.close()
    await finishConversationRun(projectId, conversationId, checkpoint.current(), {
      runId: 'run', startedAt: 1000, endedAt: 2000, result: 'normal',
    })
    await reload()
    const [project] = await getProjectsForRenderer()
    expect(project.conversations[0].history?.lastUserMessage?.turn).toMatchObject({ result: 'normal', computerUse: true })
  })

  it('does not replay a leftover checkpoint after atomically finishing a turn', async () => {
    const { projectId, conversationId, path } = await seed()
    const checkpoint = new RunCheckpoint(path, 'run', 'user', vi.fn())
    checkpoint.update({ type: 'commit-stream', items: [{ type: 'block', block: { type: 'content', content: 'Finished' } }] })
    await checkpoint.close()
    const snapshot = (await readRunSnapshot(path))!
    const turn = { runId: 'run', startedAt: 1000, endedAt: snapshot.updatedAt, result: 'normal' as const }
    await finishConversationRun(projectId, conversationId, snapshot, turn)
    await finishConversationRun(projectId, conversationId, snapshot, turn)
    await reload()
    const conversation = (await getProject(projectId, conversationId)).conversations[0]
    expect(conversation.messages).toHaveLength(2)
    expect(conversation.messages[0].turn?.result).toBe('normal')
    expect(conversation.messages[1].content).toBe('Finished')
  })

  it('uses the context boundary snapshot if the app exits before the next progress flush', async () => {
    const { path } = await seed()
    const checkpoint = new RunCheckpoint(path, 'run', 'user', vi.fn())
    await checkpoint.flush()
    checkpoint.update({ type: 'commit-stream', items: [{ type: 'block', block: { type: 'content', content: 'Boundary saved' } }] })
    await checkpoint.saveContext([{ role: 'assistant', content: 'Boundary saved' }])
    expect((await readRunSnapshot(path))?.state.timeline).toHaveLength(1)
    await checkpoint.close()
  })

  it('throttles streamed updates while retaining the latest text', async () => {
    const { path } = await seed()
    vi.useFakeTimers()
    const checkpoint = new RunCheckpoint(path, 'run', 'user', vi.fn())
    for (let i = 0; i < 100; i++) checkpoint.update({ type: 'replace-stream', blocks: [{ type: 'content', content: 'text ' + i }] })
    await expect(readFile(path, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    await vi.advanceTimersByTimeAsync(1000)
    await checkpoint.close()
    expect((await readRunSnapshot(path))?.state.streamingBlocks).toEqual([{ type: 'content', content: 'text 99' }])
  })

  it('preserves corrupt recovery evidence and the original conversation instead of silently dropping it', async () => {
    const { projectId, conversationId, path } = await seed()
    await writeFile(path, '{broken', 'utf8')
    await reload()
    await expect(getProject(projectId, conversationId)).rejects.toThrow('recovery failed')
    expect(await readFile(path, 'utf8')).toBe('{broken')
  })

  it('recovers a completed reply flushed after the context baseline without losing it from model history', async () => {
    const { projectId, conversationId, path } = await seed()
    const checkpoint = new RunCheckpoint(path, 'run', 'user', vi.fn())
    await checkpoint.saveContext([{ id: 'user', role: 'user', content: 'Make the change' }])
    checkpoint.update({ type: 'commit-stream', items: [{ type: 'block', block: { type: 'content', content: 'Latest completed reply' } }] })
    await checkpoint.close()
    await reload()
    const conversation = (await getProject(projectId, conversationId)).conversations[0]
    expect(conversation.agentMessages.at(-1)?.content).toBe('Latest completed reply')
    expect(conversation.messages.at(-1)?.content).toBe('Latest completed reply')
  })

  it('recovers a newer known tool result instead of replacing it with an unknown result', async () => {
    const { projectId, conversationId, path } = await seed()
    const checkpoint = new RunCheckpoint(path, 'run', 'user', vi.fn())
    checkpoint.update({ type: 'commit-stream', items: [{ type: 'block', block: { type: 'function_call', id: 'tool', name: 'git_commit', parameters: '{}' } }] })
    await checkpoint.saveContext([{ id: 'user', role: 'user', content: 'Make the change' },
      { role: 'assistant', content: null, toolCalls: [{ id: 'tool' }] }])
    checkpoint.update({ type: 'update-tool-result', toolCallId: 'tool', result: 'commit confirmed', resultError: false })
    await checkpoint.close()
    await reload()
    const conversation = (await getProject(projectId, conversationId)).conversations[0]
    expect(conversation.agentMessages.at(-1)).toMatchObject({ role: 'tool', toolCallId: 'tool', content: 'commit confirmed' })
  })

})
