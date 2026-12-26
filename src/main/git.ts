import { spawn, type ChildProcess } from 'node:child_process'
import { lstat, open, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { safeResolveExistingPath, safeResolveRegularPath, safeResolveWritablePath, truncateOutput } from './sandbox'

type GitProcessResult = {
  exitCode: number
  stdout: string
  stderr: string
}

const gitTimeoutMs = 30_000
const gitCommitTimeoutMs = 120_000
const maxGitPaths = 100
const maxGitOutputSize = 12_000
const blockedPathNames = new Set(['.git', 'agent_venv', '.agent_tmp', '.venv', 'venv', '__pycache__', 'node_modules'])

function killChild(child: ChildProcess): void {
  if (!child.killed) {
    child.kill()
  }
}

function abortError(): Error {
  const error = new Error('Operation stopped')
  error.name = 'AbortError'
  return error
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError()
}

function appendOutput(current: string, chunk: Buffer | string): string {
  if (current.length > maxGitOutputSize) {
    return current
  }
  return `${current}${chunk.toString()}`.slice(0, maxGitOutputSize + 1)
}
function gitError(result: GitProcessResult): Error {
  return new Error(result.stderr.trim() || result.stdout.trim() || `Git exited with code ${result.exitCode}`)
}

function runGit(
  repositoryRoot: string,
  args: string[],
  acceptedExitCodes = [0],
  timeoutMs = gitTimeoutMs,
  signal?: AbortSignal,
): Promise<GitProcessResult> {
  return new Promise((resolveProcess, rejectProcess) => {
    if (signal?.aborted) {
      rejectProcess(abortError())
      return
    }
    const child = spawn('git', ['--no-pager', '-c', 'core.fsmonitor=false', ...args], {
      cwd: repositoryRoot,
      env: {
        ...process.env,
        GIT_EDITOR: 'true',
        GIT_PAGER: 'cat',
        GIT_TERMINAL_PROMPT: '0',
      },
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    let aborted = false
    const onAbort = (): void => {
      if (!settled) {
        aborted = true
        killChild(child)
      }
    }
    const cleanup = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const timer = setTimeout(() => {
      if (!settled) {
        timedOut = true
        killChild(child)
      }
    }, timeoutMs)
    signal?.addEventListener('abort', onAbort, { once: true })

    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout = appendOutput(stdout, chunk)
    })
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr = appendOutput(stderr, chunk)
    })
    child.once('error', (error) => {
      if (!settled) {
        settled = true
        cleanup()
        rejectProcess(aborted ? abortError() : error)
      }
    })
    child.once('close', (exitCode) => {
      if (settled) return
      settled = true
      cleanup()
      if (aborted) {
        rejectProcess(abortError())
        return
      }
      if (timedOut) {
        rejectProcess(new Error('Git command timed out'))
        return
      }
      const result = {
        exitCode: exitCode ?? -1,
        stdout: truncateOutput(stdout),
        stderr: truncateOutput(stderr),
      }
      if (!acceptedExitCodes.includes(result.exitCode)) {
        rejectProcess(gitError(result))
        return
      }
      resolveProcess(result)
    })
  })
}

function samePath(left: string, right: string): boolean {
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right
}

async function repositoryRoot(workspaceRoot: string, signal?: AbortSignal): Promise<string> {
  throwIfAborted(signal)
  const root = await safeResolveExistingPath(workspaceRoot, '.')
  try {
    await lstat(resolve(root, '.git'))
  } catch {
    throw new Error('The selected project folder is not a Git repository root')
  }
  const detected = (await runGit(root, ['rev-parse', '--show-toplevel'], [0], gitTimeoutMs, signal)).stdout.trim()
  if (!detected || !samePath(root, await realpath(detected))) {
    throw new Error('The selected project folder must be the Git repository root')
  }
  return root
}

function assertExplicitPath(inputPath: string): void {
  if (
    !inputPath.trim()
    || inputPath.length > 500
    || inputPath.startsWith('-')
    || inputPath === '.'
    || inputPath === './'
    || inputPath === '.\\'
  ) {
    throw new Error('Git operations require explicit file paths; repository-wide paths are not allowed')
  }
  const segments = inputPath.split(/[\\/]+/)
  if (segments.some((segment) => blockedPathNames.has(segment.toLowerCase()))) {
    throw new Error('Path is not available to the coding agent')
  }
}

async function normalizeExplicitPaths(root: string, paths: string[], signal?: AbortSignal): Promise<string[]> {
  if (paths.length === 0 || paths.length > maxGitPaths || paths.some((path) => typeof path !== 'string')) {
    throw new Error(`paths must contain between 1 and ${maxGitPaths} file paths`)
  }

  const normalizedPaths: string[] = []
  for (const inputPath of paths) {
    throwIfAborted(signal)
    assertExplicitPath(inputPath)
    const target = await safeResolveWritablePath(root, inputPath)
    const normalized = relative(root, target).split(sep).join('/')
    if (!normalized) {
      throw new Error('Git operations require explicit file paths')
    }
    try {
      const entry = await lstat(target)
      if (!entry.isFile()) {
        throw new Error(`Git operations only accept files: ${inputPath}`)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error
      }
      await runGit(root, ['--literal-pathspecs', 'ls-files', '--error-unmatch', '--', normalized], [0], gitTimeoutMs, signal)
    }
    if (!normalizedPaths.includes(normalized)) {
      normalizedPaths.push(normalized)
    }
  }
  return normalizedPaths
}

export async function gitStatus(workspaceRoot: string, signal?: AbortSignal): Promise<{ status: string }> {
  const root = await repositoryRoot(workspaceRoot, signal)
  const result = await runGit(root, ['status', '--short', '--branch', '--untracked-files=all'], [0], gitTimeoutMs, signal)
  return { status: result.stdout.trimEnd() }
}

export async function gitDiff(workspaceRoot: string, staged: boolean, signal?: AbortSignal): Promise<{ staged: boolean; diff: string }> {
  const root = await repositoryRoot(workspaceRoot, signal)
  const args = ['diff', '--no-ext-diff', '--no-textconv']
  if (staged) {
    args.push('--cached')
  }
  const result = await runGit(root, args, [0], gitTimeoutMs, signal)
  return { staged, diff: result.stdout.trimEnd() }
}

export async function gitAdd(
  workspaceRoot: string,
  paths: string[],
  signal?: AbortSignal,
): Promise<{ success: true; staged_paths: string[]; status: string }> {
  const root = await repositoryRoot(workspaceRoot, signal)
  const normalizedPaths = await normalizeExplicitPaths(root, paths, signal)
  await runGit(root, ['--literal-pathspecs', 'add', '--', ...normalizedPaths], [0], gitTimeoutMs, signal)
  const status = await runGit(root, ['status', '--short', '--untracked-files=all'], [0], gitTimeoutMs, signal)
  return { success: true, staged_paths: normalizedPaths, status: status.stdout.trimEnd() }
}

export async function gitUnstage(
  workspaceRoot: string,
  paths: string[],
  signal?: AbortSignal,
): Promise<{ success: true; unstaged_paths: string[]; status: string }> {
  const root = await repositoryRoot(workspaceRoot, signal)
  const normalizedPaths = await normalizeExplicitPaths(root, paths, signal)
  await runGit(root, ['--literal-pathspecs', 'restore', '--staged', '--', ...normalizedPaths], [0], gitTimeoutMs, signal)
  const status = await runGit(root, ['status', '--short', '--untracked-files=all'], [0], gitTimeoutMs, signal)
  return { success: true, unstaged_paths: normalizedPaths, status: status.stdout.trimEnd() }
}

export async function gitCommit(
  workspaceRoot: string,
  message: string,
  signal?: AbortSignal,
  amend = false,
): Promise<{ success: true; commit: string; output: string; amended: boolean }> {
  const normalizedMessage = message.trim()
  if (!normalizedMessage || normalizedMessage.length > 5_000) {
    throw new Error('message must contain between 1 and 5000 characters')
  }
  const root = await repositoryRoot(workspaceRoot, signal)
  const staged = await runGit(
    root,
    ['diff', '--cached', '--quiet', '--exit-code', '--no-ext-diff', '--no-textconv'],
    [0, 1],
    gitTimeoutMs,
    signal,
  )
  if (staged.exitCode === 0) {
    throw new Error('Cannot create a commit because the staging area is empty')
  }
  if (amend) {
    const upstream = await runGit(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], [0, 128], gitTimeoutMs, signal)
    if (upstream.exitCode === 0) {
      const published = await runGit(root, ['merge-base', '--is-ancestor', 'HEAD', upstream.stdout.trim()], [0, 1], gitTimeoutMs, signal)
      if (published.exitCode === 0) {
        throw new Error('Refusing to amend a commit already contained in the upstream branch. Create a new commit or explicitly rewrite history outside Codey.')
      }
    }
  }
  const commitArgs = amend ? ['commit', '--amend'] : ['commit']
  const result = await runGit(
    root,
    ['-c', 'core.hooksPath=.agent_tmp/disabled-git-hooks', ...commitArgs, '--no-gpg-sign', '--no-verify', '-m', normalizedMessage],
    [0],
    gitCommitTimeoutMs,
    signal,
  )
  const commit = (await runGit(root, ['rev-parse', 'HEAD'], [0], gitTimeoutMs, signal)).stdout.trim()
  return { success: true, commit, output: result.stdout.trimEnd(), amended: amend }
}

export async function gitLog(
  workspaceRoot: string,
  maxCount: number,
  signal?: AbortSignal,
): Promise<{ log: string }> {
  if (!Number.isInteger(maxCount) || maxCount < 1 || maxCount > 50) {
    throw new Error('max_count must be an integer between 1 and 50')
  }
  const root = await repositoryRoot(workspaceRoot, signal)
  const result = await runGit(root, [
    'log',
    `--max-count=${maxCount}`,
    '--date=iso-strict',
    '--pretty=format:%H%x09%ad%x09%an%x09%s',
  ], [0], gitTimeoutMs, signal)
  return { log: result.stdout.trimEnd() }
}

export async function gitGetCurrentBranch(
  workspaceRoot: string,
  signal?: AbortSignal,
): Promise<{ branch: string | null; detached: boolean }> {
  const root = await repositoryRoot(workspaceRoot, signal)
  const result = await runGit(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], [0, 1], gitTimeoutMs, signal)
  const branch = result.exitCode === 0 ? result.stdout.trim() : null
  return { branch, detached: branch === null }
}

export type GitWorkspaceFileChange = Readonly<{ path: string; status: 'A' | 'M' | 'D' }>
export type GitWorkspaceChanges = Readonly<{
  diff: string
  changedFiles: readonly string[]
  fileChanges: readonly GitWorkspaceFileChange[]
}>

/** Machine-readable output must never be treated as a partial list of paths. */
async function workspaceStatus(root: string, signal?: AbortSignal, includeIgnored = false) {
  const args = ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all']
  if (includeIgnored) args.push('--ignored')
  const { stdout } = await runGit(root, args, [0], gitTimeoutMs, signal)
  if (!stdout) return []
  if (stdout.length > maxGitOutputSize || !stdout.endsWith('\0') || stdout.includes('\uFFFD')) {
    throw new Error('Cannot safely read the complete Git change list')
  }
  return stdout.slice(0, -1).split('\0').map(entry => {
    if (entry.length < 4 || entry[2] !== ' ') throw new Error('Invalid Git change list')
    return { status: entry.slice(0, 2), path: entry.slice(3) }
  })
}

export async function gitRepositorySnapshot(workspaceRoot: string, signal?: AbortSignal) {
  const root = await repositoryRoot(workspaceRoot, signal)
  const head = (await runGit(root, ['rev-parse', '--verify', 'HEAD'], [0], gitTimeoutMs, signal)).stdout.trim()
  if (!/^[0-9a-f]{40}$/i.test(head)) throw new Error('A committed Git HEAD is required for isolated development')
  const changes = await workspaceStatus(root, signal)
  return { root, head, changedFiles: changes.map(change => change.path) }
}

function outsideWorktree(root: string, path: string): string {
  const target = resolve(path)
  const fromRoot = relative(root, target)
  if (!isAbsolute(path) || (!fromRoot.startsWith('..' + sep) && !isAbsolute(fromRoot))) {
    throw new Error('An isolated worktree must be outside the source repository')
  }
  return target
}

/** Internal operations: the manager owns the temporary path and pins the commit. */
export async function gitCreateDetachedWorktree(root: string, path: string, head: string): Promise<void> {
  const target = outsideWorktree(root, await realpath(path))
  if (!/^[0-9a-f]{40}$/i.test(head)) throw new Error('Invalid workspace base')
  await runGit(root, ['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--detach', target, head], [0], gitCommitTimeoutMs)
}

export async function gitRemoveWorktree(root: string, path: string): Promise<void> {
  const target = outsideWorktree(root, path)
  await runGit(root, ['worktree', 'remove', '--force', target], [0], gitCommitTimeoutMs)
}

export async function gitWorkspaceChanges(path: string, baseHead: string, signal?: AbortSignal): Promise<GitWorkspaceChanges> {
  const root = await repositoryRoot(path, signal)
  const head = await runGit(root, ['rev-parse', '--verify', 'HEAD'], [0], gitTimeoutMs, signal)
  if (head.stdout.trim() !== baseHead) throw new Error('The isolated workspace HEAD changed')
  const entries = await workspaceStatus(root, signal, true)
  if (entries.length > 200) throw new Error('An isolated workspace can change at most 200 files')
  const fileChanges: GitWorkspaceFileChange[] = []
  for (const { status, path } of entries) {
    assertExplicitPath(path)
    if (path.includes('\\') || path.includes(':') || !['??', ' M', ' D'].includes(status)) {
      throw new Error('Unsupported, ignored or staged workspace change: ' + path)
    }
    await safeResolveRegularPath(root, path)
    fileChanges.push({ path, status: status === '??' ? 'A' : status === ' D' ? 'D' : 'M' })
  }
  const tracked = await runGit(root, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', 'HEAD'], [0], gitTimeoutMs, signal)
  let diff = tracked.stdout
  for (const file of fileChanges) {
    if (file.status !== 'A' || diff.length > maxGitOutputSize) continue
    const handle = await open(resolve(root, file.path), 'r')
    try {
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(maxGitOutputSize + 1), 0, maxGitOutputSize + 1, 0)
      const text = buffer.toString('utf8', 0, bytesRead)
      diff += '--- /dev/null\n+++ b/' + file.path + '\n' + (text.includes('\0') ? '[binary file]' : '+' + text.split('\n').join('\n+')) + '\n'
    } finally { await handle.close() }
  }
  return { fileChanges, changedFiles: fileChanges.map(file => file.path), diff: truncateOutput(diff.trimEnd(), maxGitOutputSize - 32) }
}
