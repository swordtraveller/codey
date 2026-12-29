import type { NotepadMode, PreflightProgress } from '../shared/notepad-preflight'
import type { ExternalEditorProgress, ExternalEditorResult } from '../shared/external-editor'
import type { ComputerUseBridge } from '../shared/computer-use-task'
import type { PracticeEvent, PracticeMode } from '../shared/control-practice'
import type { ObservationStatus } from '../shared/observation'
import type { UsageAnalytics, UsageAnalyticsQuery } from '../shared/usage-analytics'
import type { MessageNavigationEntry, MessageNavigationTarget } from '../shared/message-navigation'
import type { CodeReadViewerData } from '../shared/code-reading'
import type { ParallelAgentsViewData, ParallelAgentsViewInput } from '../shared/parallel-agents-view'
import type { PerformanceAnalytics, PerformanceAnalyticsQuery } from '../shared/analytics'
import { contextBridge, ipcRenderer } from 'electron'
import type {
  AgentLimitsConfig,
  AppConfig,
  CommandApprovalRequest,
  CommandApprovalResponse,
  ContextManagementConfig,
  ConversationStateChange,
  ConversationRuntimeState,
  DevelopmentProgress,
  DevelopmentProgressState,
  ImageAttachment,
  MediaAttachment,
  McpServerTestResult,
  McpStdioServerConfig,
  ModelCapabilitiesResult,
  CommandExecutionConfig,
  ModelConfig,
  ModelConnectivityResult,
  PromptSnapshot,
  ToolHelpSnapshot,
  ShellDetectionResult,
  Wsl2ManualConfig,
  Project,
  InstalledSkill,
  KnowledgeBase,
  KnowledgeBaseMode,
  EmbeddingProviderConfig,
  SkillImportPreview,
  ResourceSelectionOverride,
  PerformanceTraceEvent,
  PerformanceTraceFile,
  PerformanceTraceStatus,
  ScreenshotSelection,
  ScreenshotSource,
} from '../shared/types'
import type { BridgeChannelStatus } from '../shared/bridge'
import type { TranslationResult } from '../shared/translation'
import type { UpdateCheckResult } from '../shared/update-check'

contextBridge.exposeInMainWorld(
  'runtime',
  Object.freeze({ electron: process.versions.electron }),
)

contextBridge.exposeInMainWorld(
  'codey',
  Object.freeze({
    getConfig: () => ipcRenderer.invoke('config:get'),
    getAppVersion: (): Promise<string> => ipcRenderer.invoke('app:get-version'),
    translateMessage: (content: string): Promise<TranslationResult> => ipcRenderer.invoke('translation:translate', content),
    checkForUpdates: (): Promise<UpdateCheckResult> => ipcRenderer.invoke('updates:check'),
    openLatestReleasePage: (): Promise<void> => ipcRenderer.invoke('updates:open-latest-release-page'),
    getPerformanceTraceStatus: (): Promise<PerformanceTraceStatus> => ipcRenderer.invoke('performance:get-status'),
    getTurnDiagnostics: (projectId: string, conversationId: string, runId: string) => ipcRenderer.invoke('analytics:turn', projectId, conversationId, runId),
    getUsageAnalytics: (query?: UsageAnalyticsQuery): Promise<UsageAnalytics> => ipcRenderer.invoke('analytics:usage', query),
    getPerformanceAnalytics: (query?: PerformanceAnalyticsQuery): Promise<PerformanceAnalytics> => ipcRenderer.invoke('analytics:performance', query),
    listPerformanceTraceFiles: (): Promise<PerformanceTraceFile[]> => ipcRenderer.invoke('performance:list-files'),
    readPerformanceTraceFile: (fileName: string): Promise<string> => ipcRenderer.invoke('performance:read-file', fileName),
    openPerformanceTraceFile: (fileName: string): Promise<void> => ipcRenderer.invoke('performance:open-file', fileName),
    setPerformanceTracingEnabled: (enabled: boolean): Promise<PerformanceTraceStatus> => ipcRenderer.invoke('performance:set-enabled', enabled),
    exportPerformanceTraces: (): Promise<string | null> => ipcRenderer.invoke('performance:export'),
    revealPerformanceTraces: (): Promise<void> => ipcRenderer.invoke('performance:reveal'),
    recordPerformanceTrace: (event: PerformanceTraceEvent): void => { ipcRenderer.send('performance:record', event) },
    saveConfig: (config: AppConfig, replacements?: Record<string, string | null>) => ipcRenderer.invoke('config:save', config, replacements),
    saveSidebarSort: (preferences: AppConfig['sidebarSort']): Promise<AppConfig['sidebarSort']> => ipcRenderer.invoke('config:sidebar-sort', preferences),
    testMcpServer: (config: McpStdioServerConfig, projectRoot?: string): Promise<McpServerTestResult> =>
      ipcRenderer.invoke('mcp:test-stdio-server', config, projectRoot),
    fetchModelCapabilities: (modelName: string): Promise<ModelCapabilitiesResult> =>
      ipcRenderer.invoke('models:fetch-capabilities', modelName),
    testModelConnectivity: (model: ModelConfig): Promise<ModelConnectivityResult> =>
      ipcRenderer.invoke('models:test-connectivity', model),
    testProviderConnectivity: (provider: { baseUrl: string; apiKey: string }): Promise<ModelConnectivityResult> =>
      ipcRenderer.invoke('models:test-provider', provider),
    listProviderModels: (provider: { baseUrl: string; apiKey: string }): Promise<{ status: 'ok'; models: string[] } | { status: 'error'; detail: string }> =>
      ipcRenderer.invoke('models:list-provider-models', provider),
    openMessageNavigation: (projectId: string, conversationId: string): Promise<void> => ipcRenderer.invoke('message-navigation:open', projectId, conversationId),
    getMessageNavigationEntries: (): Promise<MessageNavigationEntry[]> => ipcRenderer.invoke('message-navigation:entries'),
    selectMessageNavigation: (messageId: string): void => { ipcRenderer.send('message-navigation:select', messageId) },
    onMessageNavigation: (listener: (target: MessageNavigationTarget) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, target: MessageNavigationTarget): void => listener(target)
      ipcRenderer.on('message-navigation:selected', handler)
      return () => ipcRenderer.removeListener('message-navigation:selected', handler)
    },
    openCodeRead: (projectId: string, conversationId: string, messageId: string, sourceLink: string): Promise<void> => ipcRenderer.invoke('code-reading:open', { projectId, conversationId, messageId, sourceLink }),
    getCodeReadData: (): Promise<CodeReadViewerData> => ipcRenderer.invoke('code-reading:data'),
    openParallelAgents: (input: ParallelAgentsViewInput): Promise<void> => ipcRenderer.invoke('parallel-agents:open', input),
    getParallelAgentsData: (revision?: number): Promise<ParallelAgentsViewData | null> => ipcRenderer.invoke('parallel-agents:data', revision),
    getParallelAgentsProgress: (runId: string, id: string, revision?: number): Promise<ParallelAgentsViewData | null> => ipcRenderer.invoke('parallel-agents:progress', runId, id, revision),
    getProjects: () => ipcRenderer.invoke('projects:get'),
    getConversationMessages: (projectId: string, conversationId: string, before: string | null = null) => ipcRenderer.invoke('conversations:messages', projectId, conversationId, before),
    listSkills: (): Promise<InstalledSkill[]> => ipcRenderer.invoke('skills:list'),
    previewGitHubSkill: (url: string): Promise<SkillImportPreview> => ipcRenderer.invoke('skills:preview-github', url),
    installSkillPreview: (previewId: string, selectedCandidateIds: string[]): Promise<InstalledSkill> =>
      ipcRenderer.invoke('skills:install-preview', previewId, selectedCandidateIds),
    removeSkill: (skillId: string): Promise<void> => ipcRenderer.invoke('skills:remove', skillId),
    listKnowledgeBases: (): Promise<KnowledgeBase[]> => ipcRenderer.invoke('knowledge-bases:list'),
    chooseKnowledgeBaseDirectory: (): Promise<string | null> => ipcRenderer.invoke('knowledge-bases:choose-directory'),
    createKnowledgeBase: (input: { name?: string; directoryPath: string; mode: KnowledgeBaseMode; embeddingProvider?: EmbeddingProviderConfig | null }): Promise<KnowledgeBase> =>
      ipcRenderer.invoke('knowledge-bases:create', input),
    updateKnowledgeBase: (id: string, patch: { name?: string; mode?: KnowledgeBaseMode; embeddingProvider?: EmbeddingProviderConfig | null }): Promise<KnowledgeBase> =>
      ipcRenderer.invoke('knowledge-bases:update', id, patch),
    refreshKnowledgeBase: (id: string): Promise<KnowledgeBase> => ipcRenderer.invoke('knowledge-bases:refresh', id),
    removeKnowledgeBase: (id: string): Promise<void> => ipcRenderer.invoke('knowledge-bases:remove', id),
    getBridgeChannels: (): Promise<BridgeChannelStatus[]> => ipcRenderer.invoke('bridge:status'),
    createBridgeChannel: (bridgeUrl: string): Promise<BridgeChannelStatus> => ipcRenderer.invoke('bridge:create', bridgeUrl),
    approveBridgeRequest: (channelId: string, requestId: string, devicePublicKey: JsonWebKey): Promise<BridgeChannelStatus[]> => ipcRenderer.invoke('bridge:approve', channelId, requestId, devicePublicKey),
    rejectBridgeRequest: (channelId: string, requestId: string): Promise<BridgeChannelStatus[]> => ipcRenderer.invoke('bridge:reject', channelId, requestId),
    syncBridge: (channelId?: string): Promise<BridgeChannelStatus[]> => ipcRenderer.invoke('bridge:sync', channelId),
    refreshBridgeEnrollment: (channelId: string): Promise<BridgeChannelStatus> => ipcRenderer.invoke('bridge:refresh', channelId),
    removeBridgeChannel: (channelId: string): Promise<BridgeChannelStatus[]> => ipcRenderer.invoke('bridge:remove', channelId),
    createProject: (name: string) => ipcRenderer.invoke('projects:create', name),
    renameProject: (projectId: string, name: string): Promise<Project> => ipcRenderer.invoke('projects:rename', projectId, name),
    addProjectFolder: (projectId: string) =>
      ipcRenderer.invoke('projects:add-folder', projectId),
    setProjectModelConfig: (projectId: string, modelConfigId: string | null) =>
      ipcRenderer.invoke('projects:set-model-config', projectId, modelConfigId),
    setProjectContextConfig: (
      projectId: string,
      contextConfig: ContextManagementConfig | null,
    ) => ipcRenderer.invoke('projects:set-context-config', projectId, contextConfig),
    setProjectSkillSelection: (projectId: string, selection: ResourceSelectionOverride): Promise<Project> =>
      ipcRenderer.invoke('projects:set-skill-selection', projectId, selection),
    setProjectKnowledgeBaseSelection: (projectId: string, selection: ResourceSelectionOverride): Promise<Project> =>
      ipcRenderer.invoke('projects:set-knowledge-base-selection', projectId, selection),
    setProjectArchived: (projectId: string, archived: boolean) =>
      ipcRenderer.invoke('projects:set-archived', projectId, archived),
    createConversation: (projectId: string) =>
      ipcRenderer.invoke('conversations:create', projectId),
    renameConversation: (projectId: string, conversationId: string, title: string): Promise<Project> => ipcRenderer.invoke(
      'conversations:rename',
      projectId,
      conversationId,
      title,
    ),
    setConversationModelConfig: (
      projectId: string,
      conversationId: string,
      modelConfigId: string | null,
    ) => ipcRenderer.invoke(
      'conversations:set-model-config',
      projectId,
      conversationId,
      modelConfigId,
    ),
    setConversationContextConfig: (
      projectId: string,
      conversationId: string,
      contextConfig: ContextManagementConfig | null,
    ) => ipcRenderer.invoke(
      'conversations:set-context-config',
      projectId,
      conversationId,
      contextConfig,
    ),
    setConversationSkillSelection: (
      projectId: string,
      conversationId: string,
      selection: ResourceSelectionOverride,
    ): Promise<Project> => ipcRenderer.invoke(
      'conversations:set-skill-selection',
      projectId,
      conversationId,
      selection,
    ),
    setConversationKnowledgeBaseSelection: (
      projectId: string,
      conversationId: string,
      selection: ResourceSelectionOverride,
    ): Promise<Project> => ipcRenderer.invoke(
      'conversations:set-knowledge-base-selection',
      projectId,
      conversationId,
      selection,
    ),
    setConversationAgentLimits: (
      projectId: string,
      conversationId: string,
      agentLimits: AgentLimitsConfig | null,
    ) => ipcRenderer.invoke(
      'conversations:set-agent-limits',
      projectId,
      conversationId,
      agentLimits,
    ),
    setConversationCommandExecution: (
      projectId: string,
      conversationId: string,
      commandExecution: CommandExecutionConfig | null,
    ) => ipcRenderer.invoke(
      'conversations:set-command-execution',
      projectId,
      conversationId,
      commandExecution,
    ),
    setProjectCommandExecutionDefault: (
      projectId: string,
      commandExecution: CommandExecutionConfig | null,
    ) => ipcRenderer.invoke(
      'projects:set-command-execution-default',
      projectId,
      commandExecution,
    ),
    setProjectAgentLimitsDefault: (
      projectId: string,
      agentLimits: AgentLimitsConfig | null,
    ) => ipcRenderer.invoke(
      'projects:set-agent-limits-default',
      projectId,
      agentLimits,
    ),
    onCommandReviewRequest: (listener: (request: CommandApprovalRequest) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, request: CommandApprovalRequest) => listener(request)
      ipcRenderer.on('command-review:request', handler)
      return () => ipcRenderer.removeListener('command-review:request', handler)
    },
    respondCommandReview: (requestId: string, response: CommandApprovalResponse) =>
      ipcRenderer.invoke('command-review:respond', requestId, response),
    detectShells: (): Promise<ShellDetectionResult> => ipcRenderer.invoke('shells:detect'),
    getCachedShellDetection: (): Promise<ShellDetectionResult | null> => ipcRenderer.invoke('shells:cached'),
    pickBashExecutable: (): Promise<string | null> => ipcRenderer.invoke('shells:pick-bash'),
    listWslDistros: (): Promise<string[]> => ipcRenderer.invoke('shells:list-wsl-distros'),
    getWsl2ManualConfig: (): Promise<Wsl2ManualConfig | null> => ipcRenderer.invoke('shells:get-wsl2-config'),
    setWsl2ManualConfig: (config: Wsl2ManualConfig | null): Promise<void> => ipcRenderer.invoke('shells:set-wsl2-config', config),
    getPromptSnapshot: (): Promise<PromptSnapshot> => ipcRenderer.invoke('prompts:snapshot'),
    getToolHelpSnapshot: (projectRoot?: string): Promise<ToolHelpSnapshot> => ipcRenderer.invoke('tools:help-snapshot', projectRoot),
    setConversationArchived: (projectId: string, conversationId: string, archived: boolean) =>
      ipcRenderer.invoke('conversations:set-archived', projectId, conversationId, archived),
    setConversationReadState: (projectId: string, conversationId: string, lastReadMessageId: string | null, lastReadAt: number | null) =>
      ipcRenderer.invoke('conversations:set-read-state', projectId, conversationId, lastReadMessageId, lastReadAt),
    develop: (projectId: string, conversationId: string, content: string, images: ImageAttachment[] = [], attachments: MediaAttachment[] = [], traceId?: string, continueFromMessageId?: string, observationId?: string, computerUseEnabled = false) =>
      ipcRenderer.invoke('development:send', projectId, conversationId, content, images, attachments, traceId, continueFromMessageId, observationId, computerUseEnabled),
    listNotepads: (projectId: string, conversationId: string, mode: NotepadMode) => ipcRenderer.invoke('preflight:list', projectId, conversationId, mode),
    startPreflight: (projectId: string, conversationId: string, id: string, mode: NotepadMode, text?: string) => ipcRenderer.invoke('preflight:start', projectId, conversationId, id, mode, text),
    stopPreflight: (id: string) => ipcRenderer.invoke('preflight:stop', id),
    onPreflightProgress: (listener: (id: string, state: PreflightProgress) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, id: string, state: PreflightProgress) => listener(id, state)
      ipcRenderer.on('preflight:progress', handler)
      return () => ipcRenderer.removeListener('preflight:progress', handler)
    },
    listExternalEditorWindows: (projectId: string, conversationId: string) =>
      ipcRenderer.invoke('external-editor:list', projectId, conversationId),
    startExternalEditorInsert: (projectId: string, conversationId: string, id: string, text: string) =>
      ipcRenderer.invoke('external-editor:start', projectId, conversationId, id, text),
    stopExternalEditorInsert: (id: string) => ipcRenderer.invoke('external-editor:stop', id),
    onExternalEditorProgress: (listener: (id: string, state: ExternalEditorProgress) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, id: string, state: ExternalEditorProgress) => listener(id, state)
      ipcRenderer.on('external-editor:progress', handler)
      return () => ipcRenderer.removeListener('external-editor:progress', handler)
    },
    listComputerUseWindows: (projectId: string, conversationId: string) => ipcRenderer.invoke('computer-use:list', projectId, conversationId),
    createComputerUseFixture: (projectId: string, conversationId: string, folderId: string, relativeDirectory: string, fixture: 'normal' | 'fault') =>
      ipcRenderer.invoke('computer-use:create', projectId, conversationId, folderId, relativeDirectory, fixture),
    openComputerUseFixture: (projectId: string, conversationId: string, taskId: string) =>
      ipcRenderer.invoke('computer-use:open', projectId, conversationId, taskId),
    runComputerUseTask: (projectId: string, conversationId: string, taskId: string, choiceId: string) =>
      ipcRenderer.invoke('computer-use:run', projectId, conversationId, taskId, choiceId),
    stopComputerUseTask: (taskId: string) => ipcRenderer.invoke('computer-use:stop', taskId),
    authorizePractice: (projectId: string, conversationId: string, mode: PracticeMode) =>
      ipcRenderer.invoke('practice:authorize', projectId, conversationId, mode),
    readyPractice: (id: string) => ipcRenderer.invoke('practice:ready', id),
    acknowledgePractice: (id: string, sequence: number, verified: boolean) => ipcRenderer.invoke('practice:ack', id, sequence, verified),
    stopPractice: (id: string, interrupted: boolean) => ipcRenderer.invoke('practice:stop', id, interrupted),
    detachPractice: (id: string) => ipcRenderer.invoke('practice:detach', id),
    onPracticeEvent: (listener: (event: PracticeEvent) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, data: PracticeEvent) => listener(data)
      ipcRenderer.on('practice:event', handler)
      return () => ipcRenderer.removeListener('practice:event', handler)
    },
    windowObservationSupported: process.platform === 'win32',
    listObservationWindows: () => ipcRenderer.invoke('observation:list'),
    authorizeObservation: (projectId: string, conversationId: string, choice: string, replaceId?: string) =>
      ipcRenderer.invoke('observation:authorize', projectId, conversationId, choice, replaceId),
    revokeObservation: (id: string) => ipcRenderer.invoke('observation:revoke', id),
    onObservationStatus: (listener: (status: ObservationStatus) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, status: ObservationStatus) => listener(status)
      ipcRenderer.on('observation:status', handler)
      return () => ipcRenderer.removeListener('observation:status', handler)
    },
    screenshot: (hideWindow: boolean) => ipcRenderer.invoke('clipboard:screenshot', hideWindow),
    onScreenshotSource: (listener: (source: ScreenshotSource) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, source: ScreenshotSource) => listener(source)
      ipcRenderer.on('screenshot:source', handler)
      ipcRenderer.send('clipboard:screenshot-ready')
      return () => ipcRenderer.removeListener('screenshot:source', handler)
    },
    completeScreenshotSelection: (captureId: string, selection: ScreenshotSelection) =>
      ipcRenderer.send('clipboard:screenshot-complete', captureId, selection),
    cancelScreenshotSelection: (captureId: string) =>
      ipcRenderer.send('clipboard:screenshot-cancel', captureId),
    stopDevelopment: (projectId: string, conversationId: string) =>
      ipcRenderer.invoke('development:stop', projectId, conversationId),
    subscribeDevelopmentProgress: (
      projectId: string | null,
      conversationId: string | null,
    ): Promise<DevelopmentProgressState> =>
      ipcRenderer.invoke('development:subscribe', projectId, conversationId),
    openFrontendPreview: (projectId: string, conversationId: string, serverId: string) =>
      ipcRenderer.invoke('frontend:open-preview', projectId, conversationId, serverId),
    onDevelopmentProgress: (listener: (progress: DevelopmentProgress) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, progress: DevelopmentProgress) =>
        listener(progress)
      ipcRenderer.on('development:progress', handler)
      return () => ipcRenderer.removeListener('development:progress', handler)
    },
    getConversationRuntimeStates: (): Promise<Record<string, ConversationRuntimeState>> =>
      ipcRenderer.invoke('conversations:runtime-states'),
    onConversationStateChange: (listener: (change: ConversationStateChange) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, change: ConversationStateChange) =>
        listener(change)
      ipcRenderer.on('conversation:state-change', handler)
      return () => ipcRenderer.removeListener('conversation:state-change', handler)
    },
    onProjectUpdated: (listener: (project: Project) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, project: Project) => listener(project)
      ipcRenderer.on('project:updated', handler)
      return () => ipcRenderer.removeListener('project:updated', handler)
    },
    openContextDebug: (projectId: string, conversationId: string) =>
      ipcRenderer.invoke('context-debug:open', projectId, conversationId),
    getContextDebugOverview: (projectId: string, conversationId: string) =>
      ipcRenderer.invoke('context-debug:overview', projectId, conversationId),
    getContextDebugRevision: (projectId: string, conversationId: string) =>
      ipcRenderer.invoke('context-debug:revision', projectId, conversationId),
    readColdMessage: (projectId: string, conversationId: string, messageId: string) =>
      ipcRenderer.invoke('context-debug:read-cold', projectId, conversationId, messageId),
    readContextLayerMessage: (projectId: string, conversationId: string, messageId: string) =>
      ipcRenderer.invoke('context-debug:read-layer', projectId, conversationId, messageId),
    searchColdContext: (projectId: string, conversationId: string, query: string) =>
      ipcRenderer.invoke('context-debug:search', projectId, conversationId, query),
    promoteContext: (projectId: string, conversationId: string, messageId: string) =>
      ipcRenderer.invoke('context-debug:promote', projectId, conversationId, messageId),
    setContextPin: (projectId: string, conversationId: string, messageId: string, pinnedToHot: boolean) =>
      ipcRenderer.invoke('context-debug:set-pin', projectId, conversationId, messageId, pinnedToHot),
    demoteContext: (projectId: string, conversationId: string, messageId?: string) =>
      ipcRenderer.invoke('context-debug:demote', projectId, conversationId, messageId),
    unpinLowestPriorityContext: (projectId: string, conversationId: string) =>
      ipcRenderer.invoke('context-debug:unpin-lowest', projectId, conversationId),
    simulateTokenLimit: (projectId: string, conversationId: string, requestTokens: number) =>
      ipcRenderer.invoke('context-debug:simulate', projectId, conversationId, requestTokens),
    showNotification: (payload: { type: string; title: string; body: string; projectId?: string; conversationId?: string; messageId?: string }) =>
      ipcRenderer.invoke('notifications:show', payload),
    getNotificationSettings: () => ipcRenderer.invoke('notifications:get-settings'),
    setNotificationSettings: (settings: any) => ipcRenderer.invoke('notifications:set-settings', settings),
    onNotificationClicked: (callback: (data: { conversationId?: string; projectId?: string; messageId?: string }) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, data: any) => callback(data)
      ipcRenderer.on('notification:clicked', handler)
      return () => ipcRenderer.removeListener('notification:clicked', handler)
    },
  }),
)
