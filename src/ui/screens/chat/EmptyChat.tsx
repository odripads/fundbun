import { CirclePlus, Gauge, Hand, Lock, PiggyBank, Receipt, Siren, Sparkles } from 'lucide-react'
import { useId } from 'react'
import type { AppSnapshot } from '../../../core/app-api'
import { openApproval } from '../../components/agent'
import { BunMascot } from '../../components/brand'
import { AiBadge, Badge, Button, Callout, Chip } from '../../components/ds'
import { navigate } from '../../router'
import { shallowEqual, useSnapshot } from '../../state'
import { firstName, greeting } from './model'
import styles from './ChatScreen.module.css'

const select = (s: AppSnapshot) => ({
  tone: s.state.profile?.tone ?? 'gentle',
  name: firstName(s.state.profile?.name),
  engine: s.derived.engine,
  awaiting: s.derived.awaiting,
})

/** First open (or a cleared chat): the six areas FundBun can actually help with. */
export function EmptyChat({ onSend, busy }: { onSend: (text: string) => void; busy: boolean }) {
  const s = useSnapshot(select, shallowEqual)
  const titleId = useId()
  const hello = greeting(s.tone, s.name)
  const waiting = s.awaiting[0]
  const areas = [
    { label: 'This month', icon: <Gauge />, action: () => onSend('How am I doing this month?') },
    { label: 'Bills', icon: <Receipt />, action: () => onSend('Check my bills') },
    { label: 'Goals', icon: <PiggyBank />, action: () => onSend('Show my goals') },
    { label: 'Add spending', icon: <CirclePlus />, action: () => onSend('Log an expense') },
    { label: 'Tripwires', icon: <Siren />, action: () => onSend('Set a tripwire') },
    { label: 'Your AI', icon: <Sparkles />, action: () => navigate('settings') },
  ]
  return (
    <section className={styles.empty} aria-labelledby={titleId}>
      <div className={styles.hero}>
        <div className={styles.heroArt}>
          <span className={styles.heroHalo} aria-hidden="true" />
          <BunMascot mood="happy" size={124} animated title="Bun, your money buddy" />
        </div>
        <h2 id={titleId} className={styles.heroTitle}>What do you want to sort out today?</h2>
        <p className={styles.heroBody}>{hello.body}</p>
        <div className={styles.heroBadges}>
          <AiBadge engine={s.engine} size="md" />
          <Badge variant="outline" icon={<Lock />}>Can’t pay strangers</Badge>
        </div>
      </div>

      <div className={styles.areaChips} role="group" aria-label="FundBun areas">
        {areas.map((area) => (
          <Chip key={area.label} icon={area.icon} onClick={area.action} disabled={busy}>{area.label}</Chip>
        ))}
      </div>

      {waiting ? (
        <Callout
          tone="info"
          icon={<Hand />}
          title={`${s.awaiting.length === 1 ? 'One action is' : `${s.awaiting.length} actions are`} waiting for your OK`}
          action={<Button size="sm" variant="secondary" onClick={() => openApproval(waiting.id)}>Review “{waiting.preview.title}”</Button>}
        >
          Nothing runs until you approve.
        </Callout>
      ) : null}
    </section>
  )
}
