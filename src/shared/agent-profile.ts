export const readTools = ['directory_list', 'project_tree', 'project_search_text', 'file_read'] as const
export const isolatedWriteTools = [...readTools, 'file_write', 'file_patch'] as const
export const delegatingTools = [...readTools, 'parallel_agents'] as const
export const maxAgentProfiles = 16

/** A task-scoped role. Its capability list can only narrow the parent grant. */
export type AgentProfile = Readonly<{
  id: string
  name: string
  instructions: string
  tools: readonly string[]
}>

export type SavedAgentProfile = AgentProfile & Readonly<{ mode: 'read-only' | 'isolated'; modelTargetId?: string }>

export function snapshotAgentProfile(profile: AgentProfile): AgentProfile {
  return Object.freeze({
    id: profile.id, name: profile.name, instructions: profile.instructions,
    tools: Object.freeze([...profile.tools]),
  })
}

export function isValidSavedAgentProfile(value: unknown): value is SavedAgentProfile {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const profile = value as Record<string, unknown>
  const allowed: readonly string[] = profile.mode === 'isolated' ? isolatedWriteTools : delegatingTools
  if (!Array.isArray(profile.tools)) return false
  return Object.keys(profile).every(key => ['id', 'name', 'instructions', 'tools', 'mode', 'modelTargetId'].includes(key)) &&
    isValidAgentProfile({ id: profile.id, name: profile.name, instructions: profile.instructions, tools: profile.tools }) &&
    (profile.mode === 'read-only' || profile.mode === 'isolated') &&
    profile.tools.every(tool => allowed.includes(tool)) &&
    (profile.modelTargetId === undefined || (typeof profile.modelTargetId === 'string' && profile.modelTargetId.trim().length > 0 && profile.modelTargetId.length <= 100))
}

export function isValidAgentProfiles(value: unknown): value is SavedAgentProfile[] {
  return Array.isArray(value) && value.length <= maxAgentProfiles && value.every(isValidSavedAgentProfile) &&
    new Set(value.map(profile => profile.id)).size === value.length &&
    new Set(value.map(profile => profile.name.trim().toLowerCase())).size === value.length
}

export function isValidAgentProfile(value: unknown): value is AgentProfile {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const profile = value as Record<string, unknown>
  return Object.keys(profile).every(key => ['id', 'name', 'instructions', 'tools'].includes(key)) &&
    typeof profile.id === 'string' && Boolean(profile.id.trim()) && profile.id.length <= 80 &&
    typeof profile.name === 'string' && Boolean(profile.name.trim()) && profile.name.length <= 100 &&
    typeof profile.instructions === 'string' && Boolean(profile.instructions.trim()) && profile.instructions.length <= 4_000 &&
    Array.isArray(profile.tools) && profile.tools.length <= 64 &&
    profile.tools.every(tool => typeof tool === 'string' && Boolean(tool.trim()) && tool.length <= 100) &&
    new Set(profile.tools).size === profile.tools.length
}
