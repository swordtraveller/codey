import { beforeEach, describe, expect, it, vi } from 'vitest'

const disk = vi.hoisted(() => ({ content: '{}' }))
vi.mock('electron', () => ({ app: { getPath: () => '.' }, safeStorage: { isEncryptionAvailable: () => false } }))
vi.mock('node:fs/promises', () => ({
  readFile: vi.fn(async () => disk.content),
  writeFile: vi.fn(async (_path: string, content: string) => { disk.content = content }),
}))
import { readConfig, saveConfig } from '../src/main/config'
import { defaultAppConfig, defaultModelDefinition } from '../src/shared/types'
import { isValidAgentProfiles } from '../src/shared/agent-profile'

beforeEach(() => { disk.content = '{}' })

describe('custom Agent profiles', () => {
  const profile = { id: 'source-reviewer', name: 'Source reviewer', instructions: 'Cite paths and distinguish evidence from inference.', tools: ['file_read'], mode: 'read-only' as const }

  it('defaults old configurations to an empty profile list and round-trips saved profiles and model bindings', async () => {
    expect((await readConfig()).agentProfiles).toEqual([])
    const boundProfile = { ...profile, modelTargetId: 'model-link' }
    const saved = await saveConfig({ ...defaultAppConfig,
      providers: [{ id: 'provider', name: 'Provider', baseUrl: 'https://example.invalid/v1', apiKey: 'test' }],
      modelDefinitions: [{ ...defaultModelDefinition, id: 'definition', modelName: 'model' }],
      models: [{ id: 'model-link', name: 'Model', providerId: 'provider', definitionId: 'definition' }], activeModelConfigId: 'model-link',
      agentProfiles: [boundProfile],
    })
    expect(saved.agentProfiles).toEqual([boundProfile])
    expect((await readConfig()).agentProfiles).toEqual([boundProfile])
  })

  it('keeps pre-layer single-model settings compatible when migrating to profile-aware config', async () => {
    disk.content = JSON.stringify({
      id: 'legacy-model-link', name: 'Legacy model', baseUrl: 'https://legacy.example/v1',
      apiKey: 'legacy-key', modelName: 'legacy-model',
    })

    const config = await readConfig()
    expect(config.agentProfiles).toEqual([])
    expect(config.models).toHaveLength(1)
    expect(config.models[0].id).toBe('legacy-model-link')
    expect(config.modelDefinitions[0].modelName).toBe('legacy-model')
    expect(JSON.parse(disk.content).agentProfiles).toEqual([])
  })

  it('migrates missing profile settings in an otherwise current config', async () => {
    const stored = { ...defaultAppConfig } as Record<string, unknown>
    delete stored.agentProfiles
    disk.content = JSON.stringify(stored)

    expect((await readConfig()).agentProfiles).toEqual([])
    expect(JSON.parse(disk.content).agentProfiles).toEqual([])
  })

  it('persists profile defaults for model-free legacy settings', async () => {
    disk.content = JSON.stringify({ language: 'en' })

    expect((await readConfig()).agentProfiles).toEqual([])
    expect(JSON.parse(disk.content)).toMatchObject({ language: 'en', agentProfiles: [] })
  })

  it('preserves profiles while clearing bindings to deleted model targets', async () => {
    const stored = {
      ...defaultAppConfig,
      providers: [{ id: 'provider', name: 'Provider', baseUrl: 'https://example.invalid/v1', apiKey: 'test' }],
      modelDefinitions: [{ ...defaultModelDefinition, id: 'definition', modelName: 'model' }],
      models: [{ id: 'model-link', name: 'Model', providerId: 'provider', definitionId: 'definition' }],
      activeModelConfigId: 'model-link',
      agentProfiles: [{ ...profile, modelTargetId: 'deleted-model-link' }],
    }
    disk.content = JSON.stringify(stored)

    expect((await readConfig()).agentProfiles).toEqual([profile])
    expect(JSON.parse(disk.content).agentProfiles).toEqual([profile])
  })

  it('drops malformed saved profiles without blocking config loading', async () => {
    disk.content = JSON.stringify({ ...defaultAppConfig, agentProfiles: [{ ...profile, tools: ['command_run'] }] })

    expect((await readConfig()).agentProfiles).toEqual([])
    expect(JSON.parse(disk.content).agentProfiles).toEqual([])
  })

  it('rejects duplicate, over-limit, malformed and mode-escalating profiles', () => {
    expect(isValidAgentProfiles([profile, { ...profile, id: 'other' }])).toBe(false)
    expect(isValidAgentProfiles(Array.from({ length: 17 }, (_, index) => ({ ...profile, id: `role-${index}`, name: `Role ${index}` })))).toBe(false)
    expect(isValidAgentProfiles([{ ...profile, mode: 'isolated', tools: ['parallel_agents'] }])).toBe(false)
    expect(isValidAgentProfiles([{ ...profile, tools: ['command_run'] }])).toBe(false)
    expect(isValidAgentProfiles([{ ...profile, modelTargetId: '   ' }])).toBe(false)
  })
})