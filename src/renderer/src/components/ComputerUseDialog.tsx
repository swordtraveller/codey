import { Button, Dialog, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle } from '@fluentui/react-components'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { Project } from '../../../shared/types'
import type { WindowChoice } from '../../../shared/observation'
import type { ComputerUseEvidence, ComputerUseFixture, ComputerUseRejectionCode, ComputerUseTask } from '../../../shared/computer-use-task'

export function ComputerUseDialog({ projectId, conversationId, project, onClose }: {
  projectId: string
  conversationId: string
  project: Project
  onClose: () => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const [folderId, setFolderId] = useState(project.folders[0]?.id ?? '')
  const [relativeDirectory, setRelativeDirectory] = useState('computer-use-acceptance')
  const [fixture, setFixture] = useState<ComputerUseFixture>('normal')
  const [task, setTask] = useState<ComputerUseTask>()
  const [choices, setChoices] = useState<WindowChoice[]>([])
  const [choiceId, setChoiceId] = useState('')
  const [evidence, setEvidence] = useState<ComputerUseEvidence>()
  const [phase, setPhase] = useState<'idle' | 'creating' | 'opening' | 'listing' | 'running'>('idle')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const busy = phase !== 'idle'

  function showRejection(code: ComputerUseRejectionCode, relativePath?: string): void {
    const message = t(`computerUseError.${code}`, { path: relativePath ?? '' })
    if (code === 'fileExists') {
      setError('')
      setNotice(message)
    } else {
      setNotice('')
      setError(message)
    }
  }

  useEffect(() => {
    void refreshWindows()
    return () => { if (task && phase === 'running') void window.codey.stopComputerUseTask(task.id) }
    // Refresh only when the dialog is opened for this conversation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, conversationId])

  async function refreshWindows(): Promise<void> {
    setPhase('listing'); setError('')
    try {
      const result = await window.codey.listComputerUseWindows(projectId, conversationId)
      if (!result.ok) { showRejection(result.code, result.relativePath); return }
      setChoices(result.value); setChoiceId(current => result.value.some(item => item.id === current) ? current : '')
    } catch { setError(t('computerUseError.system')) }
    finally { setPhase('idle') }
  }

  async function create(): Promise<void> {
    if (!folderId || !relativeDirectory.trim() || busy) return
    setPhase('creating'); setError(''); setNotice(''); setEvidence(undefined)
    try {
      const result = await window.codey.createComputerUseFixture(projectId, conversationId, folderId, relativeDirectory, fixture)
      if (!result.ok) { showRejection(result.code, result.relativePath); return }
      setTask(result.value)
    } catch { setError(t('computerUseError.system')) }
    finally { setPhase('idle') }
  }

  async function open(): Promise<void> {
    if (!task?.created || busy) return
    setPhase('opening'); setError(''); setNotice('')
    try { const result = await window.codey.openComputerUseFixture(projectId, conversationId, task.id)
      if (!result.ok) { showRejection(result.code, result.relativePath); return }
      setTask(result.value)
      setEvidence(undefined)
      await refreshWindows() }
    catch { setError(t('computerUseError.system')) }
    finally { setPhase('idle') }
  }

  async function run(): Promise<void> {
    if (!task?.created || !task.opened || !choiceId || busy || evidence) return
    setPhase('running'); setError(''); setNotice(''); setEvidence(undefined)
    try {
      const result = await window.codey.runComputerUseTask(projectId, conversationId, task.id, choiceId)
      if (!result.ok) { showRejection(result.code, result.relativePath); return }
      setEvidence(result.value)
    }
    catch { setError(t('computerUseError.system')) }
    finally { setPhase('idle') }
  }

  function close(): void {
    if (phase === 'running' && task) void window.codey.stopComputerUseTask(task.id)
    onClose()
  }

  return (
    <Dialog open onOpenChange={(_, data) => { if (!data.open) close() }}>
      <DialogSurface className="computer-use-dialog-surface">
        <DialogBody>
          <DialogTitle>{t('computerUseTitle')}</DialogTitle>
          <DialogContent className="dialog-fields computer-use-dialog">
            <p>{t('computerUseScope')}</p>
            <label>
              <span>{t('computerUseFolder')}</span>
              <select className="observation-select" disabled={busy || !!task?.created} value={folderId} onChange={event => setFolderId(event.target.value)}>
                {project.folders.map(folder => <option key={folder.id} value={folder.id}>{folder.path}</option>)}
              </select>
            </label>
            <label>
              <span>{t('computerUseDirectory')}</span>
              <input className="observation-select" disabled={busy || !!task?.created} value={relativeDirectory}
                onChange={event => setRelativeDirectory(event.target.value)} />
            </label>
            <label>
              <span>{t('computerUseFixture')}</span>
              <select className="observation-select" disabled={busy || !!task?.created} value={fixture}
                onChange={event => setFixture(event.target.value as ComputerUseFixture)}>
                <option value="normal">{t('computerUseNormal')}</option>
                <option value="fault">{t('computerUseFault')}</option>
              </select>
            </label>
            {task && <div className="computer-use-task-summary">
              <strong>{task.created ? t('computerUseCreated') : t('computerUseNotCreated')}</strong>
              <span>{task.relativePath}</span>
              {task.created && <span>{task.opened ? t('computerUseOpened') : t('computerUseNotOpened')}</span>}
            </div>}
            <div className="computer-use-actions">
              <Button appearance="primary" disabled={busy || !!task} onClick={() => void create()}>{t('computerUseCreate')}</Button>
              <Button disabled={busy || !task?.created || task.opened} onClick={() => void open()}>{t('computerUseOpen')}</Button>
              <Button disabled={busy} onClick={() => void refreshWindows()}>{t('computerUseRefresh')}</Button>
            </div>
            <label>
              <span>{t('computerUseTarget')}</span>
              <select className="observation-select" disabled={busy || !task?.opened} value={choiceId} onChange={event => setChoiceId(event.target.value)}>
                <option value="">{t('computerUseSelectTarget')}</option>
                {choices.map(choice => <option key={choice.id} value={choice.id}>{choice.label}</option>)}
              </select>
            </label>
            <Button appearance="primary" disabled={busy || !!evidence || !task?.opened || !choiceId} onClick={() => void run()}>{t('computerUseRun')}</Button>
            {phase !== 'idle' && <strong role="status">{t(`computerUsePhase.${phase}`)}</strong>}
            {notice && <div className="computer-use-notice" role="status">{notice}</div>}
            {error && <div className="computer-use-error" role="alert">{error}</div>}
            {evidence && <section className="computer-use-evidence" aria-label={t('computerUseEvidence')}>
              <h3>{evidence.success ? t('computerUsePassed') : evidence.interruption === 'system' ? t('computerUseSystemFailed') : evidence.interruption === 'stopped' ? t('computerUseStopped') : t('computerUseFailed')}</h3>
              <p>{t('computerUseExpected')}: {evidence.expectedStatus} / {evidence.expectedCount}</p>
              <p>{t('computerUseActual')}: {evidence.actualStatus ?? '—'} / {evidence.actualCount ?? '—'}</p>
              {evidence.reason && <p>{evidence.reason}</p>}
              <div className="computer-use-evidence-images">
                <figure><figcaption>{t('computerUseBefore')}</figcaption><img src={evidence.before.dataUrl} alt={t('computerUseBefore')} /></figure>
                {evidence.after && <figure><figcaption>{t('computerUseAfter')}</figcaption><img src={evidence.after.dataUrl} alt={t('computerUseAfter')} /></figure>}
              </div>
              <ol className="computer-use-events">
                {evidence.events.map(item => <li key={item.id}><b>{t(`computerUseEvent.${item.kind}`)}</b> · {item.message}</li>)}
              </ol>
            </section>}
          </DialogContent>
          <DialogActions><Button onClick={close}>{t('close')}</Button></DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  )
}


