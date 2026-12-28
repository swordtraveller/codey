import { Button, Dialog, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, Field } from '@fluentui/react-components'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { ObservationStatus, WindowChoice } from '../../../shared/observation'

export type ObservationGrant = { id: string; label: string; conversationKey: string }

export function ObservationBar({ grant, status, reselect, stop }: {
  grant: ObservationGrant
  status?: ObservationStatus
  reselect?: () => void
  stop: () => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const title = status && !status.unavailable ? status.title : grant.label
  return (
    <div className="observation-bar" role="status">
      <strong>{t('observationReadOnly')}</strong>
      <bdi title={title}>{title}</bdi>
      <span>{status?.unavailable ? t('observationLost') : status
        ? `${new Date(status.capturedAt).toLocaleTimeString()} · ${t(status.hasControls ? 'observationBoth' : 'observationPixels')}`
        : t('observationNext')}</span>
      {status?.unavailable && <Button size="small" disabled={!reselect} onClick={reselect}>{t('observationReselect')}</Button>}
      <Button size="small" onClick={stop}>{t('observationStop')}</Button>
    </div>
  )
}

type PickerProps = {
  projectId: string
  conversationId: string
  supported: boolean
  replaceId?: string
  onClose: (grant?: ObservationGrant) => void
}

export function ObservationPicker({ projectId, conversationId, supported, replaceId, onClose }: PickerProps): React.JSX.Element {
  const { t } = useTranslation()
  const [choices, setChoices] = useState<WindowChoice[]>()
  const [selected, setSelected] = useState('')
  const [failed, setFailed] = useState(false)
  const [pending, setPending] = useState(false)
  const [revision, setRevision] = useState(0)
  const choice = choices?.find(item => item.id === selected)
  useEffect(() => {
    if (!supported) return
    let cancelled = false
    setSelected('')
    setFailed(false)
    setChoices(undefined)
    void window.codey.listObservationWindows().then(items => {
      if (!cancelled) setChoices(items)
    }, () => { if (!cancelled) setFailed(true) })
    return () => { cancelled = true }
  }, [supported, revision])

  async function authorize(): Promise<void> {
    if (!choice || pending || !supported) return
    setPending(true)
    try {
      const id = await window.codey.authorizeObservation(projectId, conversationId, choice.id, replaceId)
      onClose({ id, label: choice.label, conversationKey: `${projectId}:${conversationId}` })
    } catch {
      setPending(false)
      setFailed(true)
    }
  }

  return (
    <Dialog open onOpenChange={(_, data) => { if (!data.open && !pending) onClose() }}>
      <DialogSurface>
        <DialogBody>
          <DialogTitle>{t('observeWindow')}</DialogTitle>
          <DialogContent className="dialog-fields">
            {!supported ? t('observationNeedsVision') : <>
              <p>{t('observationConsent')}</p>
              {failed ? <p role="alert">{t('observationFailed')}</p> : !choices ? t('loading') : !choices.length
                ? t('observationEmpty')
                : <Field label={t('observationTarget')}>
                    <select className="observation-select" value={selected} onChange={event => setSelected(event.target.value)} disabled={pending}>
                      <option value="" disabled>{t('observationChoose')}</option>
                      {choices.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
                    </select>
                  </Field>}
              {choice && !failed && <bdi>{choice.label}</bdi>}
            </>}
          </DialogContent>
          <DialogActions>
            {supported && <Button disabled={pending || (!choices && !failed)} onClick={() => setRevision(n => n + 1)}>{t('refresh')}</Button>}
            <Button disabled={pending} onClick={() => onClose()}>{t('cancel')}</Button>
            <Button appearance="primary" disabled={!supported || !choice || pending || failed} onClick={() => void authorize()}>{t('observationAllow')}</Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  )
}
