import { Button, Dialog, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle } from '@fluentui/react-components'
import { useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { NotepadMode, PreflightProgress, PreflightResult } from '../../../shared/notepad-preflight'
import type { WindowChoice } from '../../../shared/observation'

type Phase = 'loading' | 'empty' | 'idle' | 'starting' | 'stopping' | PreflightProgress | PreflightResult

export function NotepadPreflightDialog({ projectId, conversationId, mode, onClose }: {
  projectId: string; conversationId: string; mode: NotepadMode; onClose: () => void
}): React.JSX.Element {
  const single = mode === 'single'
  const twoLine = mode === 'twoLine'
  const replace = mode === 'replace'
  const { t } = useTranslation()
  const [choices, setChoices] = useState<WindowChoice[]>([])
  const [selected, setSelected] = useState('')
  const [phase, setPhase] = useState<Phase>('loading')
  const run = useRef<{ id: string; stopping: boolean } | undefined>(undefined)
  const busy = ['starting', 'waiting', 'checking', 'stopping'].includes(phase)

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
    if (!selected || phase !== 'idle' || run.current) return
    run.current = { id: selected, stopping: false }
    setPhase('starting')
    try { setPhase(await window.codey.startPreflight(projectId, conversationId, selected, mode)) }
    catch { setPhase(single || twoLine || replace ? 'uncertain' : 'failed') }
    finally { run.current = undefined }
  }

  function stop(): void {
    if (!run.current || run.current.stopping) return
    run.current.stopping = true
    setPhase('stopping')
    void window.codey.stopPreflight(run.current.id)
  }

  return (
    <Dialog open onOpenChange={(_, data) => { if (!data.open) busy ? stop() : onClose() }}>
      <DialogSurface>
        <DialogBody>
          <DialogTitle>{t(single ? 'singleTitle' : twoLine ? 'twoLineTitle' : replace ? 'replaceTitle' : 'preflightTitle')}</DialogTitle>
          <DialogContent className="dialog-fields">
            <span>{t(single ? 'singleScope' : twoLine ? 'twoLineScope' : replace ? 'replaceScope' : 'preflightScope')}</span>
            <select className="observation-select" aria-label={t('preflightSelect')} disabled={phase !== 'idle'}
              value={selected} onChange={event => setSelected(event.target.value)}>
              <option value="">{t('preflightSelect')}</option>
              {choices.map(choice => <option key={choice.id} value={choice.id}>{choice.label}</option>)}
            </select>
            <strong role="status">{t(phase === 'checking' ? (single ? 'singleChecking' : twoLine ? 'twoLineChecking' : replace ? 'replaceChecking' : 'preflightState.checking')
              : phase === 'verified' ? (single ? 'singleVerified' : twoLine ? 'twoLineVerified' : replace ? 'replaceVerified' : 'preflightState.verified')
                : replace && phase === 'notEmpty' ? 'replaceNotExact' : replace && phase === 'unreadable' ? 'replaceCaret' : `preflightState.${phase}`)}</strong>
          </DialogContent>
          <DialogActions>
            {busy ? <Button appearance="primary" disabled={phase === 'stopping'} onClick={stop}>
              {t('stop')} · Ctrl+Alt+F8
            </Button> : <>
              <Button disabled={phase === 'loading'} onClick={() => void refresh()}>{t('refresh')}</Button>
              <Button onClick={onClose}>{t('close')}</Button>
              <Button appearance="primary" disabled={!selected || phase !== 'idle'} onClick={() => void start()}>{t(single ? 'singleAllow' : twoLine ? 'twoLineAllow' : replace ? 'replaceAllow' : 'preflightAllow')}</Button>
            </>}
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  )
}
