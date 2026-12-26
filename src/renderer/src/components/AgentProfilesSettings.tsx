import { useTranslation } from 'react-i18next'
import type { SavedAgentProfile } from '../../../shared/agent-profile'
import { isolatedWriteTools, maxAgentProfiles, readTools } from '../../../shared/agent-profile'
import { Button, Checkbox, Field, Input, Select } from '@fluentui/react-components'

type Props = {
  profiles: SavedAgentProfile[]
  modelTargets: Array<{ id: string; label: string }>
  disabled: boolean
  onChange: (profiles: SavedAgentProfile[]) => void
}
let nextProfile = 1
function createProfile(): SavedAgentProfile {
  return { id: globalThis.crypto?.randomUUID?.() ?? ('agent-profile-' + Date.now() + '-' + nextProfile++), name: '', instructions: '', tools: [...readTools], mode: 'read-only' }
}
export function AgentProfilesSettings({ profiles, modelTargets, disabled, onChange }: Props): React.JSX.Element {
  const { t } = useTranslation()
  const update = (id: string, patch: Partial<SavedAgentProfile>) => onChange(profiles.map(profile => profile.id === id ? { ...profile, ...patch } : profile))
  return <>
    <p>{t('agentProfilesHint')}</p>
    {profiles.map(profile => {
      const allowed: readonly string[] = profile.mode === 'isolated' ? isolatedWriteTools : [...readTools, 'parallel_agents']
      return <section className="agent-profile-editor" key={profile.id}>
        <div className="agent-profile-heading"><h3>{profile.name || t('agentProfileNew')}</h3><Button size="small" disabled={disabled} onClick={() => onChange(profiles.filter(item => item.id !== profile.id))}>{t('remove')}</Button></div>
        <Field label={t('agentProfileName')}><Input maxLength={100} value={profile.name} disabled={disabled} onChange={(_, data) => update(profile.id, { name: data.value })} /></Field>
        <Field label={t('agentProfileInstructions')} hint={t('agentProfileInstructionsHint')}><textarea maxLength={4000} rows={4} disabled={disabled} value={profile.instructions} onChange={event => update(profile.id, { instructions: event.currentTarget.value })} /></Field>
        <Field label={t('agentProfileMode')}><Select value={profile.mode} disabled={disabled} onChange={(_, data) => {
          const mode = data.value as SavedAgentProfile['mode']
          const nextAllowed: readonly string[] = mode === 'isolated' ? isolatedWriteTools : [...readTools, 'parallel_agents']
          update(profile.id, { mode, tools: profile.tools.filter(tool => nextAllowed.includes(tool)) })
        }}><option value="read-only">{t('agentProfileReadOnly')}</option><option value="isolated">{t('agentProfileIsolated')}</option></Select></Field>
        <Field label={t('agentProfileModel')} hint={t('agentProfileModelHint')}><Select value={profile.modelTargetId ?? ''} disabled={disabled} onChange={(_, data) => update(profile.id, { modelTargetId: data.value || undefined })}>
          <option value="">{t('agentProfileFollowSessionModel')}</option>{modelTargets.map(target => <option key={target.id} value={target.id}>{target.label}</option>)}
        </Select></Field>
        <Field label={t('agentProfileTools')}><div className="agent-profile-tools">{allowed.map(tool => <Checkbox key={tool} label={tool} checked={profile.tools.includes(tool)} disabled={disabled} onChange={(_, data) => update(profile.id, { tools: data.checked ? [...profile.tools, tool] : profile.tools.filter(item => item !== tool) })} />)}</div></Field>
      </section>
    })}
    <Button disabled={disabled || profiles.length >= maxAgentProfiles} onClick={() => onChange([...profiles, createProfile()])}>{t('agentProfileAdd')}</Button>
    {profiles.length >= maxAgentProfiles && <p>{t('agentProfileLimit', { count: maxAgentProfiles })}</p>}
  </>
}
