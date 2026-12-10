import { spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { executeInDockerEnvironment, getDockerInfo, requestDockerEnvironment, stopDockerEnvironment } from '../src/main/docker-sandbox'
import { createAgentTools, runAgentTool, type ToolCall } from '../src/main/tools'
import { defaultCommandExecutionConfig, defaultCommandReviewConfig, type Project } from '../src/shared/types'

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, spawn: vi.fn() }
})
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => '.' } }))

const environmentId = '12345678-1234-1234-1234-123456789abc'
const containerName = 'codey-' + environmentId
const workspace = process.platform === 'win32' ? 'D:\\Projects\\NetDb' : '/projects/NetDb'
const project: Project = {
  id: 'project', name: 'Project', archived: false, defaultModelConfigId: null,
  contextConfigOverride: null, skillSelection: { enabledIds: [], disabledIds: [] },
  knowledgeBaseSelection: { enabledIds: [], disabledIds: [] }, commandExecutionDefault: null,
  agentLimitsDefault: null, folders: [{ id: 'root', path: workspace }],
  pythonEnvironmentFolderId: 'root', conversations: [],
}
const config = {
  ...defaultCommandExecutionConfig, enabled: true, interpreter: 'bash' as const,
  environment: 'bare' as const,
  enabledEnvironments: { bash: ['docker' as const], pwsh7: [], pwsh51: [] },
  review: { ...defaultCommandReviewConfig, reviewers: { auditModel: false, auditModelConfigId: null, manualConfirmation: false } },
}
const request = { project, conversationId: 'conversation', image: 'mcr.microsoft.com/dotnet/sdk:8.0', folderIds: ['root'], workingFolderId: 'root' }
const command = { environmentId, project, conversationId: 'conversation', folderId: 'root', interpreter: 'bash' as const, command: 'dotnet build NetDb.slnx', timeoutSeconds: 60 }
const isScratchInit = (args: string[]): boolean => args[0] === 'exec' && args[4] === 'mkdir'
const toolCall = (name: string, args: unknown): ToolCall => ({ id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } })
type Reply = { stdout?: string; stderr?: string; code?: number; error?: Error; pending?: boolean }
function metadata() {
  return {
    Id: 'container-id', Config: { Image: request.image, WorkingDir: '/work/root/src', Labels: {
      'com.codey.managed': 'true', 'com.codey.project': 'project', 'com.codey.conversation': 'conversation',
      'com.codey.environment': environmentId, 'com.codey.folders': '["root"]',
    } },
    State: { Running: true, Status: 'running' },
    Mounts: [{ Type: 'bind', Source: workspace, Destination: '/work/root' }],
  }
}

// Exercise the real Docker CLI adapter and tool routing without a daemon or pulls.
describe('Docker sandbox', () => {
  let container: ReturnType<typeof metadata>
  let calls: string[][]
  let killed: string[][]
  let reply: (args: string[]) => Reply
  const normalReply = (args: string[]): Reply => {
    if (args[0] === 'version') return { stdout: '28.0.0' }
    if (args[0] === 'image' && args[1] === 'ls') return { stdout: JSON.stringify({ Repository: 'sdk', Tag: '8.0', ID: 'sha256:local', Size: '1GB' }) }
    if (args[0] === 'ps') return { stdout: containerName }
    if (args[0] === 'inspect' && args[1] === '--type') return { stdout: JSON.stringify([container]) }
    if (args[0] === 'inspect' && args[1] === '--format') return { stdout: 'true' }
    if (args[0] === 'exec') return { stdout: 'Build succeeded.' }
    return { stdout: 'ok' }
  }

  beforeEach(() => {
    container = metadata()
    calls = []
    killed = []
    reply = normalReply
    vi.mocked(spawn).mockReset()
    vi.mocked(spawn).mockImplementation(((file: string, args: string[]) => {
      expect(file).toBe('docker')
      calls.push(args)
      const child = new EventEmitter() as ChildProcess
      Object.assign(child, { stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(() => { killed.push(args); return true }) })
      queueMicrotask(() => {
        const result = reply(args)
        if (result.error) { child.emit('error', result.error); return }
        if (result.pending) return
        if (result.stdout) child.stdout!.emit('data', Buffer.from(result.stdout))
        if (result.stderr) child.stderr!.emit('data', Buffer.from(result.stderr))
        child.emit('close', result.code ?? 0)
      })
      return child
    }) as typeof spawn)
  })
  afterEach(() => { vi.useRealTimers() })

  it('lists local images, permitted folders and recovered environments', async () => {
    const info = await getDockerInfo(project, 'conversation')
    expect(info).toMatchObject({ available: true, images: [{ repository: 'sdk', tag: '8.0' }], mountable_folders: [{ folder_id: 'root' }], environments: [{ environment_id: environmentId, working_directory: '/work/root/src', scratch_path: '/tmp/codey' }] })
    expect(calls.find((args) => args[0] === 'ps')).toContain('label=com.codey.conversation=conversation')
  })

  it('reports a missing executable or offline daemon as unavailable', async () => {
    reply = () => ({ error: new Error('spawn docker ENOENT') })
    expect(await getDockerInfo(project, 'conversation')).toMatchObject({ available: false, images: [] })
    reply = () => ({ code: 1, stderr: 'daemon offline' })
    expect(await getDockerInfo(project, 'conversation')).toMatchObject({ available: false, error: 'daemon offline' })
  })

  it.each(['../outside', 'src/../../outside', '..\\outside', '/etc', 'C:\\outside', '\\\\server\\share', 'src\0bad'])('rejects unsafe working directory %j before calling Docker', async (workingDirectory) => {
    await expect(requestDockerEnvironment({ ...request, workingDirectory })).rejects.toThrow('working_directory')
    expect(calls).toEqual([])
  })

  it.each([
    { image: '--privileged' }, { image: 'sdk; echo bad' }, { image: '' },
    { folderIds: [] }, { folderIds: ['root', 'root'] }, { folderIds: ['unattached'] },
    { workingFolderId: 'unattached' },
  ])('rejects invalid image or mount parameters %j', async (overrides) => {
    await expect(requestDockerEnvironment({ ...request, ...overrides })).rejects.toThrow()
    expect(calls).toEqual([])
  })

  it('creates a reusable container with only selected mounts and a working shell entrypoint', async () => {
    const result = await requestDockerEnvironment({ ...request, workingDirectory: 'src\\NetDb' })
    expect(result).toMatchObject({ status: 'running', folder_ids: ['root'], working_directory: '/work/root/src/NetDb', scratch_path: '/tmp/codey' })
    expect(calls.some((args) => args[0] === 'pull')).toBe(false)
    const create = calls.find((args) => args[0] === 'create')!
    expect(create).toContain('type=bind,src=' + workspace + ',dst=/work/root')
    expect(create).toContain('com.codey.conversation=conversation')
    expect(create.slice(create.indexOf('--entrypoint'), create.indexOf('--entrypoint') + 2)).toEqual(['--entrypoint', '/bin/sh'])
    expect(create.slice(-3)).toEqual([request.image, '-c', 'while :; do sleep 3600; done'])
    expect(calls.at(-1)).toEqual(['exec', '-w', '/', create[2], 'mkdir', '-p', '/tmp/codey'])
    expect(create).not.toContain('--rm')
    expect(create).not.toContain('--privileged')
  })

  it('quotes paths containing commas as Docker mount CSV fields', async () => {
    await requestDockerEnvironment({ ...request, project: { ...project, folders: [{ id: 'root', path: workspace + ',other' }] } })
    expect(calls.find((args) => args[0] === 'create')).toContain('type=bind,"src=' + workspace + ',other",dst=/work/root')
  })

  it('pulls a missing image before creating the environment', async () => {
    reply = (args) => args[0] === 'image' && args[1] === 'inspect' ? { code: 1 } : normalReply(args)
    await requestDockerEnvironment(request)
    expect(calls.map((args) => args[0])).toEqual(['image', 'pull', 'create', 'start', 'inspect', 'exec'])
  })

  it('never creates an environment after a failed pull', async () => {
    reply = (args) => args[0] === 'image' ? { code: 1 } : { code: 1, stderr: 'image unavailable' }
    await expect(requestDockerEnvironment(request)).rejects.toThrow('Pulling Docker image')
    expect(calls.map((args) => args[0])).toEqual(['image', 'pull'])
  })

  it('cleans up a container when startup fails', async () => {
    reply = (args) => args[0] === 'start' ? { code: 1, stderr: 'startup failed' } : normalReply(args)
    await expect(requestDockerEnvironment(request)).rejects.toThrow('Starting Docker environment')
    expect(calls.at(-1)?.slice(0, 2)).toEqual(['rm', '-f'])
  })

  it('removes the new container if scratch initialization fails', async () => {
    reply = (args) => isScratchInit(args) ? { code: 1, stderr: 'mkdir unavailable' } : normalReply(args)
    await expect(requestDockerEnvironment(request)).rejects.toThrow('Initializing Docker scratch directory')
    expect(calls.at(-1)?.slice(0, 2)).toEqual(['rm', '-f'])
  })

  it('rejects an image without a running keepalive process and cleans it up', async () => {
    reply = (args) => args[0] === 'inspect' ? { stdout: 'false' } : normalReply(args)
    await expect(requestDockerEnvironment(request)).rejects.toThrow('/bin/sh and sleep')
    expect(calls.at(-1)?.slice(0, 2)).toEqual(['rm', '-f'])
  })

  it.each(['project', 'conversation', 'environment', 'managed'])('rejects mismatched ownership label %s', async (key) => {
    container.Config.Labels[('com.codey.' + key) as keyof typeof container.Config.Labels] = 'other'
    await expect(executeInDockerEnvironment(command)).rejects.toThrow('unavailable in this project conversation')
    expect(calls.some((args) => args[0] === 'exec')).toBe(false)
  })

  it('rejects removed, changed and additional host mounts before execution', async () => {
    await expect(executeInDockerEnvironment({ ...command, project: { ...project, folders: [] } })).rejects.toThrow('no longer match')
    container.Mounts[0].Source += '-other'
    await expect(executeInDockerEnvironment(command)).rejects.toThrow('no longer match')
    container = metadata()
    container.Mounts.push({ Type: 'bind', Source: '/host-secret', Destination: '/extra' })
    await expect(executeInDockerEnvironment(command)).rejects.toThrow('unapproved host mount')
    expect(calls.some((args) => args[0] === 'exec')).toBe(false)
  })

  it.runIf(process.platform === 'win32')('recognizes Docker Desktop Windows mount source paths', async () => {
    container.Mounts[0].Source = '/run/desktop/mnt/host/d/Projects/NetDb'
    expect(await executeInDockerEnvironment(command)).toMatchObject({ code: 0 })
  })

  it('initializes scratch for a legacy running environment before its command', async () => {
    expect(await executeInDockerEnvironment(command)).toMatchObject({ code: 0 })
    expect(calls.map((args) => args[0])).toEqual(['inspect', 'exec', 'exec'])
    expect(calls[1]).toEqual(['exec', '-w', '/', 'container-id', 'mkdir', '-p', '/tmp/codey'])
    expect(calls[2]).toEqual(['exec', '-w', '/work/root/src', 'container-id', 'sh', '-c', command.command])
  })

  it('recovers and restarts a stopped environment without reinstalling tools', async () => {
    container.State.Running = false
    expect(await executeInDockerEnvironment(command)).toMatchObject({ code: 0, stdout: 'Build succeeded.' })
    expect(calls.map((args) => args[0])).toEqual(['inspect', 'start', 'exec', 'exec'])
    expect(calls.at(-1)).toEqual(['exec', '-w', '/work/root/src', 'container-id', 'sh', '-c', command.command])
    calls.length = 0
    container.State.Running = true
    await executeInDockerEnvironment({ ...command, command: 'dotnet test NetDb.slnx', interpreter: 'pwsh7' })
    expect(calls.at(-1)?.slice(4)).toEqual(['pwsh', '-NoProfile', '-NonInteractive', '-Command', 'dotnet test NetDb.slnx'])
  })

  it('stops without removing the container and reports stop failures', async () => {
    expect(await stopDockerEnvironment(project, 'conversation', environmentId)).toMatchObject({ status: 'stopped', reusable: true })
    expect(calls.at(-1)).toEqual(['stop', '-t', '0', 'container-id'])
    reply = (args) => args[0] === 'stop' ? { code: 1, stderr: 'stop failed' } : normalReply(args)
    await expect(stopDockerEnvironment(project, 'conversation', environmentId)).rejects.toThrow('Stopping Docker environment failed')
  })

  it('does not run a command when scratch initialization fails', async () => {
    reply = (args) => isScratchInit(args) ? { code: 1, stderr: 'Permission denied' } : normalReply(args)
    await expect(executeInDockerEnvironment(command)).rejects.toThrow('Initializing Docker scratch directory failed: Permission denied')
    expect(calls.map((args) => args[0])).toEqual(['inspect', 'exec'])
    expect(isScratchInit(calls.at(-1)!)).toBe(true)
  })

  it('stops the environment when scratch initialization times out', async () => {
    vi.useFakeTimers()
    reply = (args) => isScratchInit(args) ? { pending: true } : normalReply(args)
    const result = expect(executeInDockerEnvironment(command)).rejects.toThrow('Initializing Docker scratch directory')
    await vi.advanceTimersByTimeAsync(15_001)
    await result
    expect(calls.map((args) => args[0])).toEqual(['inspect', 'exec', 'stop'])
    expect(calls.at(-1)).toEqual(['stop', '-t', '0', 'container-id'])
  })

  it('stops the environment when scratch initialization is cancelled', async () => {
    const controller = new AbortController()
    reply = (args) => {
      if (isScratchInit(args)) { queueMicrotask(() => controller.abort()); return { pending: true } }
      return normalReply(args)
    }
    await expect(executeInDockerEnvironment({ ...command, signal: controller.signal })).rejects.toThrow()
    expect(calls.map((args) => args[0])).toEqual(['inspect', 'exec', 'stop'])
  })

  it('removes the new container if its scratch initialization times out', async () => {
    vi.useFakeTimers()
    reply = (args) => isScratchInit(args) ? { pending: true } : normalReply(args)
    const result = expect(requestDockerEnvironment(request)).rejects.toThrow('Initializing Docker scratch directory')
    await vi.advanceTimersByTimeAsync(15_001)
    await result
    expect(calls.at(-1)?.slice(0, 2)).toEqual(['rm', '-f'])
  })

  it('removes the new container if cancellation arrives after scratch initialization', async () => {
    const controller = new AbortController()
    reply = (args) => {
      if (isScratchInit(args)) queueMicrotask(() => controller.abort())
      return normalReply(args)
    }
    await expect(requestDockerEnvironment({ ...request, signal: controller.signal })).rejects.toThrow()
    expect(calls.at(-1)?.slice(0, 2)).toEqual(['rm', '-f'])
  })

  it('stops the container on command timeout instead of only killing its CLI client', async () => {
    vi.useFakeTimers()
    reply = (args) => args[0] === 'exec' && !isScratchInit(args) ? { pending: true } : normalReply(args)
    const result = executeInDockerEnvironment({ ...command, timeoutSeconds: 1 })
    await vi.advanceTimersByTimeAsync(1001)
    expect(await result).toMatchObject({ code: null, timedOut: true })
    expect(killed.at(-1)?.[0]).toBe('exec')
    expect(calls.at(-1)).toEqual(['stop', '-t', '0', 'container-id'])
  })

  it('stops the container when an executing command is cancelled', async () => {
    const controller = new AbortController()
    reply = (args) => {
      if (args[0] === 'exec' && !isScratchInit(args)) { queueMicrotask(() => controller.abort()); return { pending: true } }
      return normalReply(args)
    }
    const result = await executeInDockerEnvironment({ ...command, signal: controller.signal })
    expect(result.code).toBeNull()
    expect(calls.at(-1)).toEqual(['stop', '-t', '0', 'container-id'])
  })

  it('stops the container if cancellation arrives while restarting it', async () => {
    container.State.Running = false
    const controller = new AbortController()
    reply = (args) => {
      if (args[0] === 'start') queueMicrotask(() => controller.abort())
      return normalReply(args)
    }
    await expect(executeInDockerEnvironment({ ...command, signal: controller.signal })).rejects.toThrow()
    expect(calls.map((args) => args[0])).toEqual(['inspect', 'start', 'stop'])
  })

  it('removes the newly created container if creation is cancelled', async () => {
    const controller = new AbortController()
    reply = (args) => {
      if (args[0] === 'create') queueMicrotask(() => controller.abort())
      return normalReply(args)
    }
    await expect(requestDockerEnvironment({ ...request, signal: controller.signal })).rejects.toThrow()
    expect(calls.map((args) => args[0])).toEqual(['image', 'create', 'rm'])
  })

  it('cleans up if cancellation arrives after the final startup check', async () => {
    const controller = new AbortController()
    reply = (args) => {
      if (args[0] === 'inspect') queueMicrotask(() => controller.abort())
      return normalReply(args)
    }
    await expect(requestDockerEnvironment({ ...request, signal: controller.signal })).rejects.toThrow()
    expect(calls.at(-1)?.slice(0, 2)).toEqual(['rm', '-f'])
  })

  it('does not start Docker for a pre-cancelled request', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(requestDockerEnvironment({ ...request, signal: controller.signal })).rejects.toThrow()
    expect(calls).toEqual([])
  })

  it('registers Docker as a discoverable hidden toolset', async () => {
    const names = (active: string[]) => (createAgentTools(project, false, config, null, active) as Array<{ function: { name: string } }>).map((tool) => tool.function.name)
    expect(names([])).not.toContain('docker_request')
    expect(names(['docker'])).toEqual(expect.arrayContaining(['docker_info', 'docker_request', 'docker_stop']))
    const onToolsetUnlocked = vi.fn()
    const found = JSON.parse(await runAgentTool(project, toolCall('find_hidden_toolset', { keyword: 'docker' }), [], { conversationId: 'conversation', onToolsetUnlocked }))
    expect(found.found).toEqual(['docker'])
    expect(onToolsetUnlocked).toHaveBeenCalledWith('docker')
  })

  it('reports enabled interpreters and blocks mutations when Docker is disabled', async () => {
    for (const commandConfig of [undefined, { ...config, enabled: false }, { ...config, enabledEnvironments: { bash: ['bare' as const], pwsh7: [], pwsh51: [] } }]) {
      for (const name of ['docker_request', 'docker_stop']) {
        await expect(runAgentTool(project, toolCall(name, {}), [], { conversationId: 'conversation' }, false, commandConfig)).rejects.toThrow('Docker command execution is disabled')
      }
    }
    expect(calls).toEqual([])
    const info = JSON.parse(await runAgentTool(project, toolCall('docker_info', {}), [], { conversationId: 'conversation' }, false, config))
    expect(info).toMatchObject({ enabled: true, enabled_interpreters: ['bash'] })
  })

  it('validates Docker tool arguments before calling the CLI', async () => {
    await expect(runAgentTool(project, toolCall('docker_request', { image: request.image, folder_ids: ['root'], working_folder_id: 'root', working_directory: 42 }), [], { conversationId: 'conversation' }, false, config)).rejects.toThrow('working_directory must be a string')
    await expect(runAgentTool(project, toolCall('docker_request', {}), [], undefined, false, config)).rejects.toThrow('active conversation')
    expect(calls).toEqual([])
  })

  it('routes command_run to the requested container through normal command review', async () => {
    const recordAudit = vi.fn()
    const onReviewTrail = vi.fn()
    const output = JSON.parse(await runAgentTool(project, toolCall('command_run', { command: command.command, folder_id: 'root', environment_id: environmentId }), [], { conversationId: 'conversation', onReviewTrail }, false, config, {
      conversationId: 'conversation', resolveAuditModel: async () => undefined,
      requestConfirmation: async () => ({ approved: false, timeoutSeconds: 60 }), recordAudit,
    }))
    expect(output).toMatchObject({ ok: true, output: expect.stringContaining('Build succeeded.') })
    expect(calls.map((args) => args[0])).toEqual(['inspect', 'exec', 'exec'])
    expect(recordAudit).toHaveBeenCalledWith(expect.objectContaining({ description: expect.stringContaining('bash/docker') }))
    expect(onReviewTrail).toHaveBeenCalled()
  })

  it('does not call Docker when command review rejects execution', async () => {
    const reviewedConfig = { ...config, review: { ...config.review, reviewers: { ...config.review.reviewers, manualConfirmation: true } } }
    const requestConfirmation = vi.fn(async () => ({ approved: false, timeoutSeconds: 60 }))
    const output = JSON.parse(await runAgentTool(project, toolCall('command_run', { command: command.command, folder_id: 'root', environment_id: environmentId }), [], { conversationId: 'conversation' }, false, reviewedConfig, {
      conversationId: 'conversation', resolveAuditModel: async () => undefined,
      requestConfirmation, recordAudit: vi.fn(),
    }))
    expect(output).toMatchObject({ ok: false, output: expect.stringContaining('denied by the user') })
    expect(requestConfirmation).toHaveBeenCalled()
    expect(calls).toEqual([])
  })

  it('rejects conflicting command environment parameters', async () => {
    await expect(runAgentTool(project, toolCall('command_run', { command: command.command, folder_id: 'root', environment_id: environmentId, environment: 'bare' }), [], { conversationId: 'conversation' }, false, config)).rejects.toThrow('environment_id requires environment docker')
    expect(calls).toEqual([])
  })
})
