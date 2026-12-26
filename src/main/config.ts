import { isValidAgentProfiles } from '../shared/agent-profile'
import { resolveModelTarget } from '../shared/model-targets'
import { normalizeSidebarSort } from '../shared/list-sorting'
import { randomUUID } from 'node:crypto'
import { app, safeStorage } from 'electron'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  defaultAgentLimitsConfig,
  defaultAppConfig,
  defaultNotificationSettings,
  type NotificationSettings,
  type AgentLimitsConfig,
  type AppConfig,
  type AppLanguage,
  type CommandExecutionConfig,
  type CommandReviewConfig,
  type ContextManagementConfig,
  type ModelConfig,
  type ModelDefinition,
  type ModelGroupConfig,
  type ModelLink,
  type McpStdioServerConfig,
  type ProviderConfig,
} from '../shared/types'
import { modelGroupDefaultRetries, modelGroupMaxRetries, modelGroupMinRetries } from '../shared/types'
import { normalizeAgentLimitsConfig, isValidAgentLimitsConfig } from './agent-limits'
import {
  isValidCommandExecutionConfig,
  isValidCommandReviewConfig,
  normalizeCommandExecutionConfig,
  normalizeCommandReviewConfig,
} from './command-execution-config'
import { isValidContextManagementConfig, normalizeContextManagementConfig } from './context-config'

type LegacyStoredModel = Partial<ModelConfig> & {
  encrypted?: boolean
  safeOutputMargin?: number
  recentKeepRounds?: number
}

type StoredProvider = Partial<ProviderConfig> & { encrypted?: boolean }

type StoredAppConfig = {
  /** Legacy flat model list; migrated into the four-layer structure on read. */
  modelConfigs?: LegacyStoredModel[]
  providers?: StoredProvider[]
  modelDefinitions?: Partial<ModelDefinition>[]
  models?: Partial<ModelLink>[]
  modelGroups?: Partial<ModelGroupConfig>[]
  activeModelConfigId?: string | null
  contextManagement?: Partial<ContextManagementConfig> & { safeOutputMargin?: number }
  language?: AppLanguage
  developerMode?: boolean
  keepAwakeEnabled?: boolean
  keepAwakeOnlyWhileWorking?: boolean
  networkAccessEnabled?: boolean
  notificationSettings?: Partial<NotificationSettings>
  sidebarSort?: unknown
  performanceTracingEnabled?: boolean
  commandReview?: Partial<CommandReviewConfig>
  agentProfiles?: unknown
  agentLimits?: Partial<AgentLimitsConfig>
  commandExecutionGlobal?: Partial<CommandExecutionConfig> | null
  defaultSkillIds?: string[]
  defaultKnowledgeBaseIds?: string[]
  mcpServers?: Partial<McpStdioServerConfig>[]
}

type LegacyStoredConfig = LegacyStoredModel & {
  language?: AppLanguage
}

export function getConfigPath(): string {
  return join(app.getPath('userData'), 'model-config.json')
}

function normalizeNotificationSettings(value: Partial<NotificationSettings> | undefined): NotificationSettings {
  const settings = { ...defaultNotificationSettings }
  for (const key of Object.keys(settings) as (keyof NotificationSettings)[]) {
    if (typeof value?.[key] === 'boolean') settings[key] = value[key]
  }
  return settings
}

function isAppLanguage(value: unknown): value is AppLanguage {
  return value === 'system' || value === 'en' || value === 'zh-CN'
}

function normalizeSkillIds(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return [...new Set(value
    .filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '')
    .map((entry) => entry.trim()))]
}

function normalizeMcpServers(value: unknown): McpStdioServerConfig[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const servers: McpStdioServerConfig[] = []
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue
    const raw = entry as Partial<McpStdioServerConfig>
    const command = typeof raw.command === 'string' ? raw.command.trim() : ''
    if (!command) continue
    let id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : randomUUID()
    if (seen.has(id)) id = randomUUID()
    seen.add(id)
    const env = raw.env && typeof raw.env === 'object' && !Array.isArray(raw.env)
      ? Object.fromEntries(Object.entries(raw.env)
          .filter(([key, item]) => key.trim() !== '' && typeof item === 'string')
          .map(([key, item]) => [key.trim(), item]))
      : {}
    servers.push({
      id,
      name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : command,
      enabled: raw.enabled === true,
      command,
      args: Array.isArray(raw.args) ? raw.args.filter((arg): arg is string => typeof arg === 'string') : [],
      env,
      cwdMode: raw.cwdMode === 'custom' ? 'custom' : 'project-root',
      customCwd: typeof raw.customCwd === 'string' && raw.customCwd.trim() ? raw.customCwd.trim() : undefined,
    })
  }
  return servers
}

function isValidMcpServers(servers: McpStdioServerConfig[]): boolean {
  const ids = new Set<string>()
  return servers.every((server) => {
    if (!server.id || ids.has(server.id) || !server.name || !server.command) return false
    ids.add(server.id)
    return server.cwdMode !== 'custom' || Boolean(server.customCwd)
  })
}

function toOptionalTokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.floor(value) : undefined
}

function decryptApiKey(stored: { apiKey?: string; encrypted?: boolean }): string {
  return stored.encrypted
    ? safeStorage.decryptString(Buffer.from(stored.apiKey ?? '', 'base64'))
    : (stored.apiKey ?? '')
}

function readLegacyModel(stored: LegacyStoredModel): ModelConfig {
  const apiKey = decryptApiKey(stored)
  return {
    ...defaultModelConfigShape(),
    id: stored.id?.trim() || randomUUID(),
    name: stored.name?.trim() || stored.modelName?.trim() || 'Model',
    baseUrl: stored.baseUrl ?? '',
    apiKey,
    modelName: stored.modelName ?? '',
    modelMaxContext: stored.modelMaxContext ?? 128_000,
    modelMaxOutputTokens: toOptionalTokenCount(stored.modelMaxOutputTokens),
    supportsImageInput: stored.supportsImageInput === true,
    supportsPdfInput: stored.supportsPdfInput === true,
    supportsVideoInput: stored.supportsVideoInput === true,
    supportsAudioInput: stored.supportsAudioInput === true,
  }
}

function defaultModelConfigShape(): ModelConfig {
  return {
    id: '',
    name: '',
    baseUrl: '',
    apiKey: '',
    modelName: '',
    modelMaxContext: 128_000,
    supportsImageInput: false,
    supportsPdfInput: false,
    supportsVideoInput: false,
    supportsAudioInput: false,
  }
}

/** Splits a legacy flat model config into provider + definition + link. The
 *  link keeps the original id so every stored reference (projects,
 *  conversations, audit models, groups) stays valid. Providers dedupe on the
 *  normalized baseUrl. */
export function migrateLegacyModel(
  legacy: ModelConfig,
  layers: { providers: ProviderConfig[]; modelDefinitions: ModelDefinition[]; models: ModelLink[] },
): void {
  const baseUrl = legacy.baseUrl.trim().replace(/\/+$/, '')
  let provider = layers.providers.find((entry) => entry.baseUrl === baseUrl)
  if (!provider) {
    let host = baseUrl
    try {
      host = new URL(baseUrl).host
    } catch {
      // Keep the raw base URL as the display name when unparseable.
    }
    provider = {
      id: randomUUID(),
      name: host || 'Provider',
      baseUrl,
      apiKey: legacy.apiKey,
    }
    layers.providers.push(provider)
  }
  layers.modelDefinitions.push({
    id: randomUUID(),
    modelName: legacy.modelName,
    modelMaxContext: legacy.modelMaxContext,
    modelMaxOutputTokens: legacy.modelMaxOutputTokens,
    supportsImageInput: legacy.supportsImageInput,
    supportsPdfInput: legacy.supportsPdfInput,
    supportsVideoInput: legacy.supportsVideoInput,
    supportsAudioInput: legacy.supportsAudioInput,
  })
  layers.models.push({
    id: legacy.id,
    name: legacy.name || legacy.modelName,
    providerId: provider.id,
    definitionId: layers.modelDefinitions.at(-1)!.id,
  })
}

export function normalizeProviderConfig(value: Partial<ProviderConfig> | null | undefined): ProviderConfig {
  return {
    id: typeof value?.id === 'string' && value.id.trim() ? value.id.trim() : randomUUID(),
    name: (value?.name ?? '').trim(),
    baseUrl: (value?.baseUrl ?? '').trim().replace(/\/+$/, ''),
    apiKey: (value?.apiKey ?? '').trim(),
  }
}

export function normalizeModelDefinition(value: Partial<ModelDefinition> | null | undefined): ModelDefinition {
  const maxContext = Math.floor(Number(value?.modelMaxContext))
  return {
    id: typeof value?.id === 'string' && value.id.trim() ? value.id.trim() : randomUUID(),
    modelName: (value?.modelName ?? '').trim(),
    modelMaxContext: Number.isFinite(maxContext) && maxContext >= 1_000 ? maxContext : 128_000,
    modelMaxOutputTokens: toOptionalTokenCount(value?.modelMaxOutputTokens),
    supportsImageInput: value?.supportsImageInput === true,
    supportsPdfInput: value?.supportsPdfInput === true,
    supportsVideoInput: value?.supportsVideoInput === true,
    supportsAudioInput: value?.supportsAudioInput === true,
  }
}

export function normalizeModelLink(value: Partial<ModelLink> | null | undefined): ModelLink {
  return {
    id: typeof value?.id === 'string' && value.id.trim() ? value.id.trim() : randomUUID(),
    name: (value?.name ?? '').trim(),
    providerId: (value?.providerId ?? '').trim(),
    definitionId: (value?.definitionId ?? '').trim(),
  }
}

export function normalizeModelGroup(value: Partial<ModelGroupConfig> | null | undefined): ModelGroupConfig {
  const retries = Math.floor(Number(value?.retriesPerModel))
  return {
    id: typeof value?.id === 'string' && value.id.trim() ? value.id.trim() : randomUUID(),
    name: (value?.name ?? '').trim(),
    modelIds: Array.isArray(value?.modelIds)
      ? [...new Set(value.modelIds.filter((id): id is string => typeof id === 'string' && id.trim() !== ''))]
      : [],
    retriesPerModel: Number.isFinite(retries)
      ? Math.min(modelGroupMaxRetries, Math.max(modelGroupMinRetries, retries))
      : modelGroupDefaultRetries,
  }
}

function isValidHttpUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

export function isValidProviderConfig(provider: ProviderConfig): boolean {
  return Boolean(provider.id && provider.name && isValidHttpUrl(provider.baseUrl) && provider.apiKey)
}

export function isValidModelDefinition(definition: ModelDefinition): boolean {
  return Boolean(
    definition.id &&
    definition.modelName &&
    Number.isInteger(definition.modelMaxContext) &&
    definition.modelMaxContext >= 1_000 &&
    (definition.modelMaxOutputTokens === undefined ||
      (Number.isInteger(definition.modelMaxOutputTokens) && definition.modelMaxOutputTokens >= 1)),
  )
}

export function isValidAppConfigLayers(config: Pick<AppConfig, 'providers' | 'modelDefinitions' | 'models' | 'modelGroups' | 'activeModelConfigId'>): boolean {
  const providerIds = new Set(config.providers.map((provider) => provider.id))
  const definitionIds = new Set(config.modelDefinitions.map((definition) => definition.id))
  const modelIds = new Set(config.models.map((model) => model.id))
  if (config.providers.some((provider) => !isValidProviderConfig(provider))) return false
  if (config.modelDefinitions.some((definition) => !isValidModelDefinition(definition))) return false
  if (new Set(config.providers.map((provider) => provider.name.trim().toLowerCase())).size !== config.providers.length) return false
  if (new Set(config.modelDefinitions.map((definition) => definition.modelName.trim().toLowerCase())).size !== config.modelDefinitions.length) return false
  if (providerIds.size !== config.providers.length) return false
  if (definitionIds.size !== config.modelDefinitions.length) return false
  if (modelIds.size !== config.models.length) return false
  if (config.models.some((model) =>
    !model.id || !model.name || !providerIds.has(model.providerId) || !definitionIds.has(model.definitionId))) return false
  if (config.modelGroups.some((group) =>
    !group.id || !group.name ||
    group.modelIds.length === 0 ||
    group.modelIds.some((id) => !modelIds.has(id)) ||
    group.retriesPerModel < modelGroupMinRetries || group.retriesPerModel > modelGroupMaxRetries)) return false
  if (config.modelGroups.length !== new Set(config.modelGroups.map((group) => group.id)).size) return false
  const active = config.activeModelConfigId
  if (active && !modelIds.has(active) && !config.modelGroups.some((group) => group.id === active)) return false
  return true
}

export function serializeConfig(config: AppConfig): string {
  const encrypted = safeStorage.isEncryptionAvailable()
  const stored: StoredAppConfig = {
    ...config,
    modelConfigs: undefined,
    commandReview: config.commandReviewGlobal,
    agentLimits: config.agentLimitsGlobal,
    providers: config.providers.map((provider) => ({
      ...provider,
      apiKey: encrypted
        ? safeStorage.encryptString(provider.apiKey).toString('base64')
        : provider.apiKey,
      encrypted,
    })),
  }
  delete (stored as Record<string, unknown>).modelConfigs
  delete (stored as Record<string, unknown>).commandReviewGlobal
  delete (stored as Record<string, unknown>).agentLimitsGlobal

  return JSON.stringify(stored)
}

async function writeConfig(config: AppConfig): Promise<void> {
  await writeFile(getConfigPath(), serializeConfig(config), 'utf8')
}

function readLayers(stored: StoredAppConfig): {
  providers: ProviderConfig[]
  modelDefinitions: ModelDefinition[]
  models: ModelLink[]
  modelGroups: ModelGroupConfig[]
  migrated: boolean
} {
  const providers = (stored.providers ?? []).map((entry) => normalizeProviderConfig({
    ...entry,
    apiKey: decryptApiKey(entry),
  }))
  const modelDefinitions = (stored.modelDefinitions ?? []).map(normalizeModelDefinition)
  const models = (stored.models ?? []).map(normalizeModelLink)
  const modelGroups = (stored.modelGroups ?? []).map(normalizeModelGroup)
  let migrated = false
  // Legacy flat list: split into the four layers, preserving model ids.
  if (Array.isArray(stored.modelConfigs) && stored.modelConfigs.length > 0) {
    for (const legacyStored of stored.modelConfigs) {
      migrateLegacyModel(readLegacyModel(legacyStored), { providers, modelDefinitions, models })
    }
    migrated = true
  }
  return { providers, modelDefinitions, models, modelGroups, migrated }
}

function repairActiveTarget(layers: { models: ModelLink[]; modelGroups: ModelGroupConfig[] }, active: string | null): string | null {
  if (active === null) return null
  if (active && (layers.models.some((model) => model.id === active) || layers.modelGroups.some((group) => group.id === active))) {
    return active
  }
  return layers.models[0]?.id ?? layers.modelGroups[0]?.id ?? null
}

function readAgentLimitsGlobal(stored: StoredAppConfig): AgentLimitsConfig {
  const normalized = normalizeAgentLimitsConfig(stored.agentLimits)
  return isValidAgentLimitsConfig(normalized)
    ? normalized
    : { ...defaultAgentLimitsConfig }
}

function normalizeStoredAgentProfiles(
  value: unknown,
  targets: { providers: ProviderConfig[]; modelDefinitions: ModelDefinition[]; models: ModelLink[]; modelGroups: ModelGroupConfig[] },
): { profiles: AppConfig['agentProfiles']; needsMigration: boolean } {
  if (!isValidAgentProfiles(value)) return { profiles: [], needsMigration: true }

  let needsMigration = false
  const profiles = value.map((profile) => {
    if (!profile.modelTargetId || resolveModelTarget(targets, profile.modelTargetId)) return profile
    needsMigration = true
    const { modelTargetId: _missingTarget, ...unboundProfile } = profile
    return unboundProfile
  })
  return { profiles, needsMigration }
}

function readCommandExecutionGlobal(stored: StoredAppConfig): CommandExecutionConfig {
  const normalized = { ...normalizeCommandExecutionConfig(stored.commandExecutionGlobal ?? undefined), review: null }
  return isValidCommandExecutionConfig(normalized)
    ? normalized
    : { ...defaultAppConfig.commandExecutionGlobal }
}

export async function readConfig(): Promise<AppConfig> {
  try {
    const stored = JSON.parse(await readFile(getConfigPath(), 'utf8')) as StoredAppConfig & LegacyStoredConfig
    const notificationSettings = normalizeNotificationSettings(stored.notificationSettings)
    const language = isAppLanguage(stored.language) ? stored.language : defaultAppConfig.language
    const keepAwakeEnabled = stored.keepAwakeEnabled === true
    const keepAwakeOnlyWhileWorking = stored.keepAwakeOnlyWhileWorking !== false
    const networkAccessEnabled = stored.networkAccessEnabled === true

    const hasLegacySingleModel = Boolean(stored.baseUrl || stored.apiKey || stored.modelName)
    if (!Array.isArray(stored.modelConfigs) && hasLegacySingleModel) {
      // Pre-list single-model format: migrate it through the legacy path.
      stored.modelConfigs = [stored as LegacyStoredModel]
    }

    if (Array.isArray(stored.modelConfigs) || stored.providers !== undefined || stored.models !== undefined) {
      const layers = readLayers(stored)
      const storedProfiles = normalizeStoredAgentProfiles(stored.agentProfiles, layers)
      const agentProfiles = storedProfiles.profiles
      const contextManagement = normalizeContextManagementConfig(stored.contextManagement)
      const developerMode = stored.developerMode === true
      const commandReviewGlobal = stored.commandReview === undefined
        ? { ...defaultAppConfig.commandReviewGlobal }
        : normalizeCommandReviewConfig(stored.commandReview)
      const agentLimitsGlobal = readAgentLimitsGlobal(stored)
      const commandExecutionGlobal = readCommandExecutionGlobal(stored)
      const activeModelConfigId = repairActiveTarget(layers, stored.activeModelConfigId === undefined ? layers.models[0]?.id ?? null : stored.activeModelConfigId)
      const config: AppConfig = {
        modelConfigs: [],
        providers: layers.providers,
        modelDefinitions: layers.modelDefinitions,
        models: layers.models,
        modelGroups: layers.modelGroups,
        activeModelConfigId,
        contextManagement,
        language,
        developerMode,
        sidebarSort: normalizeSidebarSort(stored.sidebarSort),
        performanceTracingEnabled: developerMode && stored.performanceTracingEnabled === true,
        keepAwakeEnabled,
        keepAwakeOnlyWhileWorking,
        networkAccessEnabled,
        notificationSettings,
        commandReviewGlobal,
        agentProfiles,
        agentLimitsGlobal,
        commandExecutionGlobal,
        defaultSkillIds: normalizeSkillIds(stored.defaultSkillIds),
        defaultKnowledgeBaseIds: normalizeSkillIds(stored.defaultKnowledgeBaseIds),
        mcpServers: normalizeMcpServers(stored.mcpServers),
      }
      const legacyMargin = stored.contextManagement?.safeOutputMargin
      const needsMigration = layers.migrated ||
        stored.activeModelConfigId !== activeModelConfigId ||
        stored.developerMode === undefined ||
        stored.keepAwakeEnabled === undefined ||
        stored.keepAwakeOnlyWhileWorking === undefined ||
        stored.networkAccessEnabled === undefined ||
        stored.performanceTracingEnabled === undefined ||
        stored.commandReview === undefined ||
        stored.agentLimits === undefined ||
        stored.commandExecutionGlobal === undefined ||
        stored.defaultSkillIds === undefined ||
        stored.defaultKnowledgeBaseIds === undefined ||
        stored.mcpServers === undefined ||
        storedProfiles.needsMigration ||
        stored.sidebarSort === undefined ||
        legacyMargin !== undefined ||
        !stored.contextManagement || (stored.modelConfigs ?? []).some((model) =>
          !model.id || !model.name || model.safeOutputMargin !== undefined || model.recentKeepRounds !== undefined
        )
      if (needsMigration) {
        await writeConfig(config)
      }
      return config
    }

    if (!hasLegacySingleModel) {
      const storedProfiles = normalizeStoredAgentProfiles(stored.agentProfiles, {
        providers: [], modelDefinitions: [], models: [], modelGroups: [],
      })
      const config: AppConfig = {
        ...defaultAppConfig,
        contextManagement: normalizeContextManagementConfig(stored.contextManagement),
        language,
        developerMode: stored.developerMode === true,
        sidebarSort: normalizeSidebarSort(stored.sidebarSort),
        performanceTracingEnabled: stored.developerMode === true && stored.performanceTracingEnabled === true,
        keepAwakeEnabled,
        keepAwakeOnlyWhileWorking,
        networkAccessEnabled,
        notificationSettings,
        commandReviewGlobal: stored.commandReview === undefined
          ? { ...defaultAppConfig.commandReviewGlobal }
          : normalizeCommandReviewConfig(stored.commandReview),
        agentProfiles: storedProfiles.profiles,
        agentLimitsGlobal: readAgentLimitsGlobal(stored),
        commandExecutionGlobal: readCommandExecutionGlobal(stored),
        defaultSkillIds: normalizeSkillIds(stored.defaultSkillIds),
        defaultKnowledgeBaseIds: normalizeSkillIds(stored.defaultKnowledgeBaseIds),
        mcpServers: normalizeMcpServers(stored.mcpServers),
      }
      if (storedProfiles.needsMigration) await writeConfig(config)
      return config
    }

    const layers = readLayers({ modelConfigs: [stored as LegacyStoredModel] })
    const storedProfiles = normalizeStoredAgentProfiles(stored.agentProfiles, layers)
    const migrated = {
      modelConfigs: [],
      providers: layers.providers,
      modelDefinitions: layers.modelDefinitions,
      models: layers.models,
      modelGroups: layers.modelGroups,
      activeModelConfigId: repairActiveTarget(layers, stored.activeModelConfigId === undefined ? layers.models[0]?.id ?? null : stored.activeModelConfigId),
      contextManagement: normalizeContextManagementConfig(stored.contextManagement),
      language,
      developerMode: stored.developerMode === true,
      sidebarSort: normalizeSidebarSort(stored.sidebarSort),
      performanceTracingEnabled: stored.developerMode === true && stored.performanceTracingEnabled === true,
      keepAwakeEnabled,
      keepAwakeOnlyWhileWorking,
      networkAccessEnabled,
      notificationSettings,
      commandReviewGlobal: stored.commandReview === undefined
        ? { ...defaultAppConfig.commandReviewGlobal }
        : normalizeCommandReviewConfig(stored.commandReview),
      agentProfiles: storedProfiles.profiles,
      agentLimitsGlobal: readAgentLimitsGlobal(stored),
      commandExecutionGlobal: readCommandExecutionGlobal(stored),
      defaultSkillIds: normalizeSkillIds(stored.defaultSkillIds),
      defaultKnowledgeBaseIds: normalizeSkillIds(stored.defaultKnowledgeBaseIds),
      mcpServers: normalizeMcpServers(stored.mcpServers),
    }
    await writeConfig(migrated)
    return migrated
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ...defaultAppConfig }
    }
    throw new Error('Unable to read model configuration')
  }
}

export function normalizeConfig(config: AppConfig): AppConfig {
  const providers = config.providers.map(normalizeProviderConfig)
  const modelDefinitions = config.modelDefinitions.map(normalizeModelDefinition)
  const models = config.models.map(normalizeModelLink)
  const modelGroups = config.modelGroups.map(normalizeModelGroup)
  const contextManagement = normalizeContextManagementConfig(config.contextManagement)
  const commandReviewGlobal = normalizeCommandReviewConfig(config.commandReviewGlobal)
  const agentProfiles = config.agentProfiles === undefined ? [] : config.agentProfiles
  if (!isValidAgentProfiles(agentProfiles) || agentProfiles.some(profile => profile.modelTargetId &&
    !resolveModelTarget({ providers, modelDefinitions, models, modelGroups }, profile.modelTargetId))) {
    throw new Error('Invalid agent profiles or model binding')
  }
  const agentLimitsGlobal = normalizeAgentLimitsConfig(config.agentLimitsGlobal)
  const commandExecutionGlobal = { ...normalizeCommandExecutionConfig(config.commandExecutionGlobal), review: null }
  const mcpServers = normalizeMcpServers(config.mcpServers)
  const activeModelConfigId = repairActiveTarget(
    { models, modelGroups },
    config.activeModelConfigId === undefined ? models[0]?.id ?? null : config.activeModelConfigId,
  )

  const layersValid = isValidAppConfigLayers({
    providers,
    modelDefinitions,
    models,
    modelGroups,
    activeModelConfigId,
  })
  if (
    !layersValid ||
    providers.length === 0 ||
    !isValidContextManagementConfig(contextManagement) ||
    !isValidCommandReviewConfig(commandReviewGlobal) ||
    !isValidAgentLimitsConfig(agentLimitsGlobal) ||
    !isValidCommandExecutionConfig(commandExecutionGlobal) ||
    !isValidMcpServers(mcpServers)
  ) {
    throw new Error('Enter valid model and context settings')
  }

  const normalized: AppConfig = {
    modelConfigs: [],
    providers,
    modelDefinitions,
    models,
    modelGroups,
    activeModelConfigId,
    contextManagement,
    language: isAppLanguage(config.language) ? config.language : defaultAppConfig.language,
    developerMode: config.developerMode === true,
    keepAwakeEnabled: config.keepAwakeEnabled === true,
    keepAwakeOnlyWhileWorking: config.keepAwakeOnlyWhileWorking !== false,
    networkAccessEnabled: config.networkAccessEnabled === true,
    notificationSettings: normalizeNotificationSettings(config.notificationSettings),
    sidebarSort: normalizeSidebarSort(config.sidebarSort),
    performanceTracingEnabled: config.developerMode === true && config.performanceTracingEnabled === true,
    commandReviewGlobal,
    agentProfiles,
    agentLimitsGlobal,
    commandExecutionGlobal,
    defaultSkillIds: normalizeSkillIds(config.defaultSkillIds),
    defaultKnowledgeBaseIds: normalizeSkillIds(config.defaultKnowledgeBaseIds),
    mcpServers,
  }
  return normalized
}

export async function saveConfig(config: AppConfig): Promise<AppConfig> {
  const normalized = normalizeConfig(config)
  await writeConfig(normalized)
  return normalized
}

/** UI-only preferences are writable even before models are configured or while a task is running. */
export async function saveSidebarSort(value: unknown): Promise<AppConfig['sidebarSort']> {
  const config = await readConfig()
  const sidebarSort = normalizeSidebarSort(value)
  await writeConfig({ ...config, sidebarSort })
  return sidebarSort
}
