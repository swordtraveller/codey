import { createProjectAgentRuntime, parallelAgentTools, reportReader, workspaceReader } from './parallel-agents'
import { RunCheckpoint, removeRunSnapshot, snapshotMessages } from './run-checkpoint'
import { finishConversationRun, runCheckpointPath } from './workspace'
import { abortable } from './abortable'
import { modelReadinessIssue, modelReadinessMessage } from '../shared/model-readiness'
import { recoverModelReferenceUpdate } from './model-reference-update'
import type { ModelReferenceReplacements } from '../shared/model-deletion'
import type { UsageAnalyticsQuery } from '../shared/usage-analytics'
import { randomUUID } from 'node:crypto'
import { access, appendFile } from 'node:fs/promises'
import { registerMessageNavigation } from './message-navigation-window'
import { registerCodeReadingWindow } from './code-reading-window'
import { registerParallelAgentsWindow } from './parallel-agents-window'
import { registerExternalLinkNavigation } from './external-link-navigation'
import { captureCodeReadSnapshots, getCodeReadSnapshot } from './code-reading'
import { getConversationNavigation } from './workspace'
import { app, BrowserWindow, dialog, globalShortcut, ipcMain, Menu, net, powerSaveBlocker, shell, type Display, type NativeImage, type WebContents } from 'electron'
import { performance } from 'node:perf_hooks'
import { join } from 'node:path'
import type {
  AgentLimitsConfig,
  AppConfig,
  CommandApprovalMemory,
  CommandApprovalRequest,
  CommandApprovalResponse,
  CommandExecutionConfig,
  CommandReviewRule,
  ContextManagementConfig,
  ConversationRuntimeState,
  ConversationStateChange,
  ConversationTurnRecord,
  DevelopmentProgress,
  DevelopmentProgressState,
  DevelopmentProgressUpdate,
  DevelopmentResult,
  ImageAttachment,
  MediaAttachment,
  ModelConfig,
  PromptSnapshot,
  ToolHelpSnapshot,
  ScreenshotSelection,
  ScreenshotSource,
  Wsl2ManualConfig,
  Conversation,
  NotificationOptions,
  NotificationSettings,
  McpStdioServerConfig,
  Project,
  ResourceSelectionOverride,
} from '../shared/types'
import { defaultAgentLimitsConfig, defaultCommandExecutionConfig, defaultContextManagementConfig, defaultStrategyPrompt, deriveContextBudgets, layeredStrategyPrompt } from '../shared/types'
import { validateImageAttachments } from '../shared/image-attachments'
import { validateMediaAttachments } from '../shared/media-attachments'
import {
  applyDevelopmentProgressUpdate,
  compactDevelopmentProgressUpdate,
  createDevelopmentProgressState,
} from '../shared/development-progress'
import { buildAgentContext, develop, createAgentSystemMessage } from './agent'
import { turnDiagnostics } from '../shared/turn-diagnostics'
import { observationModelMs, turnOutcome, turnTokenUsage } from '../shared/conversation-turn'
import { TaskRunJournal } from './task-run-journal'
import { createDagToolProvider } from './dag-tool'
import { createTodoToolProvider } from './todo-tool'
import { createHotLongTermTools } from './hot-long-term'
import { getAppIconPath } from './app-icon'
import { translateMessage } from './translation'
import { checkForUpdates, latestReleasePageUrl } from './update-check'
import { readConfig, saveConfig, saveSidebarSort } from './config'
import type { CommandExecutorRuntime, CommandReviewDecision } from './command-executor'
import { resolveContextManagementConfig } from './context-config'
import {
  demoteContext,
  getContextDebugOverview,
  getContextDebugRevision,
  getPromotedHotMessages,
  getRememberedWarmMessages,
  hasContextDebugSnapshot,
  persistContextDebugMessages,
  promoteContext,
  readColdContextMessage,
  readContextSnapshotMessage,
  rememberInitializedSnapshot,
  rememberSnapshot,
  searchColdContext,
  setContextPin,
  simulateTokenLimit,
  unpinLowestPriorityContext,
} from './context-debug'
import {
  appendConversationMessages,
  ensureConversationMessages,
  readConversationMessages,
  readConversationWorkingSet,
} from './conversation-store'
import { log } from './logger'
import { BridgeHandoverService } from './bridge'
import { getFrontendServer, onFrontendServerEnded, stopAllFrontendServers } from './frontend-runtime'
import { ObservationUnavailableError, WindowObserver, type Observe } from './window-observer'
import { NotepadPreflight } from './notepad-preflight'
import { windowsPreflight } from './windows-preflight'
import { ExternalEditorControl } from './external-editor-control'
import { windowsExternalControlAdapter } from './windows-external-native'
import { ControlPractice } from './control-practice'
import type { NotepadMode } from '../shared/notepad-preflight'
import type { PracticeMode } from '../shared/control-practice'
import { windowsObservation } from './windows-observation'
import { ComputerUseToolProvider } from './computer-use-provider'
import { computerUseOverlay } from './computer-use-overlay'
import { ComputerUseTaskControl, ComputerUseTaskError, toComputerUseResult, windowsComputerUseAdapter } from './computer-use-task'
import type { ComputerUseResult } from '../shared/computer-use-task'
import { captureDisplay, copyImageToClipboard, createImageAttachment, cropScreenshot } from './screenshot'
import { closeAllPreviewWindows, closePreviewWindow, openPreviewWindow } from './preview-window'
import { createModelConfigSnapshot, isValidModelTargetId, resolveConversationModel, resolveAuditModelTarget } from './model-config'
import { resolveModelTarget as resolveConfiguredModelTarget } from '../shared/model-targets'
import { fetchModelCapabilities } from './model-capabilities'
import { listProviderModels, testModelConnectivity, testProviderConnectivity } from './model-connectivity'
import { buildAuditPromptTemplate } from './command-executor'
import { createMcpToolProvider, listMcpToolDefinitions, testMcpStdioServer } from './mcp/tool-provider'
import { buildRunCommandTool, createAgentTools } from './tools'
import { getPerformanceAnalytics, getUsageAnalytics } from './analytics'
import type { PerformanceAnalyticsQuery } from '../shared/analytics'
import {
  exportPerformanceTraces,
  flushPerformanceTraces,
  getPerformanceTracePath,
  getPerformanceTraceStatus,
  listPerformanceTraceFiles,
  readPerformanceTraceFile,
  recordPerformanceTrace,
  setPerformanceTracingEnabled,
  traceSynchronousOperation,
} from './performance-trace'
import {
  addMessage,
  addMessageImmediately,
  addProjectFolder,
  createConversation,
  createProject,
  getProject,
  getProjectLive,
  getProjects,
  getProjectsForRenderer,
  saveModelConfiguration,
  projectForRenderer,
  getConversationMessagePage,
  getProjectsLive,
  renameConversation,
  renameProject,
  saveConversationContext,
  updateConversationHotLongTermContent,
  setConversationAgentLimits,
  setConversationArchived,
  setConversationCommandExecution,
  unlockConversationToolset,
  setConversationContextConfig,
  setConversationModelConfig,
  setConversationReadState,
  setConversationSkillSelection,
  setConversationKnowledgeBaseSelection,
  setProjectAgentLimitsDefault,
  setProjectCommandExecutionDefault,
  setProjectContextConfig,
  setProjectArchived,
  setProjectModelConfig,
  setProjectSkillSelection,
  setProjectKnowledgeBaseSelection,
  updateConversationAgentMessages,
  taskRunJournalPath,
} from './workspace'
import { resolveCommandExecutionConfig } from './command-execution-config'
import { buildMemoryPattern, type CommandRuleLayer } from '../shared/command-rules'
import { isContextConfigValidForModel } from './context-config'
import { commandComboUsable, detectShells, getCachedShellDetection, getWsl2ManualConfig, listUserWslDistros, setManualBashPath, setWsl2ManualConfig, translateGitBashLauncher } from './shell-detect'
import { notificationManager } from './notification-manager'
import {
  getInstalledSkillsByIds,
  installSkillPreview,
  listInstalledSkills,
  previewGitHubSkill,
  removeInstalledSkill,
  resolveSkillSelection,
  sanitizeResourceSelection,
  validateResourceSelection,
} from './skills'
import {
  createKnowledgeBase,
  getKnowledgeBasesByIds,
  listKnowledgeBases,
  refreshKnowledgeBase,
  removeKnowledgeBase,
  resolveKnowledgeBaseSelection,
  updateKnowledgeBase,
} from './knowledge-bases'
const conversationStates = new Map<string, ConversationRuntimeState>()
const conversationControllers = new Map<string, AbortController>()
const developmentProgressStates = new Map<string, DevelopmentProgressState>()
const developmentProgressSubscriptions = new Map<number, string>()
const contextDebugWindows = new Map<string, BrowserWindow>()
let performanceTraceWindow: BrowserWindow | null = null
type PendingScreenshot = {
  window: BrowserWindow
  image: NativeImage
  display: Display
  restoreWindow: () => void
  resolve: (selection: ScreenshotSelection | null) => void
}
const pendingScreenshots = new Map<string, PendingScreenshot>()
onFrontendServerEnded(closePreviewWindow)
let mainWindow: BrowserWindow | null = null
const observer = new WindowObserver(windowsObservation)
const practiceShortcut = 'Control+Alt+F8'
const controlHost = {
  focused: () => Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused() && !mainWindow.isMinimized()),
  registerStop: (stop: () => void) => globalShortcut.register(practiceShortcut, stop),
  unregisterStop: () => globalShortcut.unregister(practiceShortcut),
}
const preflight = new NotepadPreflight(windowsPreflight, {
  ...controlHost,
  send: (id, state) => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send('preflight:progress', id, state)
    }
  },
})
const externalEditor = new ExternalEditorControl(() => windowsObservation.list(), windowsExternalControlAdapter, {
  ...controlHost,
  send: (id, state) => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send('external-editor:progress', id, state)
    }
  },
})
const computerUse = new ComputerUseTaskControl(windowsComputerUseAdapter, {
  registerStop: controlHost.registerStop,
  unregisterStop: controlHost.unregisterStop,
}, error => log.error('computer-use.task.failed', { operation: 'run', error }))
function controlActive(key?: string): boolean {
  return practice.active(key) || preflight.active(key) || externalEditor.active(key) || computerUse.active(key)
}
const practice = new ControlPractice({
  ...controlHost,
  send: event => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send('practice:event', event)
    }
  },
})

function requireMainFrame(event: Electron.IpcMainInvokeEvent): void {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents ||
      event.senderFrame !== mainWindow.webContents.mainFrame) throw new Error('Main window required')
}

let keepAwakeBlockerId: number | null = null
let keepAwakeEnabled = false
let keepAwakeOnlyWhileWorking = true
const bridgeHandover = new BridgeHandoverService()
let bridgePollInFlight = false

function updateKeepAwake(config?: AppConfig): void {
  if (config) {
    keepAwakeEnabled = config.keepAwakeEnabled
    keepAwakeOnlyWhileWorking = config.keepAwakeOnlyWhileWorking
  }

  const conversationActive = [...conversationStates.values()].some((state) => state !== 'idle')
  const shouldKeepAwake = keepAwakeEnabled && (!keepAwakeOnlyWhileWorking || conversationActive)
  if (shouldKeepAwake && keepAwakeBlockerId === null) {
    keepAwakeBlockerId = powerSaveBlocker.start('prevent-app-suspension')
    log.debug('power.keep-awake.started', { mode: 'prevent-app-suspension' })
  } else if (!shouldKeepAwake && keepAwakeBlockerId !== null) {
    powerSaveBlocker.stop(keepAwakeBlockerId)
    keepAwakeBlockerId = null
    log.debug('power.keep-awake.stopped', {})
  }
}

function conversationKey(projectId: string, conversationId: string): string {
  return `${projectId}:${conversationId}`
}

function getConversationState(projectId: string, conversationId: string): ConversationRuntimeState {
  return conversationStates.get(conversationKey(projectId, conversationId)) ?? 'idle'
}

function publishDevelopmentProgress(
  sender: WebContents,
  projectId: string,
  conversationId: string,
  update: DevelopmentProgressUpdate,
): void {
  const key = conversationKey(projectId, conversationId)
  const current = developmentProgressStates.get(key) ?? createDevelopmentProgressState()
  const transportUpdate = compactDevelopmentProgressUpdate(current, update)
  const next = applyDevelopmentProgressUpdate(current, update)
  developmentProgressStates.set(key, next)

  if (
    transportUpdate &&
    developmentProgressSubscriptions.get(sender.id) === key &&
    !sender.isDestroyed()
  ) {
    const progress: DevelopmentProgress = { projectId, conversationId, update: transportUpdate }
    sender.send('development:progress', progress)
  }
}

function subscribeDevelopmentProgress(
  sender: WebContents,
  projectId: string | null,
  conversationId: string | null,
): DevelopmentProgressState {
  if (!projectId || !conversationId) {
    developmentProgressSubscriptions.delete(sender.id)
    return createDevelopmentProgressState()
  }
  const key = conversationKey(projectId, conversationId)
  developmentProgressSubscriptions.set(sender.id, key)
  return developmentProgressStates.get(key) ?? createDevelopmentProgressState()
}

function setConversationState(
  projectId: string,
  conversationId: string,
  state: ConversationRuntimeState,
): void {
  const key = conversationKey(projectId, conversationId)
  if (state === 'idle') {
    conversationStates.delete(key)
  } else {
    conversationStates.set(key, state)
  }
  updateKeepAwake()
  const change: ConversationStateChange = { projectId, conversationId, state }
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.webContents.isDestroyed()) {
      window.webContents.send('conversation:state-change', change)
    }
  }
}

let modelConfigurationSaving = false

function ensureIdle(projectId: string, conversationId: string): void {
  if (modelConfigurationSaving) throw new Error('Model configuration is being saved')
  if (controlActive(conversationKey(projectId, conversationId)) || getConversationState(projectId, conversationId) !== 'idle') {
    throw new Error('The conversation must be idle')
  }
}

function ensureAllIdle(): void {
  if (modelConfigurationSaving) throw new Error('Model configuration is being saved')
  if (controlActive() || [...conversationStates.values()].some((state) => state !== 'idle')) {
    throw new Error('Context settings cannot be changed during a conversation round or debug operation')
  }
}

function ensureProjectIdle(projectId: string): void {
  if (modelConfigurationSaving) throw new Error('Model configuration is being saved')
  const busy = [...conversationStates.entries()].some(([key, state]) => key.startsWith(`${projectId}:`) && state !== 'idle')
  if (busy || practice.activeInProject(projectId) || preflight.activeInProject(projectId) || externalEditor.activeInProject(projectId)) throw new Error('The project must be idle')
}


async function runDebugOperation<T>(
  projectId: string,
  conversationId: string,
  operation: () => Promise<T> | T,
): Promise<T> {
  const config = await readConfig()
  if (!config.developerMode) {
    throw new Error('Developer mode is disabled')
  }
  ensureIdle(projectId, conversationId)
  setConversationState(projectId, conversationId, 'debugging')
  try {
    return await operation()
  } finally {
    setConversationState(projectId, conversationId, 'idle')
  }
}

async function validateModelConfigId(modelConfigId: string | null): Promise<void> {
  if (!modelConfigId) return
  const config = await readConfig()
  if (!isValidModelTargetId(config, modelConfigId)) {
    throw new Error('Model configuration not found')
  }
}

/** Validates an enabled command-execution config: the combo must be usable and
 *  the audit target (when enabled) must resolve. Candidate names are checked
 *  against the actual session model at execution time. */
async function validateCommandExecution(config: CommandExecutionConfig): Promise<void> {
  if (!commandComboUsable(config.interpreter, config.environment, getCachedShellDetection())) {
    throw new Error('The selected interpreter/environment combination is not available. Run environment detection in settings.')
  }
  if (config.review?.reviewers.auditModel) {
    const { auditModelConfigId } = config.review.reviewers
    if (!auditModelConfigId) return
    const appConfig = await readConfig()
    const auditModel = resolveAuditModelTarget(appConfig, auditModelConfigId)
    if (!auditModel) throw new Error('The audit model configuration was not found')
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

/** Builds a read-only snapshot of the live prompts for the settings viewer.
 *  Reads directly from the source functions so the display never drifts
 *  from what the agent actually sends. */
/** Returns-tool descriptions for the help viewer; tools not in this map get a
 *  generic note. Keys are tool function names. */
const toolReturnsNotes: Record<string, string> = {
  read_agent_report: 'Original text from this run, with a next_offset cursor or null at the end.',
  read_agent_workspace: 'Current-turn workspace status, changed paths and optional diff preview. Explicitly apply or discard; unapplied worktrees are removed at turn end.',
  parallel_agents: 'Ordered reports with optional isolated workspace previews: each result includes index, agentId, state and a report preview or error. Follow next_offset on truncated previews with read_agent_report. Successful reports are retained on partial failure.',
  file_read: 'The UTF-8 text content of the file.',
  file_write: 'Confirmation that the file was written.',
  file_patch: 'Confirmation that the snippet was replaced.',
  directory_list: 'JSON array of {name, type} entries.',
  project_tree: 'A filtered directory tree as text.',
  project_search_text: 'JSON array of matches with file, line, and preview.',
  context_search: 'JSON array of matching context record metadata.',
  context_read: 'JSON array of {id, role, content, representation, truthRefs, createdAt} records.',
  layered_context_hot_long_term_update: 'JSON {ok, changed, tokens, tokenBudget}; tokens include the Long-term message wrapper and count toward Hot. Errors leave the previous content unchanged and oversize errors include attemptedTokens.',
  web_search: 'JSON {query, source, results, truncated, errors?}. Up to 8 results with source, title, URL and snippet. Errors are reported per source.',
  web_open: 'JSON {requestedUrl, finalUrl, url, redirected, status, contentType, title, content, links, truncated}. url aliases finalUrl. Each link has text and an absolute URL (url).',
  docker_info: 'JSON with daemon availability, enabled interpreters, local images, mountable folder IDs, reusable environments, and their writable container scratch path.',
  docker_request: 'JSON with environment_id, image, status, mounted folder IDs, working directory, and writable container scratch_path for generated files.',
  docker_stop: 'JSON with environment_id, stopped status and reusable flag; installed tools remain available.',
  git_status: 'The concise working tree and staging status.',
  git_diff: 'The unstaged or staged diff text.',
  git_add: 'Confirmation with the staged paths.',
  git_unstage: 'Confirmation with the unstaged paths.',
  git_commit: 'The commit or amended-commit result with the new commit id.',
  git_log: 'Recent commits with hash, author, date, and message.',
  git_get_current_branch: 'The branch name or a detached-HEAD report.',
  command_run: 'JSON {ok, output} with truncated stdout/stderr sections.',
  python_execute: 'JSON {stdout, stderr, exit_code, duration_ms} from the sandboxed snippet.',
  python_run_script: 'The script output with execution info.',
  python_install_package: 'Installation result summary.',
  python_env_info: 'JSON describing the Python environment.',
  python_list_symbols: 'JSON array of classes and functions with line numbers.',
  node_package_command: 'JSON result of the package-manager operation.',
  node_package_script: 'The script output with execution info.',
  node_validate: 'JSON with per-check pass/failure, duration, and bounded logs.',
  frontend_start_dev_server: 'JSON {server_id} for status and log queries.',
  frontend_get_dev_server_status: 'JSON status and bounded output.',
  frontend_get_dev_server_logs: 'JSON with bounded stdout and stderr.',
  frontend_stop_dev_server: 'Confirmation that the server tree stopped.',
}

/** Hidden-toolset membership by tool-name prefix; prefixes are unique per
 *  toolset (python_/node_/frontend_/git_/docker_) and stable in createAgentTools. */
/** Toolset membership by tool-name prefix; prefixes are unique per toolset
 *  and stable in createAgentTools. Every tool follows `<toolset>_<action>`
 *  except the find_hidden_toolset meta tool. */
const toolsetByPrefix: Array<{ prefix: string; toolset: string; hidden: boolean }> = [
  { prefix: 'web_', toolset: 'web', hidden: false },
  { prefix: 'command_', toolset: 'command', hidden: false },
  { prefix: 'context_', toolset: 'context', hidden: false },
  { prefix: 'layered_context_', toolset: 'context', hidden: false },
  { prefix: 'directory_', toolset: 'directory', hidden: false },
  { prefix: 'file_', toolset: 'file', hidden: false },
  { prefix: 'project_', toolset: 'project', hidden: false },
  { prefix: 'python_', toolset: 'python', hidden: true },
  { prefix: 'node_', toolset: 'node', hidden: true },
  { prefix: 'frontend_', toolset: 'frontend', hidden: true },
  { prefix: 'git_', toolset: 'git', hidden: true },
  { prefix: 'docker_', toolset: 'docker', hidden: true },
]

/** Builds the read-only tool help snapshot from live built-in definitions and
 *  facade tools aggregated from enabled local MCP servers. The built-in catalog uses
 *  representative settings and includes every hidden toolset. */
async function buildToolHelpSnapshot(projectRoot?: string): Promise<ToolHelpSnapshot> {
  const sampleProject: Project = {
    id: 'sample',
    name: 'Sample',
    archived: false,
    defaultModelConfigId: null,
    contextConfigOverride: null,
    commandExecutionDefault: { ...defaultCommandExecutionConfig },
    agentLimitsDefault: null,
    skillSelection: { enabledIds: [], disabledIds: [] },
    knowledgeBaseSelection: { enabledIds: [], disabledIds: [] },
    folders: [{ id: 'folder-id', path: 'C:/path/to/project' }],
    pythonEnvironmentFolderId: 'folder-id',
    conversations: [],
  }
  const tools = [...parallelAgentTools(defaultAgentLimitsConfig.modelRequestsPerRound - 1), reportReader, workspaceReader, ...createHotLongTermTools({ ...defaultContextManagementConfig, layeredEnabled: true }), ...createAgentTools(
    sampleProject,
    true,
    // Show run_command in the help viewer: an enabled sample config with no
    // shell detection cached (the same convention as the prompts viewer).
    { ...defaultCommandExecutionConfig, enabled: true },
    null,
    // Show every hidden-toolset tool as well — the help viewer documents the
    // full catalog regardless of what the current conversation unlocked.
    ['python', 'node', 'frontend', 'git', 'docker'],
  )] as Array<{
    function: { name?: string; description?: string; parameters?: unknown }
  }>
  const builtinEntries = tools
    .filter((tool) => typeof tool.function.name === 'string')
    .map((tool) => ({
      name: tool.function.name ?? '',
      description: tool.function.description ?? '',
      parameters: JSON.stringify(tool.function.parameters ?? {}, null, 2),
      returns: toolReturnsNotes[tool.function.name ?? ''] ?? 'A JSON string; the structure depends on the tool.',
      source: 'builtin' as const,
      toolset: toolsetByPrefix.find((entry) => (tool.function.name ?? '').startsWith(entry.prefix))?.toolset,
      toolsetHidden: toolsetByPrefix.find((entry) => (tool.function.name ?? '').startsWith(entry.prefix))?.hidden,
    }))
  const appConfig = await readConfig()
  const mcpTools = await listMcpToolDefinitions(
    appConfig.mcpServers,
    projectRoot,
    undefined,
    (server, error) => log.warn('mcp.help.connect.failed', {
      serverId: server.id,
      serverName: server.name,
      error,
    }),
  )
  return {
    entries: [
      ...builtinEntries,
      ...mcpTools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: JSON.stringify(tool.parameters, null, 2),
        returns: tool.category === 'catalog'
          ? 'A compact capability overview, a paged operation search/list, or one downstream operation schema.'
          : 'A JSON string returned by the selected configured MCP server operation.',
        source: 'mcp' as const,
        toolset: 'MCP',
        toolsetHidden: false,
      })),
    ],
  }
}

function buildPromptSnapshot(): PromptSnapshot {
  const sampleProject: Project = {
    id: 'sample',
    name: 'Sample',
    archived: false,
    defaultModelConfigId: null,
    contextConfigOverride: null,
    commandExecutionDefault: { ...defaultCommandExecutionConfig },
    agentLimitsDefault: null,
    skillSelection: { enabledIds: [], disabledIds: [] },
    knowledgeBaseSelection: { enabledIds: [], disabledIds: [] },
    folders: [{ id: 'folder-id', path: 'C:/path/to/project' }],
    pythonEnvironmentFolderId: 'folder-id',
    conversations: [],
  }
  const agentSystem = createAgentSystemMessage(sampleProject, true).content ?? ''
  const agentSystemOffline = createAgentSystemMessage(sampleProject, false).content ?? ''
  const networkLine = agentSystem.split('\n').find((line) => line.startsWith('Network access')) ?? ''
  const agentSystemTemplate = agentSystem
    .replace(/- folder-id: C:\/path\/to\/project/, '- <folder-id>: <folder path>')
    .replace(networkLine, networkLine.startsWith('Network access is enabled')
      ? 'Network access is enabled only for the read-only web_search and web_open tools. … (or: Network access is disabled. Do not call web_search or web_open.)'
      : networkLine)
  void agentSystemOffline
  const commandTool = buildRunCommandTool(
    sampleProject,
    { ...defaultCommandExecutionConfig, enabled: true },
    null,
  ) as { function: { description?: string } }
  return {
    entries: [
      {
        id: 'agent-system',
        title: 'Agent system prompt',
        scene: 'Sent as the system message on every model request. Defines the coding-agent identity, sandbox rules, tool selection guidance, network policy, and Hot/Warm/Cold context semantics.',
        content: agentSystemTemplate,
      },
      {
        id: 'audit-prompt',
        title: 'Command audit prompt',
        scene: 'Sent to the separately configured audit model before each run_command executes (when model audit is enabled). The placeholders are filled with the workspace path, interpreter/environment, and the command.',
        content: buildAuditPromptTemplate(),
      },
      {
        id: 'run-command-tool',
        title: 'run_command tool description',
        scene: 'Included in the tool list when command execution is enabled. Reflects the configured interpreter/environment and lists the combos available on this machine (the sample below uses the bare environment with no detection cached).',
        content: commandTool.function.description ?? '',
      },
      {
        id: 'default-strategy-prompt',
        title: 'Default context strategy prompt',
        scene: 'Injected into the system message when the default (filter/rewrite/truncate) context strategy is active, telling the model that older history may be compressed.',
        content: defaultStrategyPrompt,
      },
      {
        id: 'layered-strategy-prompt',
        title: 'Layered context strategy prompt',
        scene: 'Injected into the system message when the layered (Hot/Warm/Cold) strategy is active, describing summary labeling and the context_search/context_read tools.',
        content: layeredStrategyPrompt,
      },
    ],
  }
}

/** In-app approval card for run_command review. The renderer replies over the
 *  command-review:respond IPC; dismissal (window closed) resolves denied. */
type ApprovalContext = {
  projectId: string
  conversationId: string
}

const pendingCommandApprovals = new Map<string, (response: CommandApprovalResponse) => void>()
/** Runtime approval memory: per-turn rules (cleared when a new turn starts)
 *  and per-session rules (cleared on app quit). Keyed by conversation. */
const turnCommandRules = new Map<string, CommandReviewRule[]>()
const sessionCommandRules = new Map<string, CommandReviewRule[]>()

function upsertRuntimeRule(map: Map<string, CommandReviewRule[]>, key: string, rule: CommandReviewRule): void {
  const rules = (map.get(key) ?? []).filter((existing) =>
    existing.pattern.trim().toLowerCase() !== rule.pattern.trim().toLowerCase())
  rules.push(rule)
  map.set(key, rules)
}

function requestCommandApproval(
  request: {
    command: string
    timeoutSeconds: number
    checks: string[]
    workspacePath: string
    environment: string
    auditModelName?: string
    auditNote?: string
  },
  context: ApprovalContext,
  signal?: AbortSignal,
): Promise<{ approved: boolean; timeoutSeconds: number }> {
  if (signal?.aborted || !mainWindow || mainWindow.isDestroyed()) {
    return Promise.resolve({ approved: false, timeoutSeconds: request.timeoutSeconds })
  }
  const targetWindow = mainWindow
  const requestId = randomUUID()
  return new Promise((resolve) => {
    const cancel = (): void => {
      pendingCommandApprovals.delete(requestId)
      resolve({ approved: false, timeoutSeconds: request.timeoutSeconds })
    }
    signal?.addEventListener('abort', cancel, { once: true })
    pendingCommandApprovals.set(requestId, (response) => {
      signal?.removeEventListener('abort', cancel)
      if (response.memory) {
        void applyApprovalMemory(request.command, response.memory, context)
          .catch((error) => log.warn('command.review.memory.failed', { requestId, error }))
      }
      resolve({ approved: response.approved, timeoutSeconds: request.timeoutSeconds })
    })
    notificationManager.showNotification({
      type: 'needs-confirmation',
      title: 'Confirmation required',
      body: request.command,
      projectId: context.projectId,
      conversationId: context.conversationId,
    })
    targetWindow.webContents.send('command-review:request', {
      requestId,
      command: request.command,
      timeoutSeconds: request.timeoutSeconds,
      checks: request.checks,
      workspacePath: request.workspacePath,
      environment: request.environment,
      auditModelName: request.auditModelName,
      auditNote: request.auditNote,
    } satisfies CommandApprovalRequest)
  })
}

/** Persists an approval decision as a rule at the requested scope. Project
 *  and global writes materialize the inherited review config first so the
 *  effective settings never change. */
async function applyApprovalMemory(
  command: string,
  memory: CommandApprovalMemory,
  context: ApprovalContext,
): Promise<void> {
  const pattern = buildMemoryPattern(command, memory.patternType)
  if (!pattern) return
  const rule: CommandReviewRule = {
    id: `approval-${randomUUID().slice(0, 8)}`,
    pattern,
    patternType: 'glob',
    list: memory.list,
    source: 'approval',
    enabled: true,
    createdAt: new Date().toISOString(),
  }
  const key = `${context.projectId}:${context.conversationId}`
  if (memory.scope === 'turn' || memory.scope === 'session') {
    upsertRuntimeRule(memory.scope === 'turn' ? turnCommandRules : sessionCommandRules, key, rule)
    return
  }
  if (memory.scope === 'project') {
    const projects = await getProjects()
    const project = projects.find((item) => item.id === context.projectId)
    if (!project) return
    const appConfig = await readConfig()
    const review = project.commandExecutionDefault?.review
      ? structuredClone(project.commandExecutionDefault.review)
      : structuredClone(appConfig.commandReviewGlobal)
    const nextRules = review.contentRules.filter((existing) =>
      existing.pattern.trim().toLowerCase() !== rule.pattern.trim().toLowerCase())
    nextRules.push(rule)
    const nextConfig = project.commandExecutionDefault
      ? { ...structuredClone(project.commandExecutionDefault), review: { ...review, contentRules: nextRules } }
      : { ...defaultCommandExecutionConfig, review: { ...review, contentRules: nextRules } }
    await setProjectCommandExecutionDefault(context.projectId, nextConfig)
    return
  }
  const appConfig = await readConfig()
  const review = structuredClone(appConfig.commandReviewGlobal)
  const nextRules = review.contentRules.filter((existing) =>
    existing.pattern.trim().toLowerCase() !== rule.pattern.trim().toLowerCase())
  nextRules.push(rule)
  await saveConfig({ ...appConfig, commandReviewGlobal: { ...review, contentRules: nextRules } })
}

/** Appends a review decision to command-review-history.jsonl (fire and forget). */
function appendCommandReviewHistory(
  entry: CommandReviewDecision & { projectId: string; conversationId: string },
): void {
  void (async () => {
    try {
      const file = join(app.getPath('userData'), 'command-review-history.jsonl')
      await appendFile(file, `${JSON.stringify(entry)}\n`, 'utf8')
    } catch (error) {
      log.warn('command.review.history.write-failed', error)
    }
  })()
}

function normalizeContextMessage(
  message: Awaited<ReturnType<typeof getProject>>['conversations'][number]['agentMessages'][number],
  now: string,
) {
  const id = message.id ?? randomUUID()
  const { protection, manualProtected, ...current } = message
  return {
    ...current,
    id,
    createdAt: message.createdAt ?? now,
    pinnedToHot: message.pinnedToHot === true,
    representation: message.representation ?? 'original',
    truthRefs: message.truthRefs?.length ? message.truthRefs : [id],
  }
}

async function prepareContextDebugStorage(projectId: string, conversationId: string): Promise<void> {
  const project = await getProject(projectId, conversationId)
  const conversation = project.conversations.find((item) => item.id === conversationId)
  if (!conversation) throw new Error('Conversation not found')
  const now = new Date().toISOString()
  const normalized = conversation.agentMessages.map((message) => normalizeContextMessage(message, now))
  await updateConversationAgentMessages(projectId, conversationId, () => normalized)
  await ensureConversationMessages(projectId, conversationId, normalized)
}
async function developProject(
  projectId: string,
  conversationId: string,
  content: string,
  images: ImageAttachment[] = [],
  attachments: MediaAttachment[] = [],
  onProgress?: (update: DevelopmentProgressUpdate) => void,
  signal?: AbortSignal,
  startedAt = Date.now(),
  onProjectUpdated?: (project: Project) => void,
  traceId: string = randomUUID(),
  continueFromMessageId?: string,
  observe?: Observe,
  computerUseEnabled = false,
): Promise<DevelopmentResult> {
  const totalStartedAt = performance.now()
  const normalizedContent = content.trim()
  const imageError = validateImageAttachments(images)
  if (imageError) return { writtenFiles: [], error: 'Invalid image attachment' }
  const attachmentError = validateMediaAttachments(attachments)
  if (attachmentError) return { writtenFiles: [], error: 'Invalid media attachment' }
  if (!normalizedContent && images.length === 0 && attachments.length === 0) return { writtenFiles: [], error: 'Enter a development request' }

  let project = await getProjectLive(projectId, conversationId)
  if (project.folders.length === 0) {
    return { project, writtenFiles: [], error: 'Add a project folder first' }
  }
  const conversation = project.conversations.find((item) => item.id === conversationId)
  if (!conversation) return { project, writtenFiles: [], error: 'Conversation not found' }

  const appConfig = await readConfig()
  const readinessIssue = modelReadinessIssue(appConfig, project, conversation)
  if (readinessIssue) return { project, writtenFiles: [], error: modelReadinessMessage(readinessIssue, appConfig.language === 'system' ? (app.getLocale().startsWith('zh') ? 'zh-CN' : 'en') : appConfig.language) }

  const effectiveSkillIds = resolveSkillSelection(
    appConfig.defaultSkillIds,
    project.skillSelection,
    conversation.skillSelection,
  )
  const enabledSkills = observe ? [] : await getInstalledSkillsByIds(effectiveSkillIds)
  const enabledKnowledgeBases = observe ? [] : await getKnowledgeBasesByIds(resolveKnowledgeBaseSelection(
    appConfig.defaultKnowledgeBaseIds,
    project.knowledgeBaseSelection,
    conversation.knowledgeBaseSelection,
  ))
  const modelConfig = resolveConversationModel(appConfig, project, conversation)
  if (!modelConfig) {
    return { project, writtenFiles: [], error: 'Configure a model before sending a message' }
  }
  const contextConfig = structuredClone(
    resolveContextManagementConfig(appConfig, project, conversation),
  )
  const allowCustomStrategy = appConfig.developerMode && conversation.contextConfigOverride !== null
  // Three-level inheritance: conversation ?? project default ?? global default.
  const agentLimits = structuredClone(
    conversation.agentLimits ?? project.agentLimitsDefault ?? appConfig.agentLimitsGlobal,
  )
  const commandExecution = appConfig.developerMode
    ? structuredClone(resolveCommandExecutionConfig(project, conversation, appConfig))
    : { ...defaultCommandExecutionConfig }
  // A new turn invalidates the previous turn's approval memory.
  const conversationRuleKey = `${projectId}:${conversationId}`
  turnCommandRules.delete(conversationRuleKey)
  const ruleLayers: CommandRuleLayer[] = []
  const turnRules = turnCommandRules.get(conversationRuleKey)
  const sessionRules = sessionCommandRules.get(conversationRuleKey)
  if ((turnRules?.length ?? 0) + (sessionRules?.length ?? 0) > 0) {
    ruleLayers.push({ level: 'runtime', rules: [...(turnRules ?? []), ...(sessionRules ?? [])] })
  }
  if (conversation.commandExecution?.review) {
    ruleLayers.push({ level: 'conversation', rules: conversation.commandExecution.review.contentRules })
  }
  if (project.commandExecutionDefault?.review) {
    ruleLayers.push({ level: 'project', rules: project.commandExecutionDefault.review.contentRules })
  }
  ruleLayers.push({ level: 'global', rules: appConfig.commandReviewGlobal.contentRules })
  if (conversation.modelConfigId && !isContextConfigValidForModel(contextConfig, modelConfig.modelMaxContext)) {
    return {
      project,
      writtenFiles: [],
      error: conversation.contextConfigOverride
        ? 'The conversation context settings are not valid for the selected model. Adjust them before sending.'
        : 'Max input tokens must not exceed the model context window',
    }
  }

  const lastUserMessage = [...conversation.messages].reverse().find((message) => message.role === 'user')
  if (continueFromMessageId && continueFromMessageId !== lastUserMessage?.id) {
    return { project, writtenFiles: [], error: 'Continue must reference the latest user message' }
  }
  const journal = await TaskRunJournal.open(taskRunJournalPath(projectId, conversationId))
  const parent = continueFromMessageId ? journal.findRunByUserMessage(continueFromMessageId) : undefined
  const runId = randomUUID()
  const continuedFromRunId = parent?.runId
  const taskId = parent?.type === 'run-started' ? parent.taskId : runId
  const useDesktop = Boolean(computerUseEnabled && !observe && process.platform === 'win32' && modelConfig.supportsImageInput)
  const userMessageId = randomUUID()
  const currentUserMessage = {
    id: userMessageId,
    createdAt: new Date().toISOString(),
    role: 'user' as const,
    content: normalizedContent,
    images,
    attachments,
  }
  const memoryWriteStartedAt = performance.now()
  project = await addMessageImmediately(
    projectId,
    conversationId,
    'user',
    normalizedContent,
    undefined,
    undefined,
    createModelConfigSnapshot(modelConfig),
    contextConfig,
    { startedAt, result: 'processing', runId, taskId, continuedFromRunId, computerUse: useDesktop },
    images,
    attachments,
    userMessageId,
  )
  recordPerformanceTrace({
    traceId, scope: 'main', phase: 'user-message-memory-write', projectId, conversationId,
    durationMs: performance.now() - memoryWriteStartedAt,
    data: { contentChars: normalizedContent.length, imageCount: images.length, attachmentCount: attachments.length },
  })
  // 用户消息已进入内存会话；先发布这个快照，再异步持久化并执行远端请求。
  onProjectUpdated?.(project)
  recordPerformanceTrace({ traceId, scope: 'main', phase: 'user-message-published', projectId, conversationId })
  // The latest message is supplied directly to context reads below, so no
  // context-store write needs to delay the first model request.

  const checkpointPath = runCheckpointPath(projectId, conversationId)
  const checkpoint = new RunCheckpoint(checkpointPath, runId, userMessageId,
    (error) => log.error('conversation.checkpoint.failed', { projectId, conversationId, error }))
  const checkpointProgress = (update: DevelopmentProgressUpdate): void => {
    checkpoint.update(update)
    onProgress?.(update)
  }
  const reviewers = commandExecution.review?.reviewers
  const auditModel = reviewers?.auditModel && reviewers.auditModelConfigId
    ? resolveAuditModelTarget(appConfig, reviewers.auditModelConfigId) : undefined
  const { kernel, parallelAgents } = createProjectAgentRuntime({
    taskId, runId, signal, project, conversationId, model: modelConfig, auditModel,
    agentProfiles: appConfig.agentProfiles,
    profileModels: new Map(appConfig.agentProfiles.flatMap(({ modelTargetId }) => {
      const target = resolveConfiguredModelTarget(appConfig, modelTargetId)
      return target ? [[target.id, target] as const] : []
    })),
    limits: agentLimits, contextConfig,
    onEvent: async payload => { await journal.append(runId, payload) },
  })
  const agent = kernel.root
  const { agentId } = agent
  const commandRuntime: CommandExecutorRuntime | undefined = !observe && appConfig.developerMode
    ? {
        conversationId,
        signal: agent.signal,
        chargeAuditAttempt: agent.chargeAttempt,
        reserveAuditTokens: agent.reserveTokens,
        sessionModelName: modelConfig.modelName,
        ruleLayers,
        resolveAuditModel: async (configId) => configId === reviewers?.auditModelConfigId ? auditModel : undefined,
        requestConfirmation: (request) => requestCommandApproval(request, { projectId, conversationId }, agent.signal),
        recordDecision: (entry) => appendCommandReviewHistory({ ...entry, projectId, conversationId }),
      }
    : undefined
  let runStarted = false
  let runFinished = false
  let desktopCompleted = false
  const stopOverlay = (): void => computerUseOverlay.finish(runId, false)
  try {
    if (useDesktop && !signal?.aborted) {
      computerUseOverlay.begin(runId)
      signal?.addEventListener('abort', stopOverlay, { once: true })
    }
    await journal.append(runId, { type: 'run-started', agentId, userMessageId, taskId, continuedFromRunId, tokenLimit: agentLimits.tokensPerRound })
    runStarted = true
    const roundId = runId
    const roundCount = conversation.agentMessages.filter((message) => message.role === 'user').length + 1
    const contextReadStartedAt = performance.now()
    const requestHistory = contextConfig.layeredEnabled
      ? await readConversationWorkingSet(
          projectId,
          conversationId,
          contextConfig,
          normalizedContent,
          [...conversation.agentMessages.filter((message) => message.contextLayer === 'warm'), ...getRememberedWarmMessages(projectId, conversationId)],
          getPromotedHotMessages(projectId, conversationId),
          conversation.agentMessages.filter((message) => message.contextLayer !== 'warm'),
          userMessageId,
          currentUserMessage,
          roundId,
        )
      : await readConversationMessages(projectId, conversationId, [...conversation.agentMessages, currentUserMessage])
    recordPerformanceTrace({
      traceId, scope: 'main', phase: 'context-read', projectId, conversationId,
      durationMs: performance.now() - contextReadStartedAt,
      data: { messageCount: requestHistory.length, layered: contextConfig.layeredEnabled },
    })
    if (!requestHistory.some((message) => message.id === userMessageId && message.role === 'user')) {
      throw new Error('Latest user message is missing from the conversation working set')
    }
    const contextPersistStartedAt = performance.now()
    const latestContextWrite = appendConversationMessages(projectId, conversationId, [currentUserMessage])
      .then(() => recordPerformanceTrace({ traceId, scope: 'main', phase: 'context-persist', projectId, conversationId, durationMs: performance.now() - contextPersistStartedAt }))
      .catch((error) => log.warn('context.latest-user.persist.failed', error))
    recordPerformanceTrace({ traceId, scope: 'main', phase: 'context-persist-enqueue', projectId, conversationId })
    const mcpProvider = observe ? undefined : await createMcpToolProvider(
      appConfig.mcpServers,
      project.folders[0]?.path,
      agent.signal,
      (server, error) => log.warn('mcp.connect.failed', {
        serverId: server.id,
        serverName: server.name,
        error,
      }),
    )
    const computerUseProvider = useDesktop
      ? new ComputerUseToolProvider(
          undefined, [process.pid, ...BrowserWindow.getAllWindows().map(window => window.webContents.getOSProcessId())],
          undefined, update => computerUseOverlay.update(runId, update),
        )
      : undefined
    let result: Awaited<ReturnType<typeof develop>>
    try {
      result = await develop(
        project,
        modelConfig,
        contextConfig,
        agentLimits,
        requestHistory,
        checkpointProgress,
        (managed, requestIndex, snapshot) => {
          const trace = { traceId, scope: 'main' as const, projectId, conversationId,
            data: { requestIndex, hotMessages: managed.messages.length, warmMessages: managed.warmMessages.length } }
          traceSynchronousOperation({ ...trace, phase: 'context-snapshot-store' }, () =>
            rememberSnapshot(projectId, conversationId, snapshot, [...managed.messages, ...managed.warmMessages], managed.summaryArtifacts, managed.actions))
        },
        {
          conversationId,
          projectId,
          traceId,
          agent, parallelAgents, observe,
          latestUserMessageId: userMessageId,
          lastUsedModelId: conversation.lastUsedModelId,
          allowCustomStrategy,
          roundId,
          roundCount,
          commandExecution,
          commandRuntime,
          shellDetection: getCachedShellDetection(),
          enabledSkills,
          enabledKnowledgeBases,
          mcpProvider,
          computerUseProvider,
          todoProvider: createTodoToolProvider(journal, runId, taskId, agentId),
          dagProvider: createDagToolProvider(journal, runId, taskId, agentId),
          onRunEvent: async (payload) => {
            await checkpoint.flush()
            await journal.append(runId, { ...payload, agentId })
          },
          onCheckpoint: (messages, modelId) => checkpoint.saveContext(messages, modelId),
          hotLongTermContent: conversation.hotLongTermContent ?? '',
          onHotLongTermUpdated: async (content: string) => {
            project = await updateConversationHotLongTermContent(projectId, conversationId, content)
          },
          unlockedToolsets: [...(conversation.unlockedToolsets ?? [])],
          onToolsetUnlocked: (keyword: string) => {
            // Persist the unlock so it survives app restarts and conversation
            // reopenings, like the conversation context itself.
            void unlockConversationToolset(projectId, conversationId, keyword)
              .then((updated) => { project = updated })
              .catch((error) => log.warn('conversation.toolset.unlock.failed', { projectId, conversationId, keyword, error }))
          },
        },
        appConfig.networkAccessEnabled,
      )
      kernel.finish(agentId, result.error ? 'failed' : 'completed')
      const state = agent.snapshot().state
      if (state === 'cancelled') result = { ...result, stopped: true, error: undefined }
      if (state === 'timeout' || state === 'budget_exhausted') {
        result = { ...result, stopped: false, error: agent.signal.reason.message }
      }
    } finally {
      // Resource cleanup must not prevent persisting the turn or releasing the UI.
      if (computerUseProvider?.close) {
        const cleanup = new AbortController()
        const timer = setTimeout(() => cleanup.abort(), 3000)
        try { await abortable(Promise.resolve().then(() => computerUseProvider.close!()), cleanup.signal) }
        catch (error) { log.warn('computer-use.provider.close.failed', { projectId, conversationId, error }) }
        finally { clearTimeout(timer) }
      }
      if (mcpProvider?.close) {
        const cleanup = new AbortController()
        const timer = setTimeout(() => cleanup.abort(), 3000)
        try { await abortable(Promise.resolve().then(() => mcpProvider.close!()), cleanup.signal) }
        catch (error) { log.warn('mcp.close.failed', { projectId, conversationId, error }) }
        finally { clearTimeout(timer) }
      }
    }
    project = await saveConversationContext(
      projectId,
      conversationId,
      result.agentMessages,
      result.context,
      result.lastUsedModelId,
    )
    try {
      await latestContextWrite
      await persistContextDebugMessages(projectId, conversationId, result.agentMessages, result.summaryArtifacts)
    } catch (error) {
      log.warn('context.debug.persist.failed', error)
    }
    const outcome = turnOutcome(result.stopped, result.error, result.observationPaused)
    const events = journal.all()
    const observationPaused = outcome.result === 'observationPaused'
    const turn: ConversationTurnRecord = {
      runId, taskId, continuedFromRunId,
      startedAt,
      endedAt: Date.now(),
      ...outcome,
      observation: result.observation && { ...result.observation, modelMs: observationModelMs(events, runId) },
      tokenUsage: turnTokenUsage(events, runId, observationPaused),
    }
    const finalSnapshot = {
      version: 1 as const, runId, userMessageId, updatedAt: turn.endedAt!, revision: 0,
      state: { timeline: result.timeline, streamingBlocks: [] },
      messages: result.agentMessages, lastUsedModelId: result.lastUsedModelId,
    }
    await checkpoint.saveContext(result.agentMessages, result.lastUsedModelId)
    await checkpoint.close()
    project = await finishConversationRun(projectId, conversationId, finalSnapshot, turn)
    runFinished = true
    desktopCompleted = turn.result === 'normal'
    const status = outcome.result === 'other' || outcome.result === 'timeout' ? 'failed' : outcome.result
    await journal.append(runId, { type: 'run-finished', agentId, status, error: result.error })
    await removeRunSnapshot(checkpointPath).catch((error) => log.warn('conversation.checkpoint.cleanup-failed', error))
    if (!observe) {
      for (const message of snapshotMessages(finalSnapshot)) {
        if (message.content) await captureCodeReadSnapshots(project, conversationId, message.id, message.content)
      }
    }
    recordPerformanceTrace({
      traceId, scope: 'main', phase: 'develop-total', projectId, conversationId,
      durationMs: performance.now() - totalStartedAt,
      data: { result: turn.result, timelineItems: result.timeline.length },
    })
    if (turn.result === 'normal') {
      notificationManager.showNotification({
        type: 'task-complete',
        title: 'Task completed',
        body: conversation.title || 'Development finished',
        projectId,
        conversationId,
      })
    } else if (result.error && turn.result !== 'stopped') {
      notificationManager.showNotification({
        type: 'task-failed',
        title: 'Task failed',
        body: result.error,
        projectId,
        conversationId,
      })
    }
    return { project, writtenFiles: result.writtenFiles, stopped: result.stopped, error: result.error, observationPaused }
  } catch (error) {
    // A notification failure after persistence must not rewrite a completed run.
    if (!runFinished) {
      const message = error instanceof Error && error.message ? error.message : 'Development failed'
      if (runStarted) {
        await journal.append(runId, { type: 'run-finished', agentId, status: signal?.aborted ? 'stopped' : 'failed', error: message })
          .catch((journalError) => log.error('task-run.finish.write-failed', journalError))
      }
      try {
        await checkpoint.close().catch((checkpointError) => log.error('conversation.checkpoint.failed', checkpointError))
        project = await finishConversationRun(projectId, conversationId, checkpoint.current(), {
          runId, taskId, continuedFromRunId, startedAt, endedAt: Date.now(),
          ...turnOutcome(signal?.aborted, message),
          tokenUsage: turnTokenUsage(journal.all(), runId),
        }, true)
        onProjectUpdated?.(project)
      } catch (persistError) {
        log.error('task-run.turn.write-failed', persistError)
      }
    }
    throw error
  } finally {
    if (useDesktop) {
      signal?.removeEventListener('abort', stopOverlay)
      computerUseOverlay.finish(runId, desktopCompleted)
    }
    kernel.finish(agentId, 'failed')
  }
}

async function processBridgeMessage(message: import('../shared/bridge').HandoverUserMessage): Promise<boolean> {
  if (modelConfigurationSaving || getConversationState(message.projectId, message.conversationId) !== 'idle') return false
  const key = conversationKey(message.projectId, message.conversationId)
  if (controlActive(key) || observer.active(key)) return false
  const controller = new AbortController()
  const publishProject = (project: Project): void => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('project:updated', projectForRenderer(project))
    // 使用内存快照同步 Bridge，不等待本轮消息的磁盘持久化；同步失败也不能阻塞模型请求。
    void bridgeHandover.sync(getProjectsLive)
      .catch((error) => log.warn('bridge.sync.failed', error))
  }
  conversationControllers.set(key, controller)
  setConversationState(message.projectId, message.conversationId, 'running')
  try {
    // developProject 在写入用户消息后立即调用 publishProject；模型完成后再发布含回复的完整快照。
    const result = await developProject(
      message.projectId,
      message.conversationId,
      message.content,
      [],
      [],
      undefined,
      controller.signal,
      Date.now(),
      publishProject,
    )
    if (result.project) await publishProject(result.project)
    if (result.error || result.stopped) {
      log.warn('bridge.event.development.incomplete', { projectId: message.projectId, conversationId: message.conversationId, error: result.error, stopped: result.stopped })
    }
    // 事件只应被处理一次；否则同步失败或模型报错会导致重复消费并重复写入用户消息。
    return true
  } finally {
    if (conversationControllers.get(key) === controller) conversationControllers.delete(key)
    setConversationState(message.projectId, message.conversationId, 'idle')
  }
}

async function pollBridge(): Promise<void> {
  if (bridgePollInFlight) return
  bridgePollInFlight = true
  try { await bridgeHandover.processEvents(processBridgeMessage) }
  catch (error) { log.warn('bridge.poll.failed', error) }
  finally { bridgePollInFlight = false }
}
function loadRenderer(window: BrowserWindow, query?: Record<string, string>): void {
  if (process.env.ELECTRON_RENDERER_URL) {
    const url = new URL(process.env.ELECTRON_RENDERER_URL)
    for (const [name, value] of Object.entries(query ?? {})) url.searchParams.set(name, value)
    void window.loadURL(url.toString())
  } else {
    void window.loadFile(join(__dirname, '../renderer/index.html'), query ? { query } : undefined)
  }
}

function createMainWindow(): void {
  const window = new BrowserWindow({
    width: 1200,
    height: 760,
    minWidth: 900,
    minHeight: 600,
    title: 'Codey',
    icon: getAppIconPath(),
    autoHideMenuBar: true,
    backgroundColor: '#f7f7f5',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: join(__dirname, '../preload/index.js'),
    },
  })
  registerExternalLinkNavigation(window.webContents)
  mainWindow = window
  const revokeWindowAccess = (): void => {
    observer.revoke()
    practice.detach()
    preflight.detach()
    externalEditor.detach()
    computerUse.detach()
  }
  window.on('blur', () => practice.interrupt())
  window.webContents.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
    if (mainFrame && !inPlace) revokeWindowAccess()
  })
  window.webContents.on('render-process-gone', revokeWindowAccess)
  notificationManager.setMainWindow(window)
  const webContentsId = window.webContents.id
  window.on('closed', () => {
    developmentProgressSubscriptions.delete(webContentsId)
    if (mainWindow === window) {
      revokeWindowAccess()
      computerUseOverlay.dispose()
      mainWindow = null
    }
    for (const debugWindow of contextDebugWindows.values()) debugWindow.close()
    contextDebugWindows.clear()
    closeAllPendingScreenshots()
    closeAllPreviewWindows()
    // A closed window can never answer pending approvals; deny them.
    for (const resolve of pendingCommandApprovals.values()) resolve({ approved: false })
    pendingCommandApprovals.clear()
  })
  loadRenderer(window)
}

function sendScreenshotSource(pending: PendingScreenshot, captureId: string): void {
  if (pending.window.isDestroyed()) return
  const size = pending.image.getSize()
  const source: ScreenshotSource = {
    captureId,
    dataUrl: `data:image/jpeg;base64,${pending.image.toJPEG(85).toString('base64')}`,
    width: size.width,
    height: size.height,
    scaleX: size.width / pending.display.bounds.width,
    scaleY: size.height / pending.display.bounds.height,
  }
  pending.window.webContents.send('screenshot:source', source)
}

function closePendingScreenshot(captureId: string, selection: ScreenshotSelection | null): void {
  const pending = pendingScreenshots.get(captureId)
  if (!pending) return
  pendingScreenshots.delete(captureId)
  pending.restoreWindow()
  pending.resolve(selection)
  if (!pending.window.isDestroyed()) pending.window.close()
}

function closeAllPendingScreenshots(): void {
  for (const captureId of [...pendingScreenshots.keys()]) closePendingScreenshot(captureId, null)
}

async function selectScreenshotArea(
  image: NativeImage,
  display: Display,
  restoreWindow: () => void,
): Promise<ScreenshotSelection | null> {
  const captureId = randomUUID()
  const window = new BrowserWindow({
    x: display.bounds.x,
    y: display.bounds.y,
    width: display.bounds.width,
    height: display.bounds.height,
    frame: false,
    resizable: false,
    movable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    autoHideMenuBar: true,
    backgroundColor: '#111111',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: join(__dirname, '../preload/index.js'),
    },
  })
  window.setAlwaysOnTop(true, 'screen-saver')

  return new Promise((resolve) => {
    pendingScreenshots.set(captureId, { window, image, display, restoreWindow, resolve })
    window.once('closed', () => closePendingScreenshot(captureId, null))
    loadRenderer(window, { view: 'screenshot-overlay' })
  })
}

async function initializeContextDebugContext(
  projectId: string,
  conversationId: string,
  project: Project,
  conversation: Conversation,
  appConfig: AppConfig,
): Promise<void> {
  if (getConversationState(projectId, conversationId) !== 'idle') return
  if (hasContextDebugSnapshot(projectId, conversationId)) return

  const modelConfig = resolveConversationModel(appConfig, project, conversation)
  if (!modelConfig) return
  const contextConfig = structuredClone(
    resolveContextManagementConfig(appConfig, project, conversation),
  )
  // Apply formula budgets when autoBudgetEnabled is true
  if (contextConfig.autoBudgetEnabled) {
    const budgets = deriveContextBudgets(modelConfig.modelMaxContext, modelConfig.modelMaxOutputTokens)
    contextConfig.hotTokenBudget = budgets.hotTokenBudget
    contextConfig.warmTokenBudget = budgets.warmTokenBudget
    contextConfig.coldRecallTokenBudget = budgets.coldRecallTokenBudget
    contextConfig.maxInputTokens = budgets.maxInputTokens
  }
  const history = contextConfig.layeredEnabled
    ? await readConversationWorkingSet(
        projectId,
        conversationId,
        contextConfig,
        '',
        [...conversation.agentMessages.filter((message) => message.contextLayer === 'warm'), ...getRememberedWarmMessages(projectId, conversationId)],
        getPromotedHotMessages(projectId, conversationId),
        conversation.agentMessages.filter((message) => message.contextLayer !== 'warm'),
      )
    : await readConversationMessages(projectId, conversationId)
  const initializationRoundId = randomUUID()
  const initializationRoundCount = conversation.agentMessages.filter((message) => message.role === 'user').length
  const enabledSkills = await getInstalledSkillsByIds(resolveSkillSelection(
    appConfig.defaultSkillIds,
    project.skillSelection,
    conversation.skillSelection,
  ))
  const enabledKnowledgeBases = await getKnowledgeBasesByIds(resolveKnowledgeBaseSelection(
    appConfig.defaultKnowledgeBaseIds,
    project.knowledgeBaseSelection,
    conversation.knowledgeBaseSelection,
  ))
  const limits = conversation.agentLimits ?? project.agentLimitsDefault ?? appConfig.agentLimitsGlobal
  const { managed, snapshot } = await buildAgentContext(project, modelConfig, contextConfig, history, appConfig.networkAccessEnabled, {
    allow: appConfig.developerMode && conversation.contextConfigOverride !== null,
    roundId: initializationRoundId,
    roundCount: initializationRoundCount,
  }, enabledSkills, enabledKnowledgeBases, conversation.hotLongTermContent ?? '', parallelAgentTools(limits.modelRequestsPerRound - 1))
  if (!snapshot) throw new Error('Context worker did not return a snapshot')
  rememberInitializedSnapshot(
    projectId,
    conversationId,
    snapshot,
    [...managed.messages, ...managed.warmMessages],
    managed.actions,
  )
}
async function openContextDebugWindow(projectId: string, conversationId: string): Promise<void> {
  const config = await readConfig()
  if (!config.developerMode) throw new Error('Developer mode is disabled')
  const project = await getProject(projectId, conversationId)
  const conversation = project.conversations.find((item) => item.id === conversationId)
  if (!conversation) {
    throw new Error('Conversation not found')
  }
  await prepareContextDebugStorage(projectId, conversationId)
  const key = conversationKey(projectId, conversationId)
  const existing = contextDebugWindows.get(key)
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore()
    existing.focus()
    return
  }
  await initializeContextDebugContext(projectId, conversationId, project, conversation, config)
  const window = new BrowserWindow({
    width: 1320,
    height: 850,
    minWidth: 960,
    minHeight: 600,
    title: 'Codey Context Debugger',
    icon: getAppIconPath(),
    autoHideMenuBar: true,
    backgroundColor: '#f5f5f5',
    parent: undefined,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: join(__dirname, '../preload/index.js'),
    },
  })
  contextDebugWindows.set(key, window)
  window.on('closed', () => contextDebugWindows.delete(key))
  loadRenderer(window, { view: 'context-debug', projectId, conversationId })
}

function openPerformanceTraceWindow(fileName: string): void {
  if (performanceTraceWindow && !performanceTraceWindow.isDestroyed()) {
    if (performanceTraceWindow.isMinimized()) performanceTraceWindow.restore()
    performanceTraceWindow.focus()
    loadRenderer(performanceTraceWindow, { view: 'performance-trace', file: fileName })
    return
  }
  const window = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 860,
    minHeight: 560,
    title: 'Codey Performance Trace',
    icon: getAppIconPath(),
    autoHideMenuBar: true,
    backgroundColor: '#f5f5f5',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: join(__dirname, '../preload/index.js'),
    },
  })
  performanceTraceWindow = window
  window.on('closed', () => {
    if (performanceTraceWindow === window) performanceTraceWindow = null
  })
  loadRenderer(window, { view: 'performance-trace', file: fileName })
}

app.setAppUserModelId('com.codey.desktop')

app.whenReady().then(async () => {
  await recoverModelReferenceUpdate()
  // Electron's default Windows/Linux menu is shown when Alt is pressed, even when autoHideMenuBar is enabled.
  // This app does not expose a native application menu; remove it entirely on platforms with window menu bars.
  if (process.platform !== 'darwin') Menu.setApplicationMenu(null)

  ipcMain.handle('config:get', () => readConfig())
  ipcMain.handle('app:get-version', () => app.getVersion())
  ipcMain.handle('translation:translate', (_, content: string) =>
    translateMessage(content, (url, init) => net.fetch(url, init)))
  ipcMain.handle('updates:check', () => checkForUpdates(app.getVersion()))
  ipcMain.handle('updates:open-latest-release-page', () => shell.openExternal(latestReleasePageUrl))
  ipcMain.handle('performance:get-status', () => getPerformanceTraceStatus())
  ipcMain.handle('analytics:turn', async (_event, projectId: string, conversationId: string, runId: string) => {
    const project = await getProject(projectId, conversationId)
    const conversation = project.conversations.find(item => item.id === conversationId)
    if (!runId || !conversation?.messages.some(message => message.role === 'user' && message.turn?.runId === runId)) return undefined
    const journal = await TaskRunJournal.open(taskRunJournalPath(project.id, conversation.id))
    return turnDiagnostics(journal.all(), runId)
  })
  ipcMain.handle('analytics:usage', (_event, query?: UsageAnalyticsQuery) => getUsageAnalytics(query))
  ipcMain.handle('analytics:performance', (_event, query?: PerformanceAnalyticsQuery) => getPerformanceAnalytics(query))
  ipcMain.handle('performance:list-files', () => listPerformanceTraceFiles())
  ipcMain.handle('performance:read-file', (_event, fileName: string) => readPerformanceTraceFile(fileName))
  ipcMain.handle('performance:open-file', async (_event, fileName: string) => {
    await readPerformanceTraceFile(fileName)
    openPerformanceTraceWindow(fileName)
  })
  ipcMain.handle('performance:set-enabled', async (_event, enabled: boolean) => {
    const config = await readConfig()
    if (!config.developerMode && enabled) throw new Error('Developer mode is disabled')
    const saved = await saveConfig({ ...config, performanceTracingEnabled: enabled })
    setPerformanceTracingEnabled(saved.developerMode && saved.performanceTracingEnabled)
    return getPerformanceTraceStatus()
  })
  ipcMain.handle('performance:export', async () => {
    const status = await getPerformanceTraceStatus()
    if (status.sizeBytes === 0) return null
    const result = await dialog.showSaveDialog({
      defaultPath: 'performance-traces.jsonl',
      filters: [{ name: 'JSONL', extensions: ['jsonl'] }],
    })
    if (result.canceled || !result.filePath) return null
    await exportPerformanceTraces(result.filePath)
    return result.filePath
  })
  ipcMain.handle('performance:reveal', async () => {
    shell.showItemInFolder(getPerformanceTracePath())
  })
  ipcMain.on('performance:record', (_event, event) => recordPerformanceTrace(event))
  ipcMain.handle(
    'development:subscribe',
    (event, projectId: string | null, conversationId: string | null) =>
      subscribeDevelopmentProgress(event.sender, projectId, conversationId),
  )
  ipcMain.handle('command-review:respond', (_event, requestId: string, response: CommandApprovalResponse) => {
    const resolve = pendingCommandApprovals.get(requestId)
    if (!resolve) return false
    pendingCommandApprovals.delete(requestId)
    resolve(response)
    return true
  })
  ipcMain.handle('config:sidebar-sort', (_event, preferences: unknown) => saveSidebarSort(preferences))
  ipcMain.handle('config:save', async (_event, config: AppConfig, replacements?: ModelReferenceReplacements) => {
    ensureAllIdle()
    modelConfigurationSaving = true
    try {
      const saved = await saveModelConfiguration(config, replacements)
      notificationManager.updateSettings(saved.notificationSettings)
      updateKeepAwake(saved)
      setPerformanceTracingEnabled(saved.developerMode && saved.performanceTracingEnabled)
      return saved
    } finally {
      modelConfigurationSaving = false
    }
  })
  ipcMain.handle(
    'mcp:test-stdio-server',
    (_event, config: McpStdioServerConfig, projectRoot?: string) =>
      testMcpStdioServer(config, projectRoot),
  )
  ipcMain.handle('models:fetch-capabilities', (_event, modelName: string) => fetchModelCapabilities(modelName))
  ipcMain.handle('models:test-connectivity', (_event, model: ModelConfig) => testModelConnectivity(model))
  ipcMain.handle('models:test-provider', (_event, provider: { baseUrl: string; apiKey: string }) => testProviderConnectivity(provider))
  ipcMain.handle('models:list-provider-models', (_event, provider: { baseUrl: string; apiKey: string }) => listProviderModels(provider))
  ipcMain.handle('notifications:show', (_event, payload: NotificationOptions) => {
    notificationManager.showNotification(payload)
  })
  ipcMain.handle('notifications:get-settings', () => notificationManager.getSettings())
  ipcMain.handle('notifications:set-settings', async (_event, settings: Partial<NotificationSettings>) => {
    const config = await readConfig()
    const saved = await saveConfig({ ...config, notificationSettings: { ...config.notificationSettings, ...settings } })
    notificationManager.updateSettings(saved.notificationSettings)
  })
  ipcMain.handle('projects:get', () => getProjectsForRenderer())
  registerMessageNavigation({ getMainWindow: () => mainWindow, getEntries: getConversationNavigation, loadRenderer, icon: getAppIconPath() })
  registerParallelAgentsWindow({ getMainWindow: () => mainWindow, loadRenderer, icon: getAppIconPath() })
  registerCodeReadingWindow({
    getMainWindow: () => mainWindow,
    getSnapshot: async ({ projectId, conversationId, messageId, sourceLink }) =>
      getCodeReadSnapshot(await getProject(projectId, conversationId), conversationId, messageId, sourceLink),
    loadRenderer,
    icon: getAppIconPath(),
  })
  ipcMain.handle('conversations:messages', (_event, projectId: string, conversationId: string, before: string | null) => getConversationMessagePage(projectId, conversationId, before))
  ipcMain.handle('skills:list', () => listInstalledSkills())
  ipcMain.handle('skills:preview-github', (_event, url: string) => previewGitHubSkill(url))
  ipcMain.handle('skills:install-preview', async (_event, previewId: string, selectedCandidateIds: string[]) => {
    ensureAllIdle()
    return installSkillPreview(previewId, selectedCandidateIds)
  })
  ipcMain.handle('skills:remove', async (_event, skillId: string) => {
    ensureAllIdle()
    await removeInstalledSkill(skillId)
    const config = await readConfig()
    if (config.defaultSkillIds.includes(skillId)) {
      await saveConfig({ ...config, defaultSkillIds: config.defaultSkillIds.filter((id) => id !== skillId) })
    }
    const projects = await getProjects()
    for (const project of projects) {
      const projectSelection = sanitizeResourceSelection({
        enabledIds: project.skillSelection.enabledIds.filter((id) => id !== skillId),
        disabledIds: project.skillSelection.disabledIds.filter((id) => id !== skillId),
      })
      if (projectSelection.enabledIds.length !== project.skillSelection.enabledIds.length
        || projectSelection.disabledIds.length !== project.skillSelection.disabledIds.length) {
        await setProjectSkillSelection(project.id, projectSelection)
      }
      for (const conversation of project.conversations) {
        const conversationSelection = sanitizeResourceSelection({
          enabledIds: conversation.skillSelection.enabledIds.filter((id) => id !== skillId),
          disabledIds: conversation.skillSelection.disabledIds.filter((id) => id !== skillId),
        })
        if (conversationSelection.enabledIds.length !== conversation.skillSelection.enabledIds.length
          || conversationSelection.disabledIds.length !== conversation.skillSelection.disabledIds.length) {
          await setConversationSkillSelection(project.id, conversation.id, conversationSelection)
        }
      }
    }
  })
  ipcMain.handle('knowledge-bases:list', () => listKnowledgeBases())
  ipcMain.handle('knowledge-bases:choose-directory', async () => {
    const result = await dialog.showOpenDialog({ properties: ['openDirectory'] })
    return result.canceled ? null : result.filePaths[0] ?? null
  })
  ipcMain.handle('knowledge-bases:create', async (_event, input: Parameters<typeof createKnowledgeBase>[0]) => {
    ensureAllIdle()
    return createKnowledgeBase(input)
  })
  ipcMain.handle('knowledge-bases:update', async (_event, id: string, patch: Parameters<typeof updateKnowledgeBase>[1]) => {
    ensureAllIdle()
    return updateKnowledgeBase(id, patch)
  })
  ipcMain.handle('knowledge-bases:refresh', async (_event, id: string) => {
    ensureAllIdle()
    return refreshKnowledgeBase(id)
  })
  ipcMain.handle('knowledge-bases:remove', async (_event, knowledgeBaseId: string) => {
    ensureAllIdle()
    await removeKnowledgeBase(knowledgeBaseId)
    const config = await readConfig()
    if (config.defaultKnowledgeBaseIds.includes(knowledgeBaseId)) {
      await saveConfig({
        ...config,
        defaultKnowledgeBaseIds: config.defaultKnowledgeBaseIds.filter((id) => id !== knowledgeBaseId),
      })
    }
    const projects = await getProjects()
    for (const project of projects) {
      const projectSelection = sanitizeResourceSelection({
        enabledIds: project.knowledgeBaseSelection.enabledIds.filter((id) => id !== knowledgeBaseId),
        disabledIds: project.knowledgeBaseSelection.disabledIds.filter((id) => id !== knowledgeBaseId),
      })
      if (projectSelection.enabledIds.length !== project.knowledgeBaseSelection.enabledIds.length
        || projectSelection.disabledIds.length !== project.knowledgeBaseSelection.disabledIds.length) {
        await setProjectKnowledgeBaseSelection(project.id, projectSelection)
      }
      for (const conversation of project.conversations) {
        const conversationSelection = sanitizeResourceSelection({
          enabledIds: conversation.knowledgeBaseSelection.enabledIds.filter((id) => id !== knowledgeBaseId),
          disabledIds: conversation.knowledgeBaseSelection.disabledIds.filter((id) => id !== knowledgeBaseId),
        })
        if (conversationSelection.enabledIds.length !== conversation.knowledgeBaseSelection.enabledIds.length
          || conversationSelection.disabledIds.length !== conversation.knowledgeBaseSelection.disabledIds.length) {
          await setConversationKnowledgeBaseSelection(project.id, conversation.id, conversationSelection)
        }
      }
    }
  })
  ipcMain.handle('bridge:status', () => bridgeHandover.status())
  ipcMain.handle('bridge:create', async (_event, bridgeUrl: string) => bridgeHandover.createChannel(bridgeUrl))
  ipcMain.handle('bridge:approve', async (_event, channelId: string, requestId: string, devicePublicKey: JsonWebKey) => {
    await bridgeHandover.approve(channelId, requestId, devicePublicKey, await getProjects())
    return bridgeHandover.status()
  })
  ipcMain.handle('bridge:reject', async (_event, channelId: string, requestId: string) => {
    await bridgeHandover.reject(channelId, requestId)
    return bridgeHandover.status()
  })
  ipcMain.handle('bridge:sync', async (_event, channelId?: string) => {
    await bridgeHandover.sync(getProjects, channelId)
    return bridgeHandover.status()
  })
  ipcMain.handle('bridge:refresh', async (_event, channelId: string) => bridgeHandover.refreshEnrollment(channelId))
  ipcMain.handle('bridge:remove', async (_event, channelId: string) => {
    await bridgeHandover.removeChannel(channelId)
    return bridgeHandover.status()
  })
  ipcMain.handle('projects:create', async (_event, name: string) => {
    const config = await readConfig()
    return createProject(name, config.activeModelConfigId).then(projectForRenderer)
  })
  ipcMain.handle('projects:rename', (_event, projectId: string, name: string) => {
    ensureProjectIdle(projectId)
    return renameProject(projectId, name).then(projectForRenderer)
  })
  ipcMain.handle('projects:add-folder', async (_event, projectId: string) => {
    const result = await dialog.showOpenDialog({ properties: ['openDirectory'] })
    if (result.canceled || !result.filePaths[0]) return null
    return addProjectFolder(projectId, result.filePaths[0]).then(projectForRenderer)
  })
  ipcMain.handle('projects:set-model-config', async (_event, projectId: string, modelConfigId: string | null) => {
    ensureAllIdle()
    await validateModelConfigId(modelConfigId)
    ensureProjectIdle(projectId)
    return setProjectModelConfig(projectId, modelConfigId).then(projectForRenderer)
  })
  ipcMain.handle('projects:set-context-config', (_event, projectId: string, contextConfig: ContextManagementConfig | null) => {
    ensureAllIdle()
    return setProjectContextConfig(projectId, contextConfig).then(projectForRenderer)
  })
  ipcMain.handle('projects:set-skill-selection', (_event, projectId: string, selection: ResourceSelectionOverride) => {
    ensureProjectIdle(projectId)
    return setProjectSkillSelection(projectId, validateResourceSelection(selection)).then(projectForRenderer)
  })
  ipcMain.handle('projects:set-knowledge-base-selection', (_event, projectId: string, selection: ResourceSelectionOverride) => {
    ensureProjectIdle(projectId)
    return setProjectKnowledgeBaseSelection(projectId, validateResourceSelection(selection)).then(projectForRenderer)
  })
  ipcMain.handle('projects:set-archived', (_event, projectId: string, archived: boolean) => {
    ensureProjectIdle(projectId)
    return setProjectArchived(projectId, archived).then(projectForRenderer)
  })
  ipcMain.handle('conversations:create', (_event, projectId: string) => createConversation(projectId).then(projectForRenderer))
  ipcMain.handle('conversations:rename', (_event, projectId: string, conversationId: string, title: string) => {
    ensureIdle(projectId, conversationId)
    return renameConversation(projectId, conversationId, title).then(projectForRenderer)
  })
  ipcMain.handle('conversations:set-read-state', (_event, projectId: string, conversationId: string, lastReadMessageId: string | null, lastReadAt: number | null) => {
    return setConversationReadState(projectId, conversationId, lastReadMessageId, lastReadAt).then(projectForRenderer)
  })
  ipcMain.handle('conversations:set-model-config', async (_event, projectId: string, conversationId: string, modelConfigId: string | null) => {
    ensureIdle(projectId, conversationId)
    await validateModelConfigId(modelConfigId)
    ensureIdle(projectId, conversationId)
    return setConversationModelConfig(projectId, conversationId, modelConfigId).then(projectForRenderer)
  })
  ipcMain.handle('conversations:set-context-config', (_event, projectId: string, conversationId: string, contextConfig: ContextManagementConfig | null) => {
    ensureIdle(projectId, conversationId)
    return setConversationContextConfig(projectId, conversationId, contextConfig).then(projectForRenderer)
  })
  ipcMain.handle('conversations:set-skill-selection', (_event, projectId: string, conversationId: string, selection: ResourceSelectionOverride) => {
    ensureIdle(projectId, conversationId)
    return setConversationSkillSelection(projectId, conversationId, validateResourceSelection(selection)).then(projectForRenderer)
  })
  ipcMain.handle('conversations:set-knowledge-base-selection', (_event, projectId: string, conversationId: string, selection: ResourceSelectionOverride) => {
    ensureIdle(projectId, conversationId)
    return setConversationKnowledgeBaseSelection(projectId, conversationId, validateResourceSelection(selection)).then(projectForRenderer)
  })
  ipcMain.handle('conversations:set-agent-limits', (_event, projectId: string, conversationId: string, agentLimits: AgentLimitsConfig | null) => {
    ensureIdle(projectId, conversationId)
    return setConversationAgentLimits(projectId, conversationId, agentLimits).then(projectForRenderer)
  })
  ipcMain.handle('conversations:set-command-execution', async (_event, projectId: string, conversationId: string, commandExecution: CommandExecutionConfig | null) => {
    ensureIdle(projectId, conversationId)
    if (commandExecution?.enabled) {
      await validateCommandExecution(commandExecution)
    }
    ensureIdle(projectId, conversationId)
    return setConversationCommandExecution(projectId, conversationId, commandExecution).then(projectForRenderer)
  })
  ipcMain.handle('projects:set-command-execution-default', async (_event, projectId: string, commandExecution: CommandExecutionConfig | null) => {
    ensureProjectIdle(projectId)
    if (commandExecution?.enabled) {
      await validateCommandExecution(commandExecution)
    }
    ensureProjectIdle(projectId)
    return setProjectCommandExecutionDefault(projectId, commandExecution).then(projectForRenderer)
  })
  ipcMain.handle('projects:set-agent-limits-default', (_event, projectId: string, agentLimits: AgentLimitsConfig | null) => {
    ensureProjectIdle(projectId)
    return setProjectAgentLimitsDefault(projectId, agentLimits).then(projectForRenderer)
  })
  ipcMain.handle('shells:detect', () => detectShells())
  ipcMain.handle('shells:cached', () => getCachedShellDetection())
  ipcMain.handle('shells:pick-bash', async () => {
    const result = await dialog.showOpenDialog({
      properties: ['openFile'],
      filters: [{ name: 'bash executable', extensions: ['exe'] }],
    })
    if (result.canceled || !result.filePaths[0]) return null
    // git-bash.exe is a mintty launcher; translate it to the real bash.exe.
    const translated = translateGitBashLauncher(result.filePaths[0])
    const effective = await fileExists(translated) ? translated : result.filePaths[0]
    setManualBashPath(effective)
    return effective
  })
  ipcMain.handle('shells:list-wsl-distros', () => listUserWslDistros())
  ipcMain.handle('shells:get-wsl2-config', () => getWsl2ManualConfig())
  ipcMain.handle('shells:set-wsl2-config', (_event, config: Wsl2ManualConfig | null) => setWsl2ManualConfig(config))
  ipcMain.handle('prompts:snapshot', () => buildPromptSnapshot())
  ipcMain.handle('tools:help-snapshot', (_event, projectRoot?: string) => buildToolHelpSnapshot(projectRoot))
  ipcMain.handle('conversations:set-archived', (_event, projectId: string, conversationId: string, archived: boolean) => {
    ensureIdle(projectId, conversationId)
    return setConversationArchived(projectId, conversationId, archived).then(projectForRenderer)
  })
  function requireControl(event: Electron.IpcMainInvokeEvent, projectId: string, conversationId: string): string {
    requireMainFrame(event)
    if (process.platform !== 'win32' || observer.authorized || controlActive() || !projectId || !conversationId) {
      throw new Error('Control unavailable')
    }
    ensureIdle(projectId, conversationId)
    return conversationKey(projectId, conversationId)
  }
  function requireComputerUseControl(projectId: string, conversationId: string): string {
    if (process.platform !== 'win32' || observer.authorized || !projectId || !conversationId) {
      throw new ComputerUseTaskError('unavailable')
    }
    if (controlActive() || modelConfigurationSaving || getConversationState(projectId, conversationId) !== 'idle') {
      throw new ComputerUseTaskError('busy')
    }
    return conversationKey(projectId, conversationId)
  }
  async function invokeComputerUse<T>(operation: string, action: () => Promise<T>): Promise<ComputerUseResult<T>> {
    return toComputerUseResult(action, error => log.error('computer-use.operation.failed', { operation, error }))
  }
  ipcMain.handle('preflight:list', (event, projectId: string, conversationId: string, mode: NotepadMode) =>
    preflight.list(requireControl(event, projectId, conversationId), mode))
  ipcMain.handle('preflight:start', (event, projectId: string, conversationId: string, id: string, mode: NotepadMode, text?: string) =>
    preflight.start(requireControl(event, projectId, conversationId), id, mode, text))
  ipcMain.handle('preflight:stop', (event, id: string) => {
    requireMainFrame(event)
    if (typeof id === 'string') preflight.stop(id)
  })
  ipcMain.handle('external-editor:list', (event, projectId: string, conversationId: string) =>
    externalEditor.list(requireControl(event, projectId, conversationId)))
  ipcMain.handle('external-editor:start', (event, projectId: string, conversationId: string, id: string, text: string) =>
    externalEditor.start(requireControl(event, projectId, conversationId), id, text))
  ipcMain.handle('external-editor:stop', (event, id: string) => {
    requireMainFrame(event)
    if (typeof id === 'string') externalEditor.stop(id)
  })
  ipcMain.handle('computer-use:list', (event, projectId: string, conversationId: string) => {
    requireMainFrame(event)
    return invokeComputerUse('list', () => computerUse.list(requireComputerUseControl(projectId, conversationId)))
  })
  ipcMain.handle('computer-use:create', async (event, projectId: string, conversationId: string, folderId: string, relativeDirectory: string, fixture: 'normal' | 'fault') => {
    requireMainFrame(event)
    return invokeComputerUse('create', async () => {
      requireComputerUseControl(projectId, conversationId)
      return computerUse.create(await getProjectLive(projectId, conversationId), conversationId, folderId, relativeDirectory, fixture)
    })
  })
  ipcMain.handle('computer-use:open', (event, projectId: string, conversationId: string, taskId: string) => {
    requireMainFrame(event)
    return invokeComputerUse('open', () => {
      requireComputerUseControl(projectId, conversationId)
      return computerUse.open(projectId, conversationId, taskId)
    })
  })
  ipcMain.handle('computer-use:run', (event, projectId: string, conversationId: string, taskId: string, choiceId: string) => {
    requireMainFrame(event)
    return invokeComputerUse('run', () => {
      requireComputerUseControl(projectId, conversationId)
      return computerUse.runTask(projectId, conversationId, taskId, choiceId)
    })
  })
  ipcMain.handle('computer-use:stop', (event, taskId: string) => {
    requireMainFrame(event)
    if (typeof taskId === 'string') computerUse.stop(taskId)
  })
  ipcMain.handle('practice:authorize', (event, projectId: string, conversationId: string, mode: PracticeMode) => {
    return practice.authorize(requireControl(event, projectId, conversationId), String(event.sender.id), mode)
  })
  ipcMain.handle('practice:ready', (event, id: string) => {
    requireMainFrame(event)
    void practice.ready(id, String(event.sender.id))
  })
  ipcMain.handle('practice:ack', (event, id: string, sequence: number, verified: boolean) => {
    requireMainFrame(event)
    practice.acknowledge(id, sequence, verified)
  })
  ipcMain.handle('practice:stop', (event, id: string, interrupted: boolean) => {
    requireMainFrame(event)
    practice.stop(id, interrupted ? 'interrupted' : 'stopped')
  })
  ipcMain.handle('practice:detach', (event, id: string) => {
    requireMainFrame(event)
    if (typeof id === 'string') practice.detach(id)
  })
  ipcMain.handle('observation:list', event => {
    requireMainFrame(event)
    return observer.list()
  })
  ipcMain.handle('observation:authorize', (event, projectId: string, conversationId: string, choice: string, replaceId?: string) => {
    requireMainFrame(event)
    if (controlActive() || getConversationState(projectId, conversationId) !== 'idle') throw new Error('Conversation busy')
    return observer.authorize(conversationKey(projectId, conversationId), choice, replaceId)
  })
  ipcMain.handle('observation:revoke', (event, id: string) => {
    requireMainFrame(event)
    if (typeof id === 'string') observer.revoke(id)
  })
  ipcMain.handle('clipboard:screenshot', async (_event, hideWindow: boolean) => {
    if (!mainWindow || mainWindow.isDestroyed()) throw new Error('Main window is unavailable')
    const captured = await captureDisplay(mainWindow, hideWindow)
    try {
      const selection = await selectScreenshotArea(
        captured.image,
        captured.display,
        captured.restoreWindow,
      )
      if (!selection) return null
      const image = cropScreenshot(captured.image, selection, captured.display)
      copyImageToClipboard(image)
      return createImageAttachment(image)
    } finally {
      captured.restoreWindow()
    }
  })
  ipcMain.on('clipboard:screenshot-ready', (event) => {
    const entry = [...pendingScreenshots.entries()]
      .find(([, pending]) => event.sender === pending.window.webContents)
    if (entry) sendScreenshotSource(entry[1], entry[0])
  })
  ipcMain.on('clipboard:screenshot-complete', (event, captureId: string, selection: ScreenshotSelection) => {
    const pending = pendingScreenshots.get(captureId)
    if (!pending || event.sender !== pending.window.webContents) return
    closePendingScreenshot(captureId, selection)
  })
  ipcMain.on('clipboard:screenshot-cancel', (event, captureId: string) => {
    const pending = pendingScreenshots.get(captureId)
    if (!pending || event.sender !== pending.window.webContents) return
    closePendingScreenshot(captureId, null)
  })

  ipcMain.handle('conversations:runtime-states', () => Object.fromEntries(conversationStates))
  ipcMain.handle('development:send', async (event, projectId: string, conversationId: string, content: string, images: ImageAttachment[] = [], attachments: MediaAttachment[] = [], traceId?: string, continueFromMessageId?: string, observationId?: string, computerUseEnabled = false) => {
    if (modelConfigurationSaving || controlActive(conversationKey(projectId, conversationId)) || getConversationState(projectId, conversationId) !== 'idle') {
      return { writtenFiles: [], error: 'A conversation round or debug operation is already running' }
    }
    const key = conversationKey(projectId, conversationId)
    if (typeof computerUseEnabled !== 'boolean') return { writtenFiles: [], error: 'Invalid Computer Use setting' }
    if (observationId !== undefined || observer.active(key) || computerUseEnabled) requireMainFrame(event)
    const binding = observationId ? observer.bind(key, observationId) : undefined
    if ((observationId !== undefined || observer.active(key)) && !binding) {
      return { writtenFiles: [], error: '请重新授权观察窗口 / Window authorization required' }
    }
    const controller = new AbortController()
    const signal = binding ? AbortSignal.any([controller.signal, binding.signal]) : controller.signal
    const observe: Observe | undefined = binding && (async turn => {
      try {
        const result = await binding.read(turn)
        if (!event.sender.isDestroyed()) event.sender.send('observation:status', {
          id: observationId, unavailable: false, title: result.title, hasControls: Boolean(result.controls), capturedAt: Date.now(),
        })
        return result
      } catch (error) {
        turn.throwIfAborted()
        binding.signal.throwIfAborted()
        if (!(error instanceof ObservationUnavailableError)) throw error
        if (!event.sender.isDestroyed()) event.sender.send('observation:status', { id: observationId, unavailable: true })
        throw error
      }
    })
    const startedAt = Date.now()
    conversationControllers.set(key, controller)
    publishDevelopmentProgress(event.sender, projectId, conversationId, { type: 'reset' })
    setConversationState(projectId, conversationId, 'running')
    try {
      const result = await developProject(projectId, conversationId, content, images, attachments, (update) => {
        publishDevelopmentProgress(event.sender, projectId, conversationId, update)
      }, signal, startedAt, (project) => {
        if (!event.sender.isDestroyed()) event.sender.send('project:updated', projectForRenderer(project))
      }, traceId, continueFromMessageId, observe, computerUseEnabled)
      if (!result.error && !result.stopped && !result.observationPaused) {
        void bridgeHandover.sync(getProjects).catch((error) => log.warn('bridge.sync.failed', error))
      }
      return { ...result, project: result.project ? projectForRenderer(result.project) : undefined }
    } finally {
      developmentProgressStates.delete(key)
      if (conversationControllers.get(key) === controller) {
        conversationControllers.delete(key)
      }
      setConversationState(projectId, conversationId, 'idle')
    }
  })
  ipcMain.handle('development:stop', (_event, projectId: string, conversationId: string) => {
    const controller = conversationControllers.get(conversationKey(projectId, conversationId))
    if (!controller) return false
    log.debug('conversation.stop.requested', { projectId, conversationId })
    controller.abort()
    return true
  })
  ipcMain.handle('frontend:open-preview', (_event, projectId: string, conversationId: string, serverId: string) => {
    const server = getFrontendServer(projectId, conversationId, serverId)
    if (server.status === 'starting') return { status: 'starting' as const }
    if (server.status === 'failed') return { status: 'failed' as const }
    if (server.status === 'stopped') return { status: 'stopped' as const }
    if (!server.previewUrl) return { status: 'starting' as const }
    openPreviewWindow(server.serverId, server.previewUrl)
    return { status: 'opened' as const }
  })

  ipcMain.handle('context-debug:open', (_event, projectId: string, conversationId: string) =>
    openContextDebugWindow(projectId, conversationId))
  ipcMain.handle('context-debug:overview', (_event, projectId: string, conversationId: string) =>
    getContextDebugOverview(projectId, conversationId, getConversationState(projectId, conversationId)))
  ipcMain.handle('context-debug:revision', (_event, projectId: string, conversationId: string) =>
    getContextDebugRevision(projectId, conversationId, getConversationState(projectId, conversationId)))
  ipcMain.handle('context-debug:read-cold', (_event, projectId: string, conversationId: string, messageId: string) =>
    readColdContextMessage(projectId, conversationId, messageId))
  ipcMain.handle('context-debug:read-layer', (_event, projectId: string, conversationId: string, messageId: string) =>
    readContextSnapshotMessage(projectId, conversationId, messageId))
  ipcMain.handle('context-debug:search', (_event, projectId: string, conversationId: string, query: string) =>
    runDebugOperation(projectId, conversationId, () => searchColdContext(projectId, conversationId, query)))
  ipcMain.handle('context-debug:promote', (_event, projectId: string, conversationId: string, messageId: string) =>
    runDebugOperation(projectId, conversationId, () => promoteContext(projectId, conversationId, messageId)))
  ipcMain.handle('context-debug:set-pin', (_event, projectId: string, conversationId: string, messageId: string, pinnedToHot: boolean) =>
    runDebugOperation(projectId, conversationId, () => setContextPin(projectId, conversationId, messageId, pinnedToHot)))
  ipcMain.handle('context-debug:demote', (_event, projectId: string, conversationId: string, messageId?: string) =>
    runDebugOperation(projectId, conversationId, () => demoteContext(projectId, conversationId, messageId)))
  ipcMain.handle('context-debug:unpin-lowest', (_event, projectId: string, conversationId: string) =>
    runDebugOperation(projectId, conversationId, () => unpinLowestPriorityContext(projectId, conversationId)))
  ipcMain.handle('context-debug:simulate', (_event, projectId: string, conversationId: string, requestTokens: number) =>
    runDebugOperation(projectId, conversationId, () => simulateTokenLimit(projectId, conversationId, requestTokens)))

  void readConfig()
    .then((config) => {
      notificationManager.updateSettings(config.notificationSettings)
      updateKeepAwake(config)
      setPerformanceTracingEnabled(config.developerMode && config.performanceTracingEnabled)
    })
    .catch((error) => log.warn('power.keep-awake.config.failed', error))

  void pollBridge()
  setInterval(() => void pollBridge(), 4_000)
  createMainWindow()
  app.on('activate', () => {
    if (!mainWindow) createMainWindow()
  })
})

let frontendShutdownStarted = false
app.on('will-quit', (event) => {
  if (frontendShutdownStarted) return
  frontendShutdownStarted = true
  practice.interrupt()
  preflight.detach()
  event.preventDefault()
  closeAllPendingScreenshots()
  closeAllPreviewWindows()
  if (performanceTraceWindow && !performanceTraceWindow.isDestroyed()) performanceTraceWindow.close()
  performanceTraceWindow = null
  void stopAllFrontendServers().then(() => flushPerformanceTraces()).finally(() => app.quit())
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
