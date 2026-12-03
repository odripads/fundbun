import { CircleCheck, LockKeyhole, MessageSquareText } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { AppSnapshot } from '../../../core/app-api'
import { sandboxToday, useSnapshot } from '../../state'
import { BunMascot } from '../brand'
import { Button, PinPad, Sheet } from '../ds'
import { useToast } from '../ds/Toast'
import { ActionCard } from './ActionCard'
import { closeApproval, useApprovalTarget } from './approvalStore'
import { useApprovalFlow, useNow } from './hooks'
import { DEMO_PIN } from '../sandbox/logic'
import { actionTitle, needsPin, pinLockedFor } from './logic'
import styles from './ApprovalHost.module.css'

const selectLock = (s: AppSnapshot) => s.state.mandate.pinLockedUntil
const selectToday = (s: AppSnapshot) => sandboxToday(s)
/** A demo persona's PIN is public (it is printed in the sandbox controls); a real user's PIN is never hinted. */
const selectDemo = (s: AppSnapshot) => Boolean(s.state.profile?.personaId)

/** The single approval sheet (tap to approve; PIN for step_up). Mounted once inside the app frame. */
export function ApprovalHost() {
  const id = useApprovalTarget()
  const toast = useToast()
  const p = useSnapshot((s) => (id ? s.state.pending.find((x) => x.id === id) : undefined))
  const lockedUntil = useSnapshot(selectLock)
  const today = useSnapshot(selectToday)
  const demo = useSnapshot(selectDemo)
  const flow = useApprovalFlow(id, () => closeApproval())
  const [showSms, setShowSms] = useState(false)
  const open = Boolean(id && p && p.status === 'pending')
  const pin = p ? needsPin(p) : false
  const codeStep = Boolean(flow.codeRequired || p?.bankCodeRequired)
  const confirmation = useSnapshot((s) => p?.bankCodeRequired ? [...(s.state.bank.confirmations ?? [])].reverse().find((c) => c.bindingHash === p.bindingHash) : undefined)
  const now = useNow(open && pin && Boolean(lockedUntil), 1000)
  const lockedSecs = pinLockedFor(lockedUntil, now)

  useEffect(() => setShowSms(false), [id])

  // the action settled elsewhere (approved inline, expired, stopped by a plan) → forget it
  useEffect(() => {
    if (id && !flow.busy && (!p || p.status !== 'pending')) closeApproval()
  }, [id, p, flow.busy])

  const notNow = () => {
    flow.reject()
    closeApproval()
    toast.show({ id: 'approval-declined', tone: 'neutral', title: 'Okay, nothing ran', message: 'Ask Bun again any time.' })
  }

  const lockText = lockedSecs > 0 ? `PIN entry is locked for ${Math.ceil(lockedSecs / 60)} more minute${lockedSecs > 60 ? 's' : ''} after too many wrong tries.` : null

  return (
    <Sheet
      open={open}
      onClose={closeApproval}
      dismissible={!flow.busy}
      title={p ? actionTitle(p, today) : 'Review'}
      description={codeStep ? 'Your PIN is verified. Enter the one-time code from the simulated bank SMS.' : pin ? 'Check the details, then enter your PIN. It seals this exact action.' : 'Check the details. Nothing happens until you approve.'}
      media={<BunMascot mood="calm" size={52} />}
      footer={
        p ? (
          pin ? (
            <Button variant="ghost" onClick={notNow} disabled={flow.busy}>Not now</Button>
          ) : (
            <>
              <Button variant="ghost" onClick={notNow} disabled={flow.busy}>Not now</Button>
              <Button iconStart={<CircleCheck />} loading={flow.busy} onClick={() => void flow.approve()}>Approve</Button>
            </>
          )
        ) : null
      }
    >
      {p ? (
        <div className={styles.body}>
          <ActionCard pendingId={p.id} variant="sheet" part={pin ? 'summary' : 'all'} />
          {pin ? (
            <div className={styles.pin}>
              {!codeStep && lockText ? (
                <p className={styles.locked} role="alert">
                  <LockKeyhole aria-hidden="true" />
                  {lockText}
                </p>
              ) : null}
              {codeStep ? (
                <>
                  <PinPad
                    key="bank-code"
                    minLength={6}
                    maxLength={6}
                    label="Enter the 6-digit bank code"
                    description="Bank demo only · one use · expires 10 minutes after issue · bound to this action"
                    onComplete={(value) => void flow.approve(undefined, value)}
                    error={flow.error}
                    errorKey={flow.errorKey}
                    busy={flow.busy}
                    onCancel={closeApproval}
                  />
                  <Button variant="secondary" size="sm" iconStart={<MessageSquareText />} onClick={() => setShowSms((show) => !show)}>
                    Bank demo: {showSms ? 'hide' : 'view'} the simulated SMS
                  </Button>
                  {showSms && confirmation ? (
                    <div className={styles.sms} role="status">
                      <strong>Bank demo SMS</strong>
                      <p>Your FundBun demo confirmation code is <code>{confirmation.code}</code>. Use it once for this exact action. It expires at {new Date(confirmation.expiresAt).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })}.</p>
                    </div>
                  ) : null}
                </>
              ) : (
                <PinPad
                  key="pin"
                  minLength={4}
                  maxLength={6}
                  label="Enter your PIN to approve"
                  description={demo ? `Sandbox demo PIN: ${DEMO_PIN} · checked on this device only` : 'Checked on this device only'}
                  onComplete={(value) => void flow.approve(value)}
                  error={flow.error}
                  errorKey={flow.errorKey}
                  busy={flow.busy}
                  disabled={lockedSecs > 0}
                  onCancel={closeApproval}
                />
              )}
            </div>
          ) : null}
          {pin ? <ActionCard pendingId={p.id} variant="sheet" part="assurance" /> : null}
          {!pin && flow.error ? (
            <p className={styles.error} role="alert">{flow.error}</p>
          ) : null}
        </div>
      ) : null}
    </Sheet>
  )
}
