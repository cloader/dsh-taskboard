import { useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { BoardController } from '../controller.ts'
import type { Translate } from '../i18n/runtime.ts'
import type { SessionJumpResult } from '../session-jump.ts'
import { shortId } from './format.ts'

export function useSessionJump(controller: BoardController, t: Translate, showAlert: (message: string) => void) {
  const [archivedId, setArchivedId] = useState<string | null>(null)
  const [restoring, setRestoring] = useState(false)

  const report = (sessionId: string, result: SessionJumpResult): void => {
    if (result === 'missing') showAlert(t('card.session.missing', { id: shortId(sessionId) }))
    else if (result === 'unavailable') showAlert(t('card.session.unavailable', { id: sessionId }))
    else if (result === 'restore-failed') showAlert(t('card.session.restoreFailed', { id: shortId(sessionId) }))
  }

  const jumpToSession = (sessionId: string): void => {
    void controller.openSession(sessionId).then(result => {
      if (result === 'archived') setArchivedId(sessionId)
      else report(sessionId, result)
    })
  }

  const restoreDialog = archivedId === null ? null : <RestoreDialog
    t={t}
    sessionId={archivedId}
    restoring={restoring}
    onCancel={() => setArchivedId(null)}
    onRestore={async () => {
      setRestoring(true)
      const result = await controller.openSession(archivedId, { restoreArchived: true })
      setRestoring(false)
      setArchivedId(null)
      report(archivedId, result)
    }}
  />

  return { jumpToSession, restoreDialog }
}

function RestoreDialog({ t, sessionId, restoring, onCancel, onRestore }: {
  t: Translate
  sessionId: string
  restoring: boolean
  onCancel: () => void
  onRestore: () => Promise<void>
}) {
  const messageId = useId()
  const cancelRef = useRef<HTMLButtonElement>(null)
  const restoreRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    cancelRef.current?.focus()
    return () => { if (previous?.isConnected) previous.focus() }
  }, [])

  return createPortal(
    <div className="dsh-atb-alert-backdrop" onClick={e => {
      e.stopPropagation()
      if (e.target === e.currentTarget && !restoring) onCancel()
    }}>
      <div className="dsh-atb-alert" role="alertdialog" aria-modal="true" aria-labelledby={messageId}
        aria-busy={restoring} onKeyDown={e => {
          if (e.key === 'Escape' && !restoring) {
            e.stopPropagation()
            onCancel()
          } else if (e.key === 'Tab') {
            e.preventDefault()
            const next = e.target === cancelRef.current ? restoreRef.current : cancelRef.current
            next?.focus()
          }
        }}>
        <div className="dsh-atb-alert-msg" id={messageId}>{t('card.session.archived', { id: shortId(sessionId) })}</div>
        <div className="dsh-atb-alert-actions">
          <button type="button" className="dsh-atb-btn" ref={cancelRef} aria-disabled={restoring}
            onClick={() => { if (!restoring) onCancel() }}>{t('shared.cancel')}</button>
          <button type="button" className="dsh-atb-btn" ref={restoreRef} data-primary="true" aria-disabled={restoring}
            onClick={() => { if (!restoring) void onRestore() }}>{t('card.session.restoreAndOpen')}</button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
