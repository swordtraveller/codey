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

  it('defaults old configurations to an empty profile list and round-trips saved profiles', async () => {
    expect((await readConfig()).agentProfiles).toEqual([])
    const saved = await saveConfig({ ...defaultAppConfig,
      providers: [{ id: 'provider', name: 'Provider', baseUrl: 'https://example.invalid/v1', apiKey: 'test' }],
      modelDefinitions: [{ ...defaultModelDefinition, id: 'definition', modelName: 'model' }],
      models: [{ id: 'model-link', name: 'Model', providerId: 'provider', definitionId: 'definition' }], activeModelConfigId: 'model-link',
      agentProfiles: [profile],
    })
    expect(saved.agentProfiles).toEqual([profile])
    expect((await readConfig()).agentProfiles).toEqual([profile])
  })

  it('rejects duplicate, over-limit, malformed and mode-escalating profiles', () => {
    expect(isValidAgentProfiles([profile, { ...profile, id: 'other' }])).toBe(false)
    expect(isValidAgentProfiles(Array.from({ length: 17 }, (_, index) => ({ ...profile, id: `role-${index}`, name: `Role ${index}` })))).toBe(false)
    expect(isValidAgentProfiles([{ ...profile, mode: 'isolated', tools: ['parallel_agents'] }])).toBe(false)
    expect(isValidAgentProfiles([{ ...profile, tools: ['command_run'] }])).toBe(false)
    expect(isValidAgentProfiles([{ ...profile, modelTargetId: '   ' }])).toBe(false)
  })
})