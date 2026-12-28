import { Button, Dialog, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle } from '@fluentui/react-components'
import { useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { PracticeMode, PracticeOutcome } from '../../../shared/control-practice'
import { editPracticePad } from '../practice-pad'

type Phase = 'idle' | 'authorizing' | 'ready' | 'running' | 'stopping' | 'denied' | PracticeOutcome
type Session = { id: string; pad: HTMLTextAreaElement; sequence: number; running: boolean; stopAt?: number }

export function ControlPracticeDialog({ projectId, conversationId, onClose }: {
  projectId: string; conversationId: string; onClose: () => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const [mode, setMode] = useState<PracticeMode>('lines')
  const [phase, setPhase] = useState<Phase>('idle')
  const [nonempty, setNonempty] = useState(false)
  const [lines, setLines] = useState(0)
  const [stopMs, setStopMs] = useState<number>()
  const [checked, setChecked] = useState(0)
  const pad = useRef<HTMLTextAreaElement>(null)
  const session = useRef<Session | undefined>(undefined)
  // A stop shortcut or blur can precede the response to the authorization IPC.
  const ended = useRef<string | undefined>(undefined)
  const busy = ['authorizing', 'ready', 'running', 'stopping'].includes(phase)

  function count(text: string): void {
    setNonempty(!!text)
    setLines(text.split('\n').filter(Boolean).length)
  }

  function stop(interrupted = false): void {
    const current = session.current
    if (!current || current.stopAt !== undefined) return
    current.running = false
    current.stopAt = performance.now()
    setPhase('stopping')
    void window.codey.stopPractice(current.id, interrupted)
  }

  useLayoutEffect(() => {
    const unsubscribe = window.codey.onPracticeEvent(event => {
      const current = session.current
      if (event.type === 'ended') ended.current = event.id
      if (!current || event.id !== current.id) return
      if (event.type === 'ended') {
        session.current = undefined
        setStopMs(current.stopAt === undefined ? event.stopMs : Math.ceil(performance.now() - current.stopAt))
        setPhase(event.outcome)
      } else if (event.type === 'stopping') {
        current.running = false
        setPhase('stopping')
        void window.codey.detachPractice(current.id)
      } else {
        let verified = false
        try {
          verified = current.running && current.pad === pad.current && event.sequence === current.sequence + 1 &&
            editPracticePad(current.pad, event)
          if (verified) {
            current.sequence = event.sequence
            count(current.pad.value)
            setChecked(event.sequence)
          }
        } finally {
          if (!verified) current.running = false
          void window.codey.acknowledgePractice(current.id, event.sequence, verified)
        }
      }
    })
    const blur = (): void => stop(true)
    window.addEventListener('blur', blur)
    return () => {
      window.removeEventListener('blur', blur)
      unsubscribe()
      const current = session.current
      session.current = undefined
      if (current) void window.codey.detachPractice(current.id)
    }
  }, [])

  async function authorize(): Promise<void> {
    const target = pad.current
    if (!target || target.value || busy) return
    setPhase('authorizing')
    setStopMs(undefined)
    setChecked(0)
    try {
      const id = await window.codey.authorizePractice(projectId, conversationId, mode)
      if (id === ended.current || target !== pad.current || !document.hasFocus() || target.value) {
        void window.codey.detachPractice(id)
        setPhase('interrupted')
        return
      }
      session.current = { id, pad: target, sequence: 0, running: false }
      setPhase('ready')
    } catch { setPhase('denied') }
  }

  function ready(): void {
    const current = session.current
    if (phase !== 'ready' || !current || current.running || current.stopAt !== undefined) return
    current.running = true
    setPhase('running')
    void window.codey.readyPractice(current.id).catch(() => stop(true))
  }

  function clear(): void {
    if (!pad.current || busy) return
    pad.current.value = ''
    setPhase('idle')
    count('')
    setChecked(0)
    setStopMs(undefined)
  }

  return (
    <Dialog open onOpenChange={(_, data) => { if (!data.open) busy ? stop() : onClose() }}>
      <DialogSurface>
        <DialogBody>
          <DialogTitle>{t('practiceTitle')}</DialogTitle>
          <DialogContent className="dialog-fields">
            <span>{t('practiceScope')}</span>
            <select className="observation-select" aria-label={t('practiceTitle')} disabled={busy || nonempty}
              value={mode} onChange={e => { setMode(e.target.value as PracticeMode); clear() }}>
              <option value="lines">{t('practiceLines')}</option>
              <option value="edit">{t('practiceEdit')}</option>
            </select>
            <strong role="status">{t(`practiceState.${phase}`)}{stopMs !== undefined && ` · ${stopMs} ms`}</strong>
            <textarea ref={pad} className="practice-pad" aria-label={t('practiceTitle')} rows={10} spellCheck={false}
              autoComplete="off" onClick={ready} onBlur={() => { if (session.current?.running) stop(true) }}
              onPointerDown={() => { if (session.current?.running) stop(true) }}
              onBeforeInput={() => stop(true)} onCompositionStart={() => stop(true)} onPaste={() => stop(true)} onDrop={() => stop(true)}
              onKeyDown={e => {
                if (phase === 'ready' && e.key === 'Enter') { e.preventDefault(); ready() }
                else if (e.key === 'Escape') stop()
                else if (!['Control', 'Alt', 'F8', 'Shift'].includes(e.key)) stop(true)
              }}
              onInput={e => { stop(true); count(e.currentTarget.value) }} />
            <span>{t('practiceCounts', { lines, checked })}</span>
          </DialogContent>
          <DialogActions>
            {busy ? <Button appearance="primary" disabled={phase === 'stopping' || phase === 'authorizing'}
              onPointerDown={event => {
                if (event.button === 0) { event.preventDefault(); stop() }
              }} onClick={() => stop()}>{t('stop')} · Ctrl+Alt+F8</Button> : <>
              <Button onClick={clear}>{t('practiceClear')}</Button>
              <Button onClick={onClose}>{t('close')}</Button>
              <Button appearance="primary" disabled={nonempty} onClick={() => void authorize()}>{t('practiceAllow')}</Button>
            </>}
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  )
}
