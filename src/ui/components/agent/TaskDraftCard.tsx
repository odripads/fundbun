import { CircleCheck, FilePenLine, Hand, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { CATEGORIES, SPENDING_CATEGORIES } from '../../../core/categories'
import { toMajor, toMinor } from '../../../core/money'
import type { AppSnapshot } from '../../../core/app-api'
import { missingDraftFields, taskDraftFieldLabel, taskDraftTitle, visibleDraftFields, type TaskDraftField } from '../../../core/agent/task-drafts'
import { TOOL_SPECS } from '../../../core/agent/specs'
import type { TaskDraft } from '../../../core/types'
import { useApp, useSnapshot } from '../../state'
import { Badge, Button, Card, TextField, TierBadge } from '../ds'
import { ActionCard } from './ActionCard'
import { openApproval } from './approvalStore'
import styles from './TaskDraftCard.module.css'

export interface TaskDraftCardProps {
  draftId: string
}

const selectCurrency = (s: AppSnapshot) => s.state.profile?.currency ?? 'CNY'
const selectGoals = (s: AppSnapshot) => s.state.dreams.filter((d) => d.kind === 'goal' && !d.achievedAt)
const selectBills = (s: AppSnapshot) => s.state.bank.bills.filter((b) => b.status !== 'paid' && !b.paidTxnId)

export function TaskDraftCard({ draftId }: TaskDraftCardProps) {
  const draft = useSnapshot((s) => s.state.taskDrafts.find((d) => d.id === draftId))
  if (!draft) return null
  if (draft.status === 'reviewed' && draft.pendingId) return <ActionCard pendingId={draft.pendingId} />
  return <EditableDraft draft={draft} />
}

function EditableDraft({ draft }: { draft: TaskDraft }) {
  const app = useApp()
  const currency = useSnapshot(selectCurrency)
  const goals = useSnapshot(selectGoals)
  const bills = useSnapshot(selectBills)
  const [edits, setEdits] = useState<Record<string, string>>({})
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const fields = visibleDraftFields(draft.tool)
  const missing = missingDraftFields(draft)
  const inactive = draft.status === 'cancelled' || draft.status === 'expired'

  useEffect(() => {
    setEdits({})
    setError(null)
  }, [draft.updatedAt])

  const value = (field: TaskDraftField): string => {
    if (edits[field.key] !== undefined) return edits[field.key]
    const raw = draft.args[field.key]
    if (raw === undefined) return ''
    if (field.kind === 'money' && typeof raw === 'number') {
      if (draft.tool === 'create_tripwire' && field.key === 'threshold' && ['month_pct', 'category_pct', 'pace_over'].includes(String(draft.args.kind))) return String(raw)
      return String(toMajor(raw, currency))
    }
    return String(raw)
  }

  const commit = (field: TaskDraftField) => {
    const raw = edits[field.key]
    if (raw === undefined) return
    let next: unknown = raw
    if (field.kind === 'money' && raw !== '') {
      const amount = Number(raw)
      next = draft.tool === 'create_tripwire' && field.key === 'threshold' && ['month_pct', 'category_pct', 'pace_over'].includes(String(draft.args.kind))
        ? amount
        : toMinor(amount, currency)
    }
    const result = app.updateTaskDraft(draft.id, { [field.key]: next })
    setError(result.ok ? null : result.error ?? 'That value could not be saved.')
  }

  const choose = (field: TaskDraftField, raw: string) => {
    const result = app.updateTaskDraft(draft.id, { [field.key]: raw })
    setError(result.ok ? null : result.error ?? 'That value could not be saved.')
  }

  const review = async () => {
    setBusy(true)
    setError(null)
    try {
      const result = await app.reviewTaskDraft(draft.id)
      if (!result.ok) {
        setError(result.error ?? 'The draft could not be reviewed.')
        return
      }
      if (result.pendingId) openApproval(result.pendingId)
    } finally {
      setBusy(false)
    }
  }

  const options = (field: TaskDraftField): { value: string; label: string }[] => {
    switch (field.kind) {
      case 'goal': return goals.map((g) => ({ value: g.id, label: g.name }))
      case 'bill': return bills.map((b) => ({ value: b.id, label: b.name }))
      case 'category': return SPENDING_CATEGORIES.map((id) => ({ value: id, label: CATEGORIES[id].label }))
      case 'cadence': return ['weekly', 'monthly', 'quarterly', 'yearly'].map((x) => ({ value: x, label: x.charAt(0).toUpperCase() + x.slice(1) }))
      case 'source': return ['chat', 'email', 'receipt'].map((x) => ({ value: x, label: x.charAt(0).toUpperCase() + x.slice(1) }))
      case 'tripwireKind': return [
        { value: 'month_pct', label: 'Share of monthly target' },
        { value: 'category_pct', label: 'Share of a category budget' },
        { value: 'single_over', label: 'Single purchase amount' },
        { value: 'daily_over', label: 'Daily spending amount' },
        { value: 'pace_over', label: 'Projected month-end spending' },
      ]
      default: return []
    }
  }

  return (
    <Card as="article" padding="md" className={styles.card} data-status={draft.status} aria-label={taskDraftTitle(draft)}>
      <div className={styles.top}>
        <Badge variant="accent" size="sm" icon={<FilePenLine />}>{draft.status === 'ready' ? 'Ready to review' : inactive ? draft.status : 'Filling in'}</Badge>
        <TierBadge tier={TOOL_SPECS[draft.tool].tier} size="sm" />
      </div>
      <div>
        <h3 className={styles.title}>{taskDraftTitle(draft)}</h3>
        <p className={styles.intro}>Edit the details here. Nothing runs while you edit.</p>
      </div>
      <div className={styles.fields}>
        {fields.map((field) => {
          const label = taskDraftFieldLabel(field, draft.lang)
          const isMissing = missing.includes(field.key)
          if (['goal', 'bill', 'category', 'cadence', 'source', 'tripwireKind'].includes(field.kind)) {
            // pot and bill names are the user's own and can be long ("Weekend in Chengdu"), so they get the whole row
            const wide = field.kind === 'goal' || field.kind === 'bill'
            const chosen = options(field).find((o) => o.value === value(field))?.label
            return (
              <label key={field.key} className={wide ? `${styles.selectField} ${styles.wide}` : styles.selectField}>
                <span>{label}{isMissing ? <strong>Missing</strong> : null}</span>
                <select value={value(field)} disabled={inactive} onChange={(e) => choose(field, e.currentTarget.value)} aria-label={label} title={chosen}>
                  <option value="">Choose…</option>
                  {options(field).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
              </label>
            )
          }
          return (
            <TextField
              key={field.key}
              label={label}
              value={value(field)}
              type={field.kind === 'date' ? 'date' : field.kind === 'money' ? 'number' : 'text'}
              min={field.kind === 'money' ? '0' : undefined}
              step={field.kind === 'money' ? '0.01' : undefined}
              disabled={inactive}
              error={isMissing ? 'Needed before Review' : undefined}
              onChange={(e) => {
                const next = e.currentTarget.value
                setEdits((all) => ({ ...all, [field.key]: next }))
              }}
              onBlur={() => commit(field)}
            />
          )
        })}
      </div>
      {error ? <p className={styles.error} role="alert">{error}</p> : null}
      <p className={styles.expiry}>Draft expires at {new Date(draft.expiresAt).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })}.</p>
      {!inactive ? (
        <div className={styles.actions}>
          <Button variant="ghost" iconStart={<Trash2 />} onClick={() => app.discardTaskDraft(draft.id)}>Discard</Button>
          <Button iconStart={draft.status === 'ready' ? <Hand /> : <CircleCheck />} loading={busy} disabled={missing.length > 0} onClick={() => void review()}>Review</Button>
        </div>
      ) : null}
    </Card>
  )
}
