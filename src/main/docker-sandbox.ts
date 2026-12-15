import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { posix, resolve } from 'node:path'
import type { Project } from '../shared/types'

type DockerResult = { code: number | null; stdout: string; stderr: string; timedOut: boolean }
type DockerContainer = {
  Id: string
  Config: { Image: string; WorkingDir: string; Labels: Record<string, string> }
  State: { Running: boolean; Status: string }
  Mounts: Array<{ Type: string; Source: string; Destination: string }>
}
type Environment = { id: string; container: DockerContainer; folders: Map<string, string> }
const outputLimit = 50_000
const label = 'com.codey.'
export const dockerScratchPath = '/tmp/codey'

function runDocker(args: string[], timeoutMs = 120_000, signal?: AbortSignal): Promise<DockerResult> {
  signal?.throwIfAborted()
  return new Promise((done, reject) => {
    const child = spawn('docker', args, { windowsHide: true, shell: false })
    let stdout = ''
    let stderr = ''
    let finished = false
    const finish = (code: number | null, timedOut = false): void => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      done({ code, stdout, stderr, timedOut })
    }
    const abort = (): void => { child.kill(); finish(null) }
    const timer = setTimeout(() => {
      child.kill()
      stderr += '\nDocker operation timed out'
      finish(null, true)
    }, timeoutMs)
    signal?.addEventListener('abort', abort, { once: true })
    child.stdout?.on('data', (chunk: Buffer) => { stdout = (stdout + chunk.toString()).slice(-outputLimit) })
    child.stderr?.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-outputLimit) })
    child.once('error', (error) => {
      if (finished) return
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      finished = true
      reject(new Error(`Unable to start Docker: ${error.message}`))
    })
    child.once('close', (code) => finish(code))
    if (signal?.aborted) abort()
  })
}

function assertOk(result: DockerResult, operation: string): string {
  if (result.code !== 0) throw new Error(`${operation} failed: ${(result.stderr || result.stdout || `exit ${result.code}`).trim()}`)
  return result.stdout.trim()
}

function samePath(a: string, b: string): boolean {
  if (process.platform !== 'win32') return resolve(a) === resolve(b)
  // Docker Desktop can report Linux daemon paths for Windows bind mounts.
  const hostPath = (value: string): string => value.replace(/^\/(?:run\/desktop\/mnt\/host|host_mnt)\/([a-z])(?=\/|$)/i, '$1:')
  return resolve(hostPath(a)).toLowerCase() === resolve(hostPath(b)).toLowerCase()
}

// Recover ownership and mount metadata from Docker itself, including after an app restart.
async function inspectEnvironment(project: Pick<Project, 'id' | 'folders'>, conversationId: string, environmentId: string, signal?: AbortSignal): Promise<Environment> {
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(environmentId)) throw new Error('environment_id must be an ID returned by docker_request')
  const inspected = await runDocker(['inspect', '--type', 'container', `codey-${environmentId}`], 15_000, signal)
  if (inspected.code !== 0) throw new Error('environment_id is unavailable; call docker_info or docker_request')
  const container = (JSON.parse(inspected.stdout) as DockerContainer[])[0]
  const labels = container?.Config.Labels ?? {}
  if (labels[label + 'managed'] !== 'true' || labels[label + 'project'] !== project.id || labels[label + 'conversation'] !== conversationId || labels[label + 'environment'] !== environmentId) {
    throw new Error('environment_id is unavailable in this project conversation')
  }
  const folderIds = JSON.parse(labels[label + 'folders'] || '[]') as string[]
  if (!Array.isArray(folderIds) || !folderIds.length || folderIds.some((id) => typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id))) throw new Error('Docker environment mount metadata is invalid')
  const folders = new Map<string, string>()
  for (const id of folderIds) {
    const folder = project.folders.find((item) => item.id === id)
    const mount = container.Mounts.find((item) => item.Type === 'bind' && item.Destination === `/work/${id}`)
    if (!folder || !mount || !samePath(mount.Source, folder.path)) throw new Error('Docker environment mounts no longer match attached project folders; request a new environment')
    folders.set(id, folder.path)
  }
  if (container.Mounts.some((mount) => mount.Type === 'bind' && !folderIds.some((id) => mount.Destination === `/work/${id}`))) throw new Error('Docker environment contains an unapproved host mount')
  return { id: environmentId, container, folders }
}

export async function getDockerInfo(project: Project, conversationId: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const mountable_folders = project.folders.map(({ id }) => ({ folder_id: id }))
  let version: DockerResult
  try { version = await runDocker(['version', '--format', '{{.Server.Version}}'], 15_000, signal) }
  catch (error) {
    signal?.throwIfAborted()
    return { available: false, error: error instanceof Error ? error.message : String(error), images: [], environments: [], mountable_folders }
  }
  if (version.code !== 0) return { available: false, error: version.stderr.trim() || 'Docker daemon is unavailable', images: [], environments: [], mountable_folders }
  const imagesResult = await runDocker(['image', 'ls', '--format', '{{json .}}'], 30_000, signal)
  const images = assertOk(imagesResult, 'Listing Docker images').split(/\r?\n/).filter(Boolean).map((line) => {
    const image = JSON.parse(line) as Record<string, unknown>
    return { repository: image.Repository, tag: image.Tag, id: image.ID, size: image.Size }
  })
  const listed = await runDocker(['ps', '-a', '--filter', `label=${label}managed=true`, '--filter', `label=${label}project=${project.id}`, '--filter', `label=${label}conversation=${conversationId}`, '--format', '{{.Names}}'], 30_000, signal)
  const environments: object[] = []
  for (const name of assertOk(listed, 'Listing Docker environments').split(/\r?\n/).filter(Boolean)) {
    try {
      const { id, container, folders } = await inspectEnvironment(project, conversationId, name.replace(/^codey-/, ''), signal)
      environments.push({ environment_id: id, image: container.Config.Image, status: container.State.Status, folder_ids: [...folders.keys()], working_directory: container.Config.WorkingDir, scratch_path: dockerScratchPath })
    } catch (error) {
      signal?.throwIfAborted()
      environments.push({ environment_id: name.replace(/^codey-/, ''), status: 'unavailable', error: error instanceof Error ? error.message : String(error) })
    }
  }
  return { available: true, server_version: version.stdout.trim(), images, mountable_folders, scratch_path: dockerScratchPath, environments }
}

export async function requestDockerEnvironment(input: {
  project: Project
  conversationId: string
  image: string
  folderIds: string[]
  workingFolderId: string
  workingDirectory?: string
  signal?: AbortSignal
}): Promise<unknown> {
  const { project, conversationId, image, folderIds, workingFolderId, signal } = input
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,254}$/.test(image) || image.includes('..')) throw new Error('image must be a valid image reference')
  if (folderIds.length < 1 || folderIds.length > 20 || new Set(folderIds).size !== folderIds.length) throw new Error('folder_ids must contain 1 to 20 unique project folder IDs')
  const selected = folderIds.map((id) => {
    const folder = project.folders.find((candidate) => candidate.id === id)
    if (!folder) throw new Error(`folder_id is not part of this project: ${id}`)
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new Error('project folder IDs must contain only letters, numbers, underscores, or hyphens')
    return folder
  })
  if (!folderIds.includes(workingFolderId)) throw new Error('working_folder_id must be included in folder_ids')
  const relativeDirectory = input.workingDirectory?.replace(/\\/g, '/') || '.'
  if (relativeDirectory.startsWith('/') || relativeDirectory.split('/').includes('..') || /[:\0]/.test(relativeDirectory)) throw new Error('working_directory must stay inside the mounted project folder')
  const workingDirectory = posix.join('/work', workingFolderId, relativeDirectory)
  const imageExists = await runDocker(['image', 'inspect', image], 30_000, signal)
  if (imageExists.code !== 0) assertOk(await runDocker(['pull', image], 15 * 60_000, signal), `Pulling Docker image ${image}`)
  signal?.throwIfAborted()
  const environmentId = randomUUID()
  const containerName = `codey-${environmentId}`
  const labels = ['--label', label + 'managed=true', '--label', `${label}project=${project.id}`, '--label', `${label}conversation=${conversationId}`, '--label', `${label}environment=${environmentId}`, '--label', `${label}folders=${JSON.stringify(folderIds)}`]
  const createArgs = ['create', '--name', containerName, ...labels, '--init', '--security-opt', 'no-new-privileges', '--entrypoint', '/bin/sh']
  for (const folder of selected) {
    // --mount rejects missing host directories instead of creating them. Quote
    // CSV fields so attached paths containing commas remain a single source.
    const source = 'src=' + folder.path
    const quotedSource = /[",\r\n]/.test(source) ? '"' + source.replace(/"/g, '""') + '"' : source
    createArgs.push('--mount', 'type=bind,' + quotedSource + ',dst=/work/' + folder.id)
  }
  createArgs.push('-w', workingDirectory, image, '-c', 'while :; do sleep 3600; done')
  try {
    assertOk(await runDocker(createArgs, 120_000, signal), 'Creating Docker environment')
    assertOk(await runDocker(['start', containerName], 30_000, signal), 'Starting Docker environment')
    const state = assertOk(await runDocker(['inspect', '--format', '{{.State.Running}}', containerName], 15_000, signal), 'Checking Docker environment')
    if (state !== 'true') throw new Error('Docker environment exited during startup; the image must provide /bin/sh and sleep')
    assertOk(await initializeScratch(containerName, signal), 'Initializing Docker scratch directory')
    signal?.throwIfAborted()
  } catch (error) {
    await runDocker(['rm', '-f', containerName], 15_000).catch(() => undefined)
    throw error
  }
  return { environment_id: environmentId, image, status: 'running', folder_ids: folderIds, working_directory: workingDirectory, scratch_path: dockerScratchPath, mounts: selected.map(({ id }) => ({ folder_id: id, container_path: `/work/${id}` })) }
}

// Run explicitly after startup so a returned environment has usable scratch space.
// Repeat before commands to support containers created by older Codey versions
// and recreate the directory if a previous command removed it.
function initializeScratch(containerId: string, signal?: AbortSignal): Promise<DockerResult> {
  return runDocker(['exec', '-w', '/', containerId, 'mkdir', '-p', dockerScratchPath], 15_000, signal)
}

export async function executeInDockerEnvironment(input: {
  environmentId: string
  project: Pick<Project, 'id' | 'folders'>
  conversationId: string
  folderId: string
  interpreter: 'bash' | 'pwsh7' | 'pwsh51'
  command: string
  timeoutSeconds: number
  signal?: AbortSignal
}): Promise<DockerResult> {
  const { container, folders } = await inspectEnvironment(input.project, input.conversationId, input.environmentId, input.signal)
  if (!folders.has(input.folderId)) throw new Error('The selected folder is not mounted in this Docker environment')
  let timedOut = false
  try {
    if (!container.State.Running) assertOk(await runDocker(['start', container.Id], 30_000, input.signal), 'Restarting Docker environment')
    const initialized = await initializeScratch(container.Id, input.signal)
    timedOut = initialized.timedOut
    assertOk(initialized, 'Initializing Docker scratch directory')
    input.signal?.throwIfAborted()
    const root = `/work/${input.folderId}`
    const defaultDirectory = container.Config.WorkingDir
    const workdir = defaultDirectory === root || defaultDirectory.startsWith(root + '/') ? defaultDirectory : root
    const shellArgs = input.interpreter === 'bash' ? ['sh', '-c', input.command] : ['pwsh', '-NoProfile', '-NonInteractive', '-Command', input.command]
    const result = await runDocker(['exec', '-w', workdir, container.Id, ...shellArgs], input.timeoutSeconds * 1000, input.signal)
    timedOut = result.timedOut
    return result
  } finally {
    // Killing the Docker client alone leaves commands alive. Also stop on
    // cancellation between start and exec, preserving the writable layer.
    if (timedOut || input.signal?.aborted) assertOk(await runDocker(['stop', '-t', '0', container.Id], 15_000), 'Stopping interrupted Docker command')
  }
}

export async function stopDockerEnvironment(project: Project, conversationId: string, environmentId: string, signal?: AbortSignal): Promise<unknown> {
  const { container } = await inspectEnvironment(project, conversationId, environmentId, signal)
  assertOk(await runDocker(['stop', '-t', '0', container.Id], 30_000, signal), 'Stopping Docker environment')
  return { environment_id: environmentId, status: 'stopped', reusable: true }
}
