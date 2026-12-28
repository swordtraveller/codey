import { Button, Dialog, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle } from '@fluentui/react-components'
import { useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { isSafeInsertion, notepadInsertionLimit, type NotepadMode, type PreflightProgress, type PreflightResult } from '../../../shared/notepad-preflight'
import type { WindowChoice } from '../../../shared/observation'

type Phase = 'loading' | 'empty' | 'idle' | 'starting' | 'stopping' | PreflightProgress | PreflightResult

export function NotepadPreflightDialog({ projectId, conversationId, mode, onClose }: {
  projectId: string; conversationId: string; mode: NotepadMode; onClose: () => void
}): React.JSX.Element {
  const prefix = mode === 'focus' ? 'preflight' : mode
  const insert = mode === 'insert'
  const { t } = useTranslation()
  const [choices, setChoices] = useState<WindowChoice[]>([])
  const [selected, setSelected] = useState('')
  const [insertText, setInsertText] = useState('')
  const validInsert = isSafeInsertion(insertText)
  const [phase, setPhase] = useState<Phase>('loading')
  const run = useRef<{ id: string; stopping: boolean } | undefined>(undefined)
  const showingProgress = mode === 'takeover' && phase.startsWith('takeoverLine:')
  const busy = showingProgress || ['starting', 'waiting', 'checking', 'stopping'].includes(phase)

  async function refresh(): Promise<void> {
    setSelected('')
    setChoices([])
    setPhase('loading')
    try {
      const items = await window.codey.listNotepads(projectId, conversationId, mode)
      setChoices(items)
      setPhase(items.length ? 'idle' : 'empty')
    } catch { setPhase('failed') }
  }

  useLayoutEffect(() => {
    const timer = setTimeout(() => void refresh(), 0)
    const unsubscribe = window.codey.onPreflightProgress((id, state) => {
      if (run.current?.id === id && !run.current.stopping) setPhase(state)
    })
    return () => {
      clearTimeout(timer)
      unsubscribe()
      if (run.current) void window.codey.stopPreflight(run.current.id)
      run.current = undefined
    }
  }, [projectId, conversationId, mode])

  async function start(): Promise<void> {
    if (!selected || phase !== 'idle' || (insert && !validInsert) || run.current) return
    run.current = { id: selected, stopping: false }
    setPhase('starting')
    try { setPhase(await window.codey.startPreflight(projectId, conversationId, selected, mode, insert ? insertText : undefined)) }
    catch { setPhase(mode !== 'focus' ? 'uncertain' : 'failed') }
    finally { run.current = undefined }
  }

  function stop(): void {
    if (!run.current || run.current.stopping) return
    run.current.stopping = true
    setPhase('stopping')
    void window.codey.stopPreflight(run.current.id)
  }

  function statusKey(): string {
    if (mode === 'takeover' && phase === 'stopped') return 'takeoverStopped'
    if (phase === 'checking' || phase === 'verified') {
      return mode === 'focus' ? `preflightState.${phase}` : `${prefix}${phase === 'checking' ? 'Checking' : 'Verified'}`
    }
    if (mode === 'replace' && phase === 'notEmpty') return 'replaceNotExact'
    if (mode === 'replace' && phase === 'unreadable') return 'replaceCaret'
    if (insert && phase === 'waiting') return 'insertWaiting'
    if (insert && phase === 'unreadable') return 'insertRejected'
    if (insert && phase === 'tooLong') return 'insertTooLong'
    return `preflightState.${phase}`
  }

  return (
    <Dialog open onOpenChange={(_, data) => { if (!data.open) busy ? stop() : onClose() }}>
      <DialogSurface>
        <DialogBody>
          <DialogTitle>{t(`${prefix}Title`)}</DialogTitle>
          <DialogContent className="dialog-fields">
            <span>{t(`${prefix}Scope`)}</span>
            {insert && <label className="notepad-insert-field">
              <span>{t('insertTextLabel')}</span>
              <textarea className="observation-select" rows={1} maxLength={notepadInsertionLimit} spellCheck={false} disabled={phase !== 'idle'}
                aria-invalid={!!insertText && !validInsert}
                value={insertText} onChange={event => setInsertText(event.target.value)} aria-label={t('insertTextLabel')} />
              <small>{t('insertTextCount', { count: insertText.length, limit: notepadInsertionLimit })}
                {insertText && !validInsert && ` · ${t('insertInvalid')}`}</small>
            </label>}
            <select className="observation-select" aria-label={t('preflightSelect')} disabled={phase !== 'idle'}
              value={selected} onChange={event => setSelected(event.target.value)}>
              <option value="">{t('preflightSelect')}</option>
              {choices.map(choice => <option key={choice.id} value={choice.id}>{choice.label}</option>)}
            </select>
            <strong role="status">{showingProgress
              ? t('takeoverProgress', { count: Number(phase.slice('takeoverLine:'.length)) })
              : t(statusKey())}</strong>
          </DialogContent>
          <DialogActions>
            {busy ? <Button appearance="primary" disabled={phase === 'stopping'} onClick={stop}>
              {t('stop')} · Ctrl+Alt+F8
            </Button> : <>
              <Button disabled={phase === 'loading'} onClick={() => void refresh()}>{t('refresh')}</Button>
              <Button onClick={onClose}>{t('close')}</Button>
              <Button appearance="primary" disabled={!selected || phase !== 'idle' || (insert && !validInsert)} onClick={() => void start()}>{t(`${prefix}Allow`)}</Button>
            </>}
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  )
}
