import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { shell } from 'electron'
import type { ImageAttachment } from '../shared/image-attachments'
import type { WindowChoice } from '../shared/observation'
import type { Project } from '../shared/types'
import type {
  ComputerUseRejectionCode,
  ComputerUseResult,
  ComputerUseEvidence,
  ComputerUseEventKind,
  ComputerUseFixture,
  ComputerUseTask,
  ComputerUseTaskEvent,
} from '../shared/computer-use-task'
import type { WindowAdapter, WindowTarget, WindowObservation } from './window-observer'
import { windowsComputerUseNative } from './windows-computer-use-native'

export type ComputerUseTaskAdapter = WindowAdapter & {
  clickBlueCircle(targetId: string, signal: AbortSignal): Promise<{ x: number; y: number; componentArea: number }>
}

type Choice = { conversation: string; target: WindowTarget; expires: number }
type TaskRecord = ComputerUseTask & { projectId: string; conversationId: string; path: string; folderPath: string }

type Host = {
  registerStop(stop: () => void): boolean
  unregisterStop(): void
}

export class ComputerUseTaskError extends Error {
  constructor(readonly code: Exclude<ComputerUseRejectionCode, 'system'>, readonly relativePath?: string) {
    super(code)
    this.name = 'ComputerUseTaskError'
  }
}

export async function toComputerUseResult<T>(
  action: () => Promise<T>,
  onSystemFailure: (error: unknown) => void,
): Promise<ComputerUseResult<T>> {
  try {
    return { ok: true, value: await action() }
  } catch (error) {
    if (error instanceof ComputerUseTaskError) {
      return { ok: false, code: error.code, relativePath: error.relativePath }
    }
    onSystemFailure(error)
    return { ok: false, code: 'system' }
  }
}

function event(kind: ComputerUseEventKind, status: ComputerUseTaskEvent['status'], message: string): ComputerUseTaskEvent {
  return { id: randomUUID(), kind, status, message, at: Date.now() }
}

export function safeRelativeDirectory(value: string): string {
  const raw = value.trim()
  if (!raw) throw new ComputerUseTaskError('invalidDirectory')
  const normalized = raw.replace(/[\\/]+/g, sep)
  if (isAbsolute(raw) || isAbsolute(normalized) || /^[\\/]/.test(raw) || /^[A-Za-z]:/.test(raw)) {
    throw new ComputerUseTaskError('invalidDirectory')
  }
  const trimmed = normalized.replace(/^[/\\]+|[/\\]+$/g, '')
  const parts = trimmed.split(/[\\/]+/).filter(Boolean)
  if (!parts.length || parts.some(part => part === '.' || part === '..' || /[<>:"|?*]/.test(part))) {
    throw new ComputerUseTaskError('invalidDirectory')
  }
  return parts.join(sep)
}

export function containedPath(root: string, candidate: string): boolean {
  const rootPath = resolve(root)
  const candidatePath = resolve(candidate)
  const rel = relative(rootPath, candidatePath)
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel))
}

export function readComputerUseStatus(observation: WindowObservation): { status?: string; count?: number } {
  const controls = observation.controls
  const statusMatch = controls.match(/验收状态\s+(验收通过|未命中|等待点击)/)
  const countMatch = controls.match(/点击计数\s+(\d+)/)
  return { status: statusMatch?.[1], count: countMatch ? Number(countMatch[1]) : undefined }
}

export class ComputerUseTaskControl {
  private choices = new Map<string, Choice>()
  private tasks = new Map<string, TaskRecord>()
  private run?: { id: string; conversation: string; controller: AbortController }

  constructor(
    private readonly adapter: ComputerUseTaskAdapter,
    private readonly host: Host,
    private readonly onSystemFailure: (error: unknown) => void = () => {},
  ) {}

  active(conversation?: string): boolean {
    return !!this.run && (conversation === undefined || this.run.conversation === conversation)
  }

  activeInProject(projectId: string): boolean {
    return !!this.run?.conversation.startsWith(projectId + ':')
  }

  async list(conversation: string): Promise<WindowChoice[]> {
    if (this.run) throw new ComputerUseTaskError('busy')
    const choices = new Map<string, Choice>()
    const targets = await this.adapter.list()
    const expires = Date.now() + 60_000
    this.choices = choices
    return targets.map(target => {
      const id = randomUUID()
      choices.set(id, { conversation, target, expires })
      return { id, label: `${target.app} (${target.pid}) — ${target.title}` }
    })
  }

  async create(project: Project, conversationId: string, folderId: string, relativeDirectory: string, fixture: ComputerUseFixture): Promise<ComputerUseTask> {
    if (fixture !== 'normal' && fixture !== 'fault') throw new ComputerUseTaskError('invalidFixture')
    if (this.run) throw new ComputerUseTaskError('busy')
    const folder = project.folders.find(item => item.id === folderId)
    if (!folder) throw new ComputerUseTaskError('folderMissing')
    const directory = safeRelativeDirectory(relativeDirectory)
    const path = resolve(folder.path, directory, 'computer-use-check.html')
    if (!containedPath(folder.path, path)) throw new Error('测试文件必须位于项目文件夹内')
    const source = (await import('./computer-use-fixture.html?raw')).default.replace('__FAULT__', fixture === 'fault' ? 'true' : 'false')
    const record: TaskRecord = {
      id: randomUUID(), projectId: project.id, conversationId, folderId,
      relativePath: relative(folder.path, path), fixture, created: false, opened: false,
      path, folderPath: folder.path, events: [],
    }
    try {
      await fs.mkdir(dirname(path), { recursive: true })
      const realRoot = await fs.realpath(folder.path)
      const realDirectory = await fs.realpath(dirname(path))
      if (!containedPath(realRoot, realDirectory)) throw new Error('测试目录解析后位于项目文件夹之外')
      await fs.writeFile(path, source, { encoding: 'utf8', flag: 'wx' })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new ComputerUseTaskError('fileExists', record.relativePath)
      }
      record.events.push(event('file', 'failed', '创建离线 HTML 失败'))
      throw error
    }
    record.created = true
    record.events.push(event('file', 'success', `已创建离线 HTML：${record.relativePath}`))
    this.tasks.set(record.id, record)
    return this.publicTask(record)
  }

  async open(projectId: string, conversationId: string, taskId: string): Promise<ComputerUseTask> {
    const task = this.requireTask(projectId, conversationId, taskId)
    if (!task.created) throw new ComputerUseTaskError('pageNotOpen')
    const error = await shell.openPath(task.path)
    if (error) throw new Error(`无法打开测试页面：${error}`)
    task.opened = true
    task.events.push(event('desktop', 'success', '已使用系统默认浏览器打开离线 HTML'))
    return this.publicTask(task)
  }

  async runTask(projectId: string, conversationId: string, taskId: string, choiceId: string): Promise<ComputerUseEvidence> {
    const task = this.requireTask(projectId, conversationId, taskId)
    const key = `${projectId}:${conversationId}`
    const choice = this.choices.get(choiceId)
    if (!choice || choice.conversation !== key || Date.now() >= choice.expires) throw new ComputerUseTaskError('windowExpired')
    if (!task.opened) throw new ComputerUseTaskError('pageNotOpen')
    if (this.run) throw new ComputerUseTaskError('busy')
    const controller = new AbortController()
    if (!this.host.registerStop(() => controller.abort())) throw new ComputerUseTaskError('stopUnavailable')
    this.run = { id: task.id, conversation: key, controller }
    const allEvents = [...task.events, event('desktop', 'pending', '正在重新采集目标窗口并依据画面定位蓝色圆形')]
    let before: ImageAttachment | undefined
    let after: ImageAttachment | undefined
    let actualStatus: string | undefined
    let actualCount: number | undefined
    try {
      const first = await this.adapter.read(choice.target.key, controller.signal)
      before = first.image
      allEvents.push(event('desktop', 'success', '已取得操作前截图和无障碍控件信息'))
      await this.adapter.clickBlueCircle(choice.target.key, controller.signal)
      allEvents.push(event('desktop', 'success', '已执行一次真实鼠标左键点击；未使用脚本或 DOM 改写页面'))
      const second = await this.adapter.read(choice.target.key, controller.signal)
      after = second.image
      const actual = readComputerUseStatus(second)
      actualStatus = actual.status
      actualCount = actual.count
      const success = actualStatus === '验收通过' && actualCount === 1
      allEvents.push(event('verify', success ? 'success' : 'failed', success
        ? '界面同时显示“验收通过”和计数 1'
        : `验证失败：预期“验收通过”且计数 1，实际为“${actualStatus ?? '未读到状态'}”且计数 ${actualCount ?? '未读到'}`))
      return { taskId, target: { id: choiceId, label: `${choice.target.app} (${choice.target.pid}) — ${choice.target.title}` }, before, after,
        expectedStatus: '验收通过', expectedCount: 1, actualStatus, actualCount, success,
        reason: success ? undefined : '点击后的画面未同时满足状态和计数预期；未修复或重试。', events: allEvents }
    } catch (error) {
      const interruption = controller.signal.aborted ? 'stopped' : 'system'
      if (interruption === 'system') this.onSystemFailure(error)
      allEvents.push(event('verify', 'failed', interruption === 'stopped'
        ? '任务已停止；未进行重试。'
        : '系统操作未完成；未进行重试。'))
      if (!before) {
        if (interruption === 'stopped') throw new ComputerUseTaskError('stopped')
        throw error
      }
      return { taskId, target: { id: choiceId, label: `${choice.target.app} (${choice.target.pid}) — ${choice.target.title}` }, before, after,
        expectedStatus: '验收通过', expectedCount: 1, actualStatus, actualCount, success: false,
        interruption,
        reason: interruption === 'stopped' ? '任务已停止；未重试，请人工检查当前页面状态。' : '系统操作未能完成；未重试，请检查当前页面后再开始新任务。', events: allEvents }
    } finally {
      this.run = undefined
      this.host.unregisterStop()
    }
  }

  stop(taskId: string): void {
    if (this.run?.id === taskId) this.run.controller.abort()
  }

  detach(): void {
    this.run?.controller.abort()
    this.run = undefined
    this.choices.clear()
  }

  private requireTask(projectId: string, conversationId: string, taskId: string): TaskRecord {
    const task = this.tasks.get(taskId)
    if (!task || task.projectId !== projectId || task.conversationId !== conversationId) throw new ComputerUseTaskError('taskExpired')
    return task
  }

  private publicTask(task: TaskRecord): ComputerUseTask {
    return { id: task.id, folderId: task.folderId, relativePath: task.relativePath, fixture: task.fixture,
      created: task.created, opened: task.opened, events: [...task.events] }
  }
}

export const windowsComputerUseAdapter: ComputerUseTaskAdapter = {
  list: async () => {
    const { windowsObservation } = await import('./windows-observation')
    return windowsObservation.list()
  },
  read: async (key, signal) => {
    const { windowsObservation } = await import('./windows-observation')
    return windowsObservation.read(key, signal)
  },
  clickBlueCircle: (targetId, signal) => windowsComputerUseNative.clickBlueCircle(targetId, signal),
}





