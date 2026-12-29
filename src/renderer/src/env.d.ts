import type { NotepadMode, PreflightProgress, PreflightResult } from '../../shared/notepad-preflight'
import type { ExternalEditorProgress, ExternalEditorResult } from '../../shared/external-editor'
import type { ComputerUseBridge } from '../../shared/computer-use-task'
import type { PracticeEvent, PracticeMode } from '../../shared/control-practice'
import type { ObservationStatus, WindowChoice } from '../../shared/observation'
import type { UsageAnalytics, UsageAnalyticsQuery } from '../../shared/usage-analytics'
import type { MessageNavigationEntry, MessageNavigationTarget } from '../../shared/message-navigation'
import type { CodeReadViewerData } from '../../shared/code-reading'
import type { ParallelAgentsViewData, ParallelAgentsViewInput } from '../../shared/parallel-agents-view'
import type { PerformanceAnalytics, PerformanceAnalyticsQuery } from '../../shared/analytics'
import type { BridgeChannelStatus } from '../../shared/bridge'
import type { TranslationResult } from '../../shared/translation'
import type { UpdateCheckResult } from '../../shared/update-check'
import type {
  AgentLimitsConfig,
  AppConfig,
  ColdRecallPreview,
  CommandApprovalRequest,
  CommandApprovalResponse,
  ContextDebugMessage,
  ContextDebugOverview,
  ContextManagementConfig,
  ConversationStateChange,
  ConversationRuntimeState,
  ConversationMessagePage,
  DevelopmentProgress,
  DevelopmentProgressState,
  DevelopmentResult,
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
  TokenLimitSimulation,
  NotificationOptions,
  NotificationSettings,
} from '../../shared/types'

interface RuntimeInfo {
  readonly electron: string
}

declare global {
  interface Window {
    readonly runtime?: RuntimeInfo
    readonly codey: {
      getConfig(): Promise<AppConfig>
      getAppVersion(): Promise<string>
      translateMessage(content: string): Promise<TranslationResult>
      checkForUpdates(): Promise<UpdateCheckResult>
      openLatestReleasePage(): Promise<void>
      getPerformanceTraceStatus(): Promise<PerformanceTraceStatus>
      getTurnDiagnostics(projectId: string, conversationId: string, runId: string): Promise<import('../../shared/turn-diagnostics').TurnDiagnostics | undefined>
      getUsageAnalytics(query?: UsageAnalyticsQuery): Promise<UsageAnalytics>
      getPerformanceAnalytics(query?: PerformanceAnalyticsQuery): Promise<PerformanceAnalytics>
      listPerformanceTraceFiles(): Promise<PerformanceTraceFile[]>
      readPerformanceTraceFile(fileName: string): Promise<string>
      openPerformanceTraceFile(fileName: string): Promise<void>
      setPerformanceTracingEnabled(enabled: boolean): Promise<PerformanceTraceStatus>
      exportPerformanceTraces(): Promise<string | null>
      revealPerformanceTraces(): Promise<void>
      recordPerformanceTrace(event: PerformanceTraceEvent): void
      saveConfig(config: AppConfig, replacements?: Record<string, string | null>): Promise<AppConfig>
      saveSidebarSort(preferences: AppConfig['sidebarSort']): Promise<AppConfig['sidebarSort']>
      testMcpServer(config: McpStdioServerConfig, projectRoot?: string): Promise<McpServerTestResult>
      fetchModelCapabilities(modelName: string): Promise<ModelCapabilitiesResult>
      testModelConnectivity(model: ModelConfig): Promise<ModelConnectivityResult>
      testProviderConnectivity(provider: { baseUrl: string; apiKey: string }): Promise<ModelConnectivityResult>
      listProviderModels(provider: { baseUrl: string; apiKey: string }): Promise<{ status: 'ok'; models: string[] } | { status: 'error'; detail: string }>
      openMessageNavigation(projectId: string, conversationId: string): Promise<void>
      getMessageNavigationEntries(): Promise<MessageNavigationEntry[]>
      selectMessageNavigation(messageId: string): void
      onMessageNavigation(listener: (target: MessageNavigationTarget) => void): () => void
      openCodeRead(projectId: string, conversationId: string, messageId: string, sourceLink: string): Promise<void>
      getCodeReadData(): Promise<CodeReadViewerData>
      openParallelAgents(input: ParallelAgentsViewInput): Promise<void>
      getParallelAgentsData(revision?: number): Promise<ParallelAgentsViewData | null>
      getParallelAgentsProgress(runId: string, id: string, revision?: number): Promise<ParallelAgentsViewData | null>
      getProjects(): Promise<Project[]>
      getConversationMessages(projectId: string, conversationId: string, before?: string | null): Promise<ConversationMessagePage>
      listSkills(): Promise<InstalledSkill[]>
      previewGitHubSkill(url: string): Promise<SkillImportPreview>
      installSkillPreview(previewId: string, selectedCandidateIds: string[]): Promise<InstalledSkill>
      removeSkill(skillId: string): Promise<void>
      listKnowledgeBases(): Promise<KnowledgeBase[]>
      chooseKnowledgeBaseDirectory(): Promise<string | null>
      createKnowledgeBase(input: { name?: string; directoryPath: string; mode: KnowledgeBaseMode; embeddingProvider?: EmbeddingProviderConfig | null }): Promise<KnowledgeBase>
      updateKnowledgeBase(id: string, patch: { name?: string; mode?: KnowledgeBaseMode; embeddingProvider?: EmbeddingProviderConfig | null }): Promise<KnowledgeBase>
      refreshKnowledgeBase(id: string): Promise<KnowledgeBase>
      removeKnowledgeBase(id: string): Promise<void>
      getBridgeChannels(): Promise<BridgeChannelStatus[]>
      createBridgeChannel(bridgeUrl: string): Promise<BridgeChannelStatus>
      approveBridgeRequest(channelId: string, requestId: string, devicePublicKey: JsonWebKey): Promise<BridgeChannelStatus[]>
      rejectBridgeRequest(channelId: string, requestId: string): Promise<BridgeChannelStatus[]>
      syncBridge(channelId?: string): Promise<BridgeChannelStatus[]>
      refreshBridgeEnrollment(channelId: string): Promise<BridgeChannelStatus>
      removeBridgeChannel(channelId: string): Promise<BridgeChannelStatus[]>
      createProject(name: string): Promise<Project>
      renameProject(projectId: string, name: string): Promise<Project>
      addProjectFolder(projectId: string): Promise<Project | null>
      setProjectModelConfig(projectId: string, modelConfigId: string | null): Promise<Project>
      setProjectContextConfig(
        projectId: string,
        contextConfig: ContextManagementConfig | null,
      ): Promise<Project>
      setProjectSkillSelection(projectId: string, selection: ResourceSelectionOverride): Promise<Project>
      setProjectKnowledgeBaseSelection(projectId: string, selection: ResourceSelectionOverride): Promise<Project>
      setProjectArchived(projectId: string, archived: boolean): Promise<Project>
      createConversation(projectId: string): Promise<Project>
      renameConversation(projectId: string, conversationId: string, title: string): Promise<Project>
      setConversationModelConfig(
        projectId: string,
        conversationId: string,
        modelConfigId: string | null,
      ): Promise<Project>
      setConversationContextConfig(
        projectId: string,
        conversationId: string,
        contextConfig: ContextManagementConfig | null,
      ): Promise<Project>
      setConversationSkillSelection(
        projectId: string,
        conversationId: string,
        selection: ResourceSelectionOverride,
      ): Promise<Project>
      setConversationKnowledgeBaseSelection(
        projectId: string,
        conversationId: string,
        selection: ResourceSelectionOverride,
      ): Promise<Project>
      setConversationAgentLimits(
        projectId: string,
        conversationId: string,
        agentLimits: AgentLimitsConfig | null,
      ): Promise<Project>
      setConversationCommandExecution(
        projectId: string,
        conversationId: string,
        commandExecution: CommandExecutionConfig | null,
      ): Promise<Project>
      setProjectCommandExecutionDefault(
        projectId: string,
        commandExecution: CommandExecutionConfig | null,
      ): Promise<Project>
      setProjectAgentLimitsDefault(
        projectId: string,
        agentLimits: AgentLimitsConfig | null,
      ): Promise<Project>
      onCommandReviewRequest(listener: (request: CommandApprovalRequest) => void): () => void
      respondCommandReview(requestId: string, response: CommandApprovalResponse): Promise<boolean>
      detectShells(): Promise<ShellDetectionResult>
      getCachedShellDetection(): Promise<ShellDetectionResult | null>
      pickBashExecutable(): Promise<string | null>
      listWslDistros(): Promise<string[]>
      getWsl2ManualConfig(): Promise<Wsl2ManualConfig | null>
      setWsl2ManualConfig(config: Wsl2ManualConfig | null): Promise<void>
      getPromptSnapshot(): Promise<PromptSnapshot>
      getToolHelpSnapshot(projectRoot?: string): Promise<ToolHelpSnapshot>
      setConversationArchived(projectId: string, conversationId: string, archived: boolean): Promise<Project>
      setConversationReadState(projectId: string, conversationId: string, lastReadMessageId: string | null, lastReadAt: number | null): Promise<Project>
      develop(
        projectId: string,
        conversationId: string,
        content: string,
        images?: ImageAttachment[],
        attachments?: MediaAttachment[],
        traceId?: string,
        continueFromMessageId?: string,
        observationId?: string,
        computerUseEnabled?: boolean,
      ): Promise<DevelopmentResult>
      listNotepads(projectId: string, conversationId: string, mode: NotepadMode): Promise<WindowChoice[]>
      startPreflight(projectId: string, conversationId: string, id: string, mode: NotepadMode, text?: string): Promise<PreflightResult>
      stopPreflight(id: string): Promise<void>
      onPreflightProgress(listener: (id: string, state: PreflightProgress) => void): () => void
      listComputerUseWindows: ComputerUseBridge['listComputerUseWindows']
      createComputerUseFixture: ComputerUseBridge['createComputerUseFixture']
      openComputerUseFixture: ComputerUseBridge['openComputerUseFixture']
      runComputerUseTask: ComputerUseBridge['runComputerUseTask']
      stopComputerUseTask: ComputerUseBridge['stopComputerUseTask']
      listExternalEditorWindows(projectId: string, conversationId: string): Promise<WindowChoice[]>
      startExternalEditorInsert(projectId: string, conversationId: string, choiceId: string, text: string): Promise<ExternalEditorResult>
      stopExternalEditorInsert(id: string): Promise<void>
      onExternalEditorProgress(listener: (id: string, state: ExternalEditorProgress) => void): () => void
      authorizePractice(projectId: string, conversationId: string, mode: PracticeMode): Promise<string>
      readyPractice(id: string): Promise<void>
      acknowledgePractice(id: string, sequence: number, verified: boolean): Promise<void>
      stopPractice(id: string, interrupted: boolean): Promise<void>
      detachPractice(id: string): Promise<void>
      onPracticeEvent(listener: (event: PracticeEvent) => void): () => void
      windowObservationSupported: boolean
      listObservationWindows(): Promise<WindowChoice[]>
      authorizeObservation(projectId: string, conversationId: string, choice: string, replaceId?: string): Promise<string>
      revokeObservation(id: string): Promise<void>
      onObservationStatus(listener: (status: ObservationStatus) => void): () => void
      stopDevelopment(projectId: string, conversationId: string): Promise<boolean>
      subscribeDevelopmentProgress(
        projectId: string | null,
        conversationId: string | null,
      ): Promise<DevelopmentProgressState>
      screenshot(hideWindow: boolean): Promise<ImageAttachment | null>
      onScreenshotSource(listener: (source: ScreenshotSource) => void): () => void
      completeScreenshotSelection(captureId: string, selection: ScreenshotSelection): void
      cancelScreenshotSelection(captureId: string): void
      openFrontendPreview(
        projectId: string,
        conversationId: string,
        serverId: string,
      ): Promise<{ status: 'opened' | 'starting' | 'stopped' | 'failed' }>
      onDevelopmentProgress(listener: (progress: DevelopmentProgress) => void): () => void
      getConversationRuntimeStates(): Promise<Record<string, ConversationRuntimeState>>
      onConversationStateChange(listener: (change: ConversationStateChange) => void): () => void
      onProjectUpdated(listener: (project: Project) => void): () => void
      openContextDebug(projectId: string, conversationId: string): Promise<void>
      getContextDebugOverview(projectId: string, conversationId: string): Promise<ContextDebugOverview>
      getContextDebugRevision(projectId: string, conversationId: string): Promise<string>
      readColdMessage(projectId: string, conversationId: string, messageId: string): Promise<ContextDebugMessage>
      readContextLayerMessage(projectId: string, conversationId: string, messageId: string): Promise<ContextDebugMessage>
      searchColdContext(projectId: string, conversationId: string, query: string): Promise<ColdRecallPreview>
      promoteContext(projectId: string, conversationId: string, messageId: string): Promise<void>
      setContextPin(
        projectId: string,
        conversationId: string,
        messageId: string,
        pinnedToHot: boolean,
      ): Promise<void>
      demoteContext(projectId: string, conversationId: string, messageId?: string): Promise<void>
      unpinLowestPriorityContext(projectId: string, conversationId: string): Promise<void>
      simulateTokenLimit(
        projectId: string,
        conversationId: string,
        requestTokens: number,
      ): Promise<TokenLimitSimulation>
      showNotification(payload: NotificationOptions): Promise<void>
      getNotificationSettings(): Promise<NotificationSettings>
      setNotificationSettings(settings: Partial<NotificationSettings>): Promise<void>
      onNotificationClicked(callback: (data: { conversationId?: string; projectId?: string; messageId?: string }) => void): () => void
    }
  }
}

export {}
