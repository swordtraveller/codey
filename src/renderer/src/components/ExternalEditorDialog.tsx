import { Button, Dialog, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle } from '@fluentui/react-components'
import { useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { externalEditorTextLimit, isSafeExternalEditorText, type ExternalEditorProgress, type ExternalEditorResult } from '../../../shared/external-editor'
import type { WindowChoice } from '../../../shared/observation'

type Phase = 'loading' | 'empty' | 'idle' | 'starting' | 'stopping' | ExternalEditorProgress | ExternalEditorResult

export function ExternalEditorDialog({ projectId, conversationId, onClose }: {
  projectId: string; conversationId: string; onClose: () => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const [choices, setChoices] = useState<WindowChoice[]>([])
  const [selected, setSelected] = useState('')
  const [text, setText] = useState('')
  const [phase, setPhase] = useState<Phase>('loading')
  const run = useRef<{ id: string; stopping: boolean } | undefined>(undefined)
  const validText = isSafeExternalEditorText(text)
  const busy = ['starting', 'waiting', 'checking', 'stopping'].includes(phase)

  async function refresh(): Promise<void> {
    setSelected('')
    setChoices([])
    setPhase('loading')
    try {
      const items = await window.codey.listExternalEditorWindows(projectId, conversationId)
      setChoices(items)
      setPhase(items.length ? 'idle' : 'empty')
    } catch { setPhase('failed') }
  }

  useLayoutEffect(() => {
    const timer = setTimeout(() => void refresh(), 0)
    const unsubscribe = window.codey.onExternalEditorProgress((id, state) => {
      if (run.current?.id === id && !run.current.stopping) setPhase(state)
    })
    return () => {
      clearTimeout(timer)
      unsubscribe()
      if (run.current) void window.codey.stopExternalEditorInsert(run.current.id)
      run.current = undefined
    }
  }, [projectId, conversationId])

  async function start(): Promise<void> {
    if (!selected || !validText || phase !== 'idle' || run.current) return
    run.current = { id: selected, stopping: false }
    setPhase('starting')
    try { setPhase(await window.codey.startExternalEditorInsert(projectId, conversationId, selected, text)) }
    catch { setPhase('uncertain') }
    finally { run.current = undefined }
  }

  function stop(): void {
    if (!run.current || run.current.stopping) return
    run.current.stopping = true
    setPhase('stopping')
    void window.codey.stopExternalEditorInsert(run.current.id)
  }

  return (
    <Dialog open onOpenChange={(_, data) => { if (!data.open) busy ? stop() : onClose() }}>
      <DialogSurface>
        <DialogBody>
          <DialogTitle>{t('externalEditorTitle')}</DialogTitle>
          <DialogContent className="dialog-fields">
            <span>{t('externalEditorScope')}</span>
            <label className="notepad-insert-field">
              <span>{t('externalEditorTextLabel')}</span>
              <textarea className="observation-select" rows={1} maxLength={externalEditorTextLimit} spellCheck={false}
                disabled={phase !== 'idle'} aria-invalid={!!text && !validText} value={text}
                onChange={event => setText(event.target.value)} aria-label={t('externalEditorTextLabel')} />
              <small>{t('insertTextCount', { count: text.length, limit: externalEditorTextLimit })}
                {text && !validText && ` · ${t('insertInvalid')}`}</small>
            </label>
            <select className="observation-select" aria-label={t('preflightSelect')} disabled={phase !== 'idle'}
              value={selected} onChange={event => setSelected(event.target.value)}>
              <option value="">{t('preflightSelect')}</option>
              {choices.map(choice => <option key={choice.id} value={choice.id}>{choice.label}</option>)}
            </select>
            <strong role="status">{t(`externalEditorState.${phase}`)}</strong>
          </DialogContent>
          <DialogActions>
            {busy ? <Button appearance="primary" disabled={phase === 'stopping'} onClick={stop}>{t('stop')} · Ctrl+Alt+F8</Button> : <>
              <Button disabled={phase === 'loading'} onClick={() => void refresh()}>{t('refresh')}</Button>
              <Button onClick={onClose}>{t('close')}</Button>
              <Button appearance="primary" disabled={!selected || !validText || phase !== 'idle'} onClick={() => void start()}>{t('externalEditorAllow')}</Button>
            </>}
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  )
}
