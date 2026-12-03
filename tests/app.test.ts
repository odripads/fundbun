import { describe, expect, it, vi } from 'vitest'
import { CONSENT_VERSION, createFundBunApp, createTestApp, memoryStorage, STORAGE_KEY } from '../src/core/app'
import { AUDIT_HEAD_SUFFIX, TEST_NOW, WARMING_UP } from '../src/core/controller/constants'
import { verifyAudit } from '../src/core/security/audit'
import { localISODate } from '../src/core/controller/util'
import { checkAffordability } from '../src/core/finance'
import type { AppState, AuditType } from '../src/core/types'
import { deferred, echoReply, fakeEngine } from './helpers/fake-engine'
import { PIN, SAMPLE_CSV, demoKit, kit, onboardingInput } from './helpers/fixtures'

const types = (s: AppState): AuditType[] => s.audit.map((e) => e.type)
const lastAudit = (s: AppState) => s.audit[s.audit.length - 1]
const stored = (k: ReturnType<typeof kit>) => k.storage.getItem(STORAGE_KEY)
const checking = (s: AppState) => s.bank.accounts.find((a) => a.type === 'checking')!
const account = (s: AppState, id: string) => s.bank.accounts.find((a) => a.id === id)!

describe('demo personas', () => {
  it('mei: onboarded OVER story — the mirror names the Weekend in Chengdu', () => {
    const { app } = demoKit('mei')
    const { state, derived } = app.getSnapshot()
    expect(app.isOnboarded()).toBe(true)
    expect(state.profile?.personaId ?? state.bank.personaId).toBe('mei')
    expect(state.bank.today).toBe('2026-10-22')
    expect(derived.mirror?.status).toBe('over')
    expect(derived.mirror?.headline).toContain('Weekend in Chengdu')
    expect(derived.summary?.spent).toBeGreaterThanOrEqual(1_200_000)
    expect(derived.summary?.spent).toBeLessThanOrEqual(1_240_000)
  })

  it('mei: mandate, settings, welcome message and audit trail', () => {
    const { app } = demoKit('mei')
    const { state, derived } = app.getSnapshot()
    expect(state.mandate.autonomy).toBe('copilot')
    expect(state.mandate.pinHash).toMatch(/^[0-9a-f]+$/)
    expect(JSON.stringify(state)).not.toContain('"2580"')
    expect(state.settings).toEqual({ glassBox: true, llmEnabled: true, notificationsEnabled: false, reducedMotion: false, vault: false, emailAuto: false, receiptScans: false })
    expect(state.chat).toHaveLength(1)
    expect(state.chat[0]).toMatchObject({ role: 'assistant', engine: 'offline' })
    expect(state.chat[0].suggestions?.length).toBeGreaterThan(0)
    expect(types(state)).toEqual(['session_start', 'onboarding', 'consent'])
    expect(app.verifyAudit()).toMatchObject({ ok: true, count: 3 })
    expect(derived.engine).toBe('offline')
    expect(derived.llm).toMatchObject({ checked: true, available: false })
  })

  it('mei: tripwires are primed at load — two unseen alerts on Home, nothing re-fires on the first purchase', () => {
    const { app } = demoKit('mei')
    const { state, derived } = app.getSnapshot()
    expect(state.tripwireEvents.map((e) => [e.tripwireId, e.seen])).toEqual([
      ['tw_month_100', true], ['tw_delivery_100', false], ['tw_pace_110', false],
    ])
    expect(derived.unseenEvents).toHaveLength(2)
    for (const id of ['tw_month_80', 'tw_month_100', 'tw_delivery_100', 'tw_pace_110']) {
      expect(state.tripwires.find((t) => t.id === id)?.lastFiredKey).toBe('2026-10')
    }
    expect(state.audit.find((e) => e.type === 'onboarding')?.data).toMatchObject({ tripwireEvents: 3 })
    const { events } = app.simulatePurchase({ merchant: 'Heytea', amount: 2_500 })
    expect(events).toEqual([])
    expect(app.getSnapshot().state.tripwireEvents).toHaveLength(3)
  })

  it('demo personas and onboarding record the same consent version', () => {
    expect(CONSENT_VERSION).toBe('consent-2026-10')
    for (const id of ['mei', 'arif']) {
      const { state } = demoKit(id).app.getSnapshot()
      expect(state.profile?.consent.version).toBe(CONSENT_VERSION)
      expect(state.audit.find((e) => e.type === 'consent')?.data).toMatchObject({ version: CONSENT_VERSION })
    }
  })

  it('mei: derived analyses are populated', () => {
    const { app } = demoKit('mei')
    const { derived } = app.getSnapshot()
    expect(derived.ctx?.profile.name).toBeTruthy()
    expect(derived.history).toHaveLength(6)
    expect(derived.recurring.length).toBeGreaterThanOrEqual(6)
    expect(derived.findings.length).toBeGreaterThan(0)
    expect(derived.insights.length).toBeGreaterThan(0)
    expect(derived.goals.some((g) => g.itemId === 'dream_birkin')).toBe(true)
    expect(derived.mirrorHistory).toHaveLength(6)
    expect(derived.mirrorHistory?.at(-1)).toMatchObject({ month: '2026-10', status: 'over' })
    expect(derived.couldve?.totalOver).toBeGreaterThan(0)
    expect(derived.couldve).toBe(app.getSnapshot().derived.couldve)
    const due = derived.upcomingBills.map((b) => b.dueDate)
    expect(due).toEqual([...due].sort())
    expect(derived.upcomingBills.every((b) => b.status !== 'paid')).toBe(true)
    expect(derived.awaiting).toEqual([])
    expect(derived.busy).toBe(false)
  })

  it('arif: the UNDER story', () => {
    const { derived } = demoKit('arif').app.getSnapshot()
    expect(derived.mirror?.status).toBe('under')
  })

  it('an unknown persona throws a readable error and leaves the app untouched', () => {
    const { app } = kit()
    expect(() => app.loadDemo('nobody')).toThrow(/nobody/)
    expect(app.isOnboarded()).toBe(false)
  })
})

describe('onboarding', () => {
  it('requires separate financial-data consent (nothing pre-ticked)', () => {
    const { app } = kit()
    const r = app.completeOnboarding(onboardingInput({ consent: { financialData: false, llmProcessing: false, notifications: false } }))
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/consent/i)
    expect(app.isOnboarded()).toBe(false)
  })

  it.each([
    ['pin too simple', { pin: '1234' }, /PIN/],
    ['pin too short', { pin: '12' }, /PIN/],
    ['payday out of range', { payday: 29 }, /Payday/],
    ['zero income', { monthlyIncome: 0 }, /income/i],
    ['fractional target', { targetSpend: 1234.5 }, /target/i],
    ['no dreams', { dreams: [] }, /dream/i],
    ['bad dream price', { dreams: [{ name: 'X', price: -5, image: 'preset:gift', kind: 'treat' as const }] }, /price/i],
    ['bad cap', { caps: { dailyCap: 0 } }, /dailyCap/],
    ['bad tripwire', { tripwires: [{ kind: 'single_over' as const, threshold: 0 }] }, /threshold/i],
    ['negative starting balance', { dataSource: { kind: 'empty' as const, startingBalance: -1 } }, /balance/i],
  ])('rejects %s', (_label, over, msg) => {
    const { app } = kit()
    const r = app.completeOnboarding(onboardingInput(over))
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(msg)
    expect(app.isOnboarded()).toBe(false)
  })

  it('empty data source: fresh bank, user profile, goal pots, defaults', () => {
    const { app } = kit()
    expect(app.completeOnboarding(onboardingInput())).toEqual({ ok: true })
    const s = app.getSnapshot().state
    expect(s.profile).toMatchObject({ name: 'Lin Test', targetSpend: 800_000, workHoursPerMonth: 174 })
    expect(s.profile?.consent).toMatchObject({ financialData: true, llmProcessing: false, version: 'consent-2026-10' })
    expect(s.bank.today).toBe(localISODate(new Date(TEST_NOW)))
    expect(checking(s).balance).toBe(2_000_000)
    expect(s.bank.transactions).toHaveLength(0)
    expect(s.dreams.map((d) => d.id)).toEqual(['dream_trip_to_japan', 'dream_concert_ticket'])
    expect(s.dreams[0].potAccountId).toBe('pot_dream_trip_to_japan')
    expect(account(s, 'pot_dream_trip_to_japan').balance).toBe(0)
    expect(s.dreams[1].potAccountId).toBeUndefined()
    expect(s.tripwires.length).toBeGreaterThan(0)
    expect(s.budget?.method).toBe('fifty_thirty_twenty')
    expect(s.mandate.autonomy).toBe('copilot')
    expect(s.mandate.pinHash).toBeTruthy()
    expect(types(s)).toEqual(['onboarding', 'consent'])
    expect(lastAudit(s).data).toMatchObject({ version: 'consent-2026-10' })
    expect(app.verifyAudit().ok).toBe(true)
  })

  it('persona data source: persona bank, but the user\'s own profile and dreams', () => {
    const { app } = kit()
    const r = app.completeOnboarding(onboardingInput({ dataSource: { kind: 'persona', personaId: 'mei' }, autonomy: 'suggest' }))
    expect(r).toEqual({ ok: true })
    const s = app.getSnapshot().state
    expect(s.profile?.name).toBe('Lin Test')
    expect(s.profile?.personaId).toBe('mei')
    expect(s.bank.transactions.length).toBeGreaterThan(100)
    expect(s.dreams.map((d) => d.name)).toEqual(['Trip to Japan', 'Concert ticket'])
    expect(account(s, 'pot_dream_trip_to_japan')).toBeDefined()
    expect(s.budget?.method).toBe('history')
    expect(s.mandate.autonomy).toBe('suggest')
  })

  it('csv data source: imports into a fresh bank dated by the real clock', () => {
    const { app } = kit()
    const r = app.completeOnboarding(onboardingInput({ dataSource: { kind: 'csv', text: SAMPLE_CSV, startingBalance: 500_000 } }))
    expect(r).toEqual({ ok: true })
    const s = app.getSnapshot().state
    expect(s.bank.transactions).toHaveLength(6)
    expect(s.bank.today).toBe(localISODate(new Date(TEST_NOW)))
    expect(checking(s).balance).toBe(500_000)
    const dates = s.bank.transactions.map((t) => t.date)
    expect(dates).toEqual([...dates].sort())
    expect(s.budget?.method).toBe('history')
  })

  it('csv data source without readable rows is rejected', () => {
    const { app } = kit()
    const r = app.completeOnboarding(onboardingInput({ dataSource: { kind: 'csv', text: 'nothing,useful\n', startingBalance: 0 } }))
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/CSV/)
  })

  it('dedupes dream ids and honours explicit tripwires + caps', () => {
    const { app } = kit()
    app.completeOnboarding(onboardingInput({
      dreams: [
        { name: 'Trip', price: 100_000, image: 'preset:plane', kind: 'goal' },
        { name: 'Trip', price: 200_000, image: 'preset:plane', kind: 'goal' },
      ],
      tripwires: [{ kind: 'single_over', threshold: 30_000 }],
      caps: { perActionCap: 20_000 },
    }))
    const s = app.getSnapshot().state
    expect(s.dreams.map((d) => d.id)).toEqual(['dream_trip', 'dream_trip_2'])
    expect(s.tripwires).toHaveLength(1)
    expect(s.tripwires[0]).toMatchObject({ kind: 'single_over', threshold: 30_000, enabled: true, createdBy: 'user' })
    expect(s.tripwires[0].label).toBeTruthy()
    expect(s.mandate.perActionCap).toBe(20_000)
  })
})

describe('snapshots', () => {
  it('getSnapshot is stable between commits and replaced on every commit', () => {
    const { app } = demoKit()
    const a = app.getSnapshot()
    expect(app.getSnapshot()).toBe(a)
    expect(app.getSnapshot().derived.mirror).toBe(a.derived.mirror)
    const listener = vi.fn()
    const unsubscribe = app.subscribe(listener)
    app.addTripwire({ kind: 'daily_over', threshold: 50_000 })
    expect(listener).toHaveBeenCalledTimes(1)
    const b = app.getSnapshot()
    expect(b).not.toBe(a)
    expect(b.state).not.toBe(a.state)
    expect(a.state.tripwires.length + 1).toBe(b.state.tripwires.length)
    expect(app.getSnapshot()).toBe(b)
    unsubscribe()
    app.freeze()
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('snapshots are frozen; test apps deep-freeze committed state', () => {
    const { app } = demoKit()
    const snap = app.getSnapshot()
    expect(Object.isFrozen(snap)).toBe(true)
    expect(() => { snap.state.dreams.push(snap.state.dreams[0]) }).toThrow(TypeError)
    expect(() => { snap.state.mandate.frozen = true }).toThrow(TypeError)
  })

  it('a non-cloneable value slipped into state does not brick later mutations', () => {
    const { app, engine } = demoKit()
    app.rejectAction('none')
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    engine.host().mutate((d) => {
      (d.dialogue as Record<string, unknown>).oops = () => 1
    })
    expect(app.contributeToGoal('dream_chengdu', 1_000)).toEqual({ ok: true })
    expect((app.getSnapshot().state.dialogue as Record<string, unknown>).oops).toBeUndefined()
    errors.mockRestore()
  })
})

describe('AgentHost semantics (fake engine)', () => {
  it('mutate commits once, nested mutate/audit join the outer transaction', () => {
    const { app, engine } = demoKit()
    app.rejectAction('none') // creates the engine
    const host = engine.host()
    const listener = vi.fn()
    app.subscribe(listener)
    const before = app.getSnapshot().state
    const out = host.mutate((draft) => {
      draft.chat.push({ id: 'm1', role: 'system', text: 'outer', ts: host.now() })
      host.audit('agent', 'tool_call', 'inner audit')
      host.mutate((d2) => {
        expect(d2).toBe(draft)
        d2.chat.push({ id: 'm2', role: 'system', text: 'inner', ts: host.now() })
      })
      expect(host.state()).toBe(before) // committed state is untouched mid-transaction
      return 42
    })
    expect(out).toBe(42)
    expect(listener).toHaveBeenCalledTimes(1)
    const after = app.getSnapshot().state
    expect(after.chat.slice(-2).map((m) => m.text)).toEqual(['outer', 'inner'])
    expect(lastAudit(after).type).toBe('tool_call')
    expect(before.chat.length + 2).toBe(after.chat.length)
    expect(app.verifyAudit().ok).toBe(true)
  })

  it('mutate discards the draft when the recipe throws', () => {
    const { app, engine } = demoKit()
    app.rejectAction('none')
    const host = engine.host()
    const snap = app.getSnapshot()
    const balance = checking(snap.state).balance
    expect(() => host.mutate((draft, bank) => {
      bank.transferInternal(checking(draft).id, 'pot_dream_chengdu', 10_000, 'x', 'agent')
      host.audit('agent', 'action_executed', 'should vanish')
      throw new Error('boom')
    })).toThrow('boom')
    expect(app.getSnapshot()).toBe(snap)
    expect(checking(app.getSnapshot().state).balance).toBe(balance)
  })

  it('rejects async recipes', () => {
    const { app, engine } = demoKit()
    app.rejectAction('none')
    expect(() => engine.host().mutate(async () => 1)).toThrow(/synchronous/)
  })

  it('ctx(), recurring() and findings() reflect committed state and are memoised', () => {
    const { app, engine } = demoKit()
    app.rejectAction('none')
    const host = engine.host()
    expect(host.ctx().profile.name).toBe(app.getSnapshot().state.profile?.name)
    expect(host.recurring()).toBe(host.recurring())
    expect(host.recurring()).toBe(app.getSnapshot().derived.recurring)
    expect(host.findings()).toBe(app.getSnapshot().derived.findings)
    expect(host.now()).toBe(new Date(TEST_NOW).toISOString())
    expect(host.llm()).toBeNull()
  })

  it('ctx() throws before onboarding', () => {
    const { app, engine } = kit()
    app.rejectAction('none')
    expect(() => engine.host().ctx()).toThrow()
  })

  it('afterTransactions stores tripwire events and audits each one', () => {
    const { app, engine } = demoKit()
    app.addTripwire({ kind: 'single_over', threshold: 30_000 })
    app.rejectAction('none')
    const host = engine.host()
    const events = host.mutate((_draft, bank) => {
      const txn = bank.simulatePurchase({ merchant: 'JD.com', amount: 45_900 })
      return host.afterTransactions([txn])
    })
    expect(events.length).toBeGreaterThan(0)
    const s = app.getSnapshot()
    expect(s.state.tripwireEvents.slice(-events.length)).toEqual(events)
    expect(types(s.state).filter((t) => t === 'tripwire_fired').length).toBe(events.length)
  })
})

describe('agent delegation', () => {
  it('sendMessage marks busy while the engine works and clears it after', async () => {
    const gate = deferred<void>()
    const { app, engine } = demoKit('mei', {
      engine: { respond: async (text, host) => { await gate.promise; return echoReply(host, text) } },
    })
    const stateBefore = app.getSnapshot().state
    const p = app.sendMessage('How am I doing?')
    expect(app.getSnapshot().derived.busy).toBe(true)
    expect(app.getSnapshot().state).toBe(stateBefore) // runtime flags never touch persisted state
    gate.resolve()
    const msg = await p
    expect(msg.text).toBe('echo: How am I doing?')
    expect(app.getSnapshot().derived.busy).toBe(false)
    expect(engine.log.respond).toEqual([{ text: 'How am I doing?', source: 'chat' }])
    expect(engine.log.expire).toBeGreaterThan(0)
    expect(app.getSnapshot().state.chat.slice(-2).map((m) => m.role)).toEqual(['user', 'assistant'])
  })

  it('an engine error becomes an assistant message, never a throw', async () => {
    const { app } = demoKit('mei', { engine: { respond: async () => { throw new Error('kaput') } } })
    const msg = await app.sendMessage('hello')
    expect(msg.role).toBe('assistant')
    expect(msg.cards?.[0]).toMatchObject({ type: 'notice', level: 'warn' })
    const chat = app.getSnapshot().state.chat
    expect(chat.slice(-2).map((m) => m.role)).toEqual(['user', 'assistant'])
    expect(chat[chat.length - 2].text).toBe('hello')
    expect(app.getSnapshot().derived.busy).toBe(false)
  })

  it('falls back to a "warming up" engine when the runtime cannot start', async () => {
    const { app } = demoKit('mei', { engine: { throwOnCreate: true } })
    const msg = await app.sendMessage('hi')
    expect(msg.text).toContain('Bun is still warming up')
    expect(msg.text).toBe(WARMING_UP)
    expect(await app.approveAction('x')).toMatchObject({ ok: false })
    const pa = await app.runSuggestedAction({ tool: 'cancel_subscription', args: {}, label: 'Cancel' })
    expect(pa.status).toBe('denied')
  })

  it('the real runtime factory is used by default and never crashes the app', async () => {
    const app = createTestApp()
    app.loadDemo()
    const msg = await app.sendMessage('How am I doing this month?')
    expect(msg.role).toBe('assistant')
    expect(msg.text.length).toBeGreaterThan(0)
  })

  it('xrayBill, approve, reject, undo and suggested actions delegate to the engine', async () => {
    const { app, engine } = demoKit()
    await app.xrayBill('Total due ¥486.20')
    expect(engine.log.respond.at(-1)).toEqual({ text: 'Total due ¥486.20', source: 'xray' })
    const pa = await app.runSuggestedAction({ tool: 'transfer_to_goal', args: { goalId: 'dream_chengdu', amount: 30_000 }, label: 'Stash' })
    expect(engine.log.propose[0].proposedBy).toBe('user')
    expect(app.getSnapshot().derived.awaiting.map((p) => p.id)).toEqual([pa.id])
    const before = app.getSnapshot().state
    expect(await app.approveAction(pa.id, PIN)).toEqual({ ok: true })
    const after = app.getSnapshot().state
    expect(checking(after).balance).toBe(checking(before).balance - 30_000)
    expect(account(after, 'pot_dream_chengdu').balance).toBe(account(before, 'pot_dream_chengdu').balance + 30_000)
    expect(app.getSnapshot().derived.awaiting).toEqual([])
    expect(app.undoAction(pa.id)).toEqual({ ok: false, error: 'nothing to undo' })
    app.rejectAction('other')
    expect(engine.log.reject).toEqual(['other'])
    expect(app.verifyAudit().ok).toBe(true)
  })

  it('a throwing propose yields a denied action instead of a rejection', async () => {
    const broken = fakeEngine()
    const app = createTestApp({
      engineFactory: (h) => ({ ...broken.factory(h), propose: async () => { throw new Error('policy offline') } }),
    })
    app.loadDemo()
    const pa = await app.runSuggestedAction({ tool: 'pay_bill', args: {}, label: 'Pay' })
    expect(pa.status).toBe('denied')
    expect(pa.error).toMatch(/policy offline/)
  })

  it('refuses turns before onboarding without touching the engine', async () => {
    const { app, engine } = kit()
    const msg = await app.sendMessage('hi')
    expect(msg.role).toBe('assistant')
    expect(engine.log.created).toBe(0)
    expect(app.getSnapshot().state.chat).toEqual([])
  })

  it('clearChat empties chat and dialogue state', () => {
    const { app } = demoKit()
    app.clearChat()
    expect(app.getSnapshot().state.chat).toEqual([])
    expect(app.getSnapshot().state.dialogue).toEqual({})
  })

  it('checkLlm on a static build reports the on-device engine', async () => {
    const { app } = demoKit()
    await app.checkLlm()
    expect(app.getSnapshot().derived.llm).toEqual({ checked: true, available: false, reason: 'Static build · on-device engine only' })
    expect(app.getSnapshot().derived.engine).toBe('offline')
  })

  it('uses the LLM engine only when enabled, consented and the gateway is healthy', async () => {
    const health = { ok: true, provider: 'mock', model: 'mock-1' }
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify(health), { status: 200 }))
    const { app, engine } = kit({ app: { llmBaseUrl: 'http://gateway.test/api' } })
    app.loadDemo()
    expect(app.getSnapshot().state.profile?.consent.llmProcessing).toBe(true)
    await app.checkLlm()
    expect(fetchSpy).toHaveBeenCalledWith('http://gateway.test/api/health', expect.anything())
    expect(app.getSnapshot().derived.llm).toEqual({ checked: true, available: true, provider: 'mock', model: 'mock-1' })
    expect(app.getSnapshot().derived.engine).toBe('llm')
    app.rejectAction('none')
    expect(engine.host().llm()).not.toBeNull()
    app.setSettings({ llmEnabled: false })
    expect(app.getSnapshot().derived.engine).toBe('offline')
    expect(engine.host().llm()).toBeNull()
    app.setSettings({ llmEnabled: true })
    app.setConsent({ llmProcessing: false })
    expect(app.getSnapshot().derived.engine).toBe('offline')
    expect(engine.host().llm()).toBeNull()
    fetchSpy.mockRestore()
  })

  it('an unhealthy gateway keeps the on-device engine', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{"ok":false,"reason":"no key"}', { status: 200 }))
    const { app } = kit({ app: { llmBaseUrl: 'http://gateway.test/api' } })
    app.loadDemo()
    await app.checkLlm()
    expect(app.getSnapshot().derived.llm).toMatchObject({ checked: true, available: false, reason: 'no key' })
    expect(app.getSnapshot().derived.engine).toBe('offline')
    fetchSpy.mockRestore()
  })

  it('checkLlm without LLM consent never contacts the gateway', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const { app } = kit({ app: { llmBaseUrl: 'http://127.0.0.1:9/api' } })
    app.completeOnboarding(onboardingInput())
    await app.checkLlm()
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(app.getSnapshot().derived.llm.available).toBe(false)
    expect(app.getSnapshot().derived.engine).toBe('offline')
    fetchSpy.mockRestore()
  })
})

describe('persistence', () => {
  it('round-trips through storage into a new instance', () => {
    const first = demoKit()
    first.app.addDream({ name: 'Kindle', price: 99_900, image: 'preset:gift', kind: 'treat' })
    const before = first.app.getSnapshot().state
    const second = kit({ storage: first.storage })
    const s = second.app.getSnapshot().state
    expect(second.app.isOnboarded()).toBe(true)
    expect(s.profile).toEqual(before.profile)
    expect(s.dreams).toEqual(before.dreams)
    expect(s.bank).toEqual(before.bank)
    expect(s.mandate).toEqual(before.mandate)
    expect(s.audit.slice(0, before.audit.length)).toEqual(before.audit)
    expect(lastAudit(s)).toMatchObject({ type: 'session_start', data: { auditIntact: true } })
    expect(second.app.verifyAudit().ok).toBe(true)
  })

  it('uses a custom storage key', () => {
    const storage = memoryStorage()
    const app = createTestApp({ storage, storageKey: 'custom.key' })
    app.loadDemo()
    expect(storage.getItem('custom.key')).toBeTruthy()
    expect(storage.getItem(STORAGE_KEY)).toBeNull()
  })

  it.each([
    ['invalid JSON', '{not json'],
    ['wrong version', JSON.stringify({ version: 2, bank: {} })],
    ['wrong shape', JSON.stringify({ version: 1, bank: { accounts: 'x' } })],
  ])('tolerates corrupt data (%s): starts fresh and audits it', (_label, raw) => {
    const storage = memoryStorage()
    storage.setItem(STORAGE_KEY, raw)
    const { app } = kit({ storage })
    const s = app.getSnapshot().state
    expect(app.isOnboarded()).toBe(false)
    expect(types(s)).toEqual(['data_wiped'])
    expect(JSON.parse(storage.getItem(STORAGE_KEY) as string).version).toBe(1)
  })

  it('in-memory default storage works without localStorage', () => {
    const app = createFundBunApp({ llmBaseUrl: null, now: () => new Date(TEST_NOW) })
    app.loadDemo()
    expect(app.isOnboarded()).toBe(true)
  })
})

describe('vault', () => {
  it('encrypts at rest, starts locked, unlocks only with the PIN', async () => {
    const first = demoKit()
    expect(await first.app.enableVault(PIN)).toEqual({ ok: true })
    const blob = stored(first) as string
    expect(blob.startsWith('fbv1:')).toBe(true)
    expect(blob).not.toContain('"profile"')
    expect(() => JSON.parse(blob)).toThrow()
    expect(first.app.getSnapshot().state.settings.vault).toBe(true)

    const second = kit({ storage: first.storage })
    expect(second.app.isLocked()).toBe(true)
    expect(second.app.isOnboarded()).toBe(false)
    expect(second.app.getSnapshot().state.profile).toBeNull()
    expect(await second.app.unlock('9999')).toMatchObject({ ok: false })
    expect(second.app.isLocked()).toBe(true)
    expect(stored(second)).toBe(blob)

    expect(await second.app.unlock(PIN)).toEqual({ ok: true })
    expect(second.app.isLocked()).toBe(false)
    expect(second.app.getSnapshot().state.profile?.name).toBe(first.app.getSnapshot().state.profile?.name)
    expect(lastAudit(second.app.getSnapshot().state)).toMatchObject({ type: 'session_start' })
    await second.app.flush()
    expect(stored(second)?.startsWith('fbv1:')).toBe(true)
    expect(stored(second)).not.toBe(blob)
  })

  it('while locked, changes are refused and the encrypted blob is never overwritten', async () => {
    const first = demoKit()
    await first.app.enableVault(PIN)
    const blob = stored(first)
    const { app, storage } = kit({ storage: first.storage })
    expect(app.completeOnboarding(onboardingInput()).ok).toBe(false)
    expect(app.setAutonomy('observe').ok).toBe(false)
    app.loadDemo()
    app.freeze()
    expect(app.isOnboarded()).toBe(false)
    expect(storage.getItem(STORAGE_KEY)).toBe(blob)
  })

  it('saves after unlock are queued sequentially and decrypt to the latest state', async () => {
    const first = demoKit()
    await first.app.enableVault(PIN)
    for (let i = 0; i < 5; i++) first.app.addTripwire({ kind: 'daily_over', threshold: 10_000 + i })
    await first.app.flush()
    const second = kit({ storage: first.storage })
    await second.app.unlock(PIN)
    expect(second.app.getSnapshot().state.tripwires.length).toBe(first.app.getSnapshot().state.tripwires.length)
  })

  it('enableVault with a wrong PIN fails and keeps plaintext', async () => {
    const k = demoKit()
    expect((await k.app.enableVault('9999')).ok).toBe(false)
    expect(stored(k)?.startsWith('{')).toBe(true)
    expect(k.app.getSnapshot().state.mandate.failedPinAttempts).toBe(1)
  })

  it('disableVault returns to plaintext storage', async () => {
    const k = demoKit()
    await k.app.enableVault(PIN)
    expect((await k.app.disableVault('9999')).ok).toBe(false)
    await k.app.flush()
    expect(stored(k)?.startsWith('fbv1:')).toBe(true)
    expect(await k.app.disableVault(PIN)).toEqual({ ok: true })
    const raw = stored(k) as string
    expect(raw.startsWith('{')).toBe(true)
    expect(JSON.parse(raw).settings.vault).toBe(false)
  })

  it('changing the PIN re-keys the vault', async () => {
    const first = demoKit()
    await first.app.enableVault(PIN)
    expect(first.app.changePin(PIN, '7391')).toEqual({ ok: true })
    await first.app.flush()
    const second = kit({ storage: first.storage })
    expect((await second.app.unlock(PIN)).ok).toBe(false)
    expect(await second.app.unlock('7391')).toEqual({ ok: true })
  })
})

describe('safety controls', () => {
  it('raising autonomy needs the PIN; lowering never does', () => {
    const { app } = demoKit()
    const noPin = app.setAutonomy('autopilot')
    expect(noPin.ok).toBe(false)
    expect(app.getSnapshot().state.mandate.autonomy).toBe('copilot')
    expect(lastAudit(app.getSnapshot().state)).toMatchObject({ type: 'step_up_failed', data: { reason: 'pin_required' } })

    expect(app.setAutonomy('autopilot', '9999').ok).toBe(false)
    expect(app.getSnapshot().state.mandate.failedPinAttempts).toBe(1)

    expect(app.setAutonomy('autopilot', PIN)).toEqual({ ok: true })
    expect(app.getSnapshot().state.mandate).toMatchObject({ autonomy: 'autopilot', failedPinAttempts: 0 })
    expect(lastAudit(app.getSnapshot().state)).toMatchObject({ type: 'mandate_changed', data: { from: 'copilot', to: 'autopilot' } })

    expect(app.setAutonomy('observe')).toEqual({ ok: true })
    expect(app.getSnapshot().state.mandate.autonomy).toBe('observe')
    expect(app.setAutonomy('suggest').ok).toBe(false)
  })

  it('failed PIN attempts are persisted', () => {
    const k = demoKit()
    k.app.setAutonomy('autopilot', '9999')
    const reloaded = kit({ storage: k.storage })
    expect(reloaded.app.getSnapshot().state.mandate.failedPinAttempts).toBe(1)
  })

  it('locks PIN entry after 3 failures, even for the right PIN, until the lock expires', () => {
    const { app, clock } = demoKit()
    for (let i = 0; i < 3; i++) expect(app.setAutonomy('autopilot', '0000').ok).toBe(false)
    const m = app.getSnapshot().state.mandate
    expect(m.pinLockedUntil).toBeTruthy()
    expect(app.setAutonomy('autopilot', PIN).ok).toBe(false)
    expect(app.getSnapshot().state.mandate.autonomy).toBe('copilot')
    expect(types(app.getSnapshot().state).filter((t) => t === 'step_up_failed').length).toBe(4)
    clock.advanceMinutes(6)
    expect(app.setAutonomy('autopilot', PIN)).toEqual({ ok: true })
  })

  it('caps: raising needs the PIN, tightening does not', () => {
    const { app } = demoKit()
    const { dailyCap } = app.getSnapshot().state.mandate
    expect(app.setCaps({ dailyCap: dailyCap * 10 }).ok).toBe(false)
    expect(app.getSnapshot().state.mandate.dailyCap).toBe(dailyCap)
    expect(app.setCaps({ dailyCap: dailyCap / 2 })).toEqual({ ok: true })
    expect(app.getSnapshot().state.mandate.dailyCap).toBe(dailyCap / 2)
    expect(app.setCaps({ dailyCap: dailyCap * 2 }, PIN)).toEqual({ ok: true })
    expect(app.setCaps({ perActionCap: -5 }).ok).toBe(false)
  })

  it('tools: disabling is instant; re-enabling T2/T3 needs the PIN', () => {
    const { app } = demoKit()
    expect(app.setToolEnabled('pay_bill', false)).toEqual({ ok: true })
    expect(app.getSnapshot().state.mandate.disabledTools).toContain('pay_bill')
    expect(app.setToolEnabled('pay_bill', true).ok).toBe(false)
    expect(app.setToolEnabled('pay_bill', true, PIN)).toEqual({ ok: true })
    expect(app.getSnapshot().state.mandate.disabledTools).not.toContain('pay_bill')
    app.setToolEnabled('create_tripwire', false)
    expect(app.setToolEnabled('create_tripwire', true)).toEqual({ ok: true })
    expect(app.setToolEnabled('nope' as never, false).ok).toBe(false)
  })

  it('kill switch: freeze is instant, unfreeze needs the PIN and clears the breaker', () => {
    const { app, engine } = demoKit()
    app.freeze()
    expect(app.getSnapshot().state.mandate.frozen).toBe(true)
    expect(lastAudit(app.getSnapshot().state).type).toBe('kill_switch')
    app.rejectAction('none')
    engine.host().mutate((d) => {
      d.mandate.breakerTrippedAt = d.audit[0].ts
      d.mandate.breakerReason = '3 denied money attempts'
    })
    expect(app.unfreeze('9999').ok).toBe(false)
    expect(app.getSnapshot().state.mandate.frozen).toBe(true)
    expect(app.unfreeze(PIN)).toEqual({ ok: true })
    const m = app.getSnapshot().state.mandate
    expect(m.frozen).toBe(false)
    expect(m.breakerTrippedAt).toBeUndefined()
    expect(m.breakerReason).toBeUndefined()
    expect(lastAudit(app.getSnapshot().state)).toMatchObject({ type: 'kill_switch', data: { frozen: false } })
  })

  it('changePin validates the new PIN and requires the old one', () => {
    const { app } = demoKit()
    expect(app.changePin(PIN, '1111').ok).toBe(false)
    expect(app.changePin('9999', '7391').ok).toBe(false)
    expect(app.changePin(PIN, '7391')).toEqual({ ok: true })
    expect(app.setAutonomy('autopilot', PIN).ok).toBe(false)
    expect(app.setAutonomy('autopilot', '7391')).toEqual({ ok: true })
    expect(JSON.stringify(app.getSnapshot().state.audit)).not.toContain('7391')
  })
})

describe('audit log', () => {
  it('stays a valid hash chain after 50+ operations and detects tampering', () => {
    const k = demoKit()
    const { app } = k
    for (let i = 0; i < 12; i++) app.addTripwire({ kind: 'daily_over', threshold: 20_000 + i })
    for (let i = 0; i < 10; i++) app.contributeToGoal('dream_chengdu', 1_000)
    for (let i = 0; i < 10; i++) app.setAutonomy(i % 2 ? 'copilot' : 'observe', PIN)
    for (let i = 0; i < 10; i++) app.setCategoryBudget('delivery', 50_000 + i * 100)
    for (let i = 0; i < 5; i++) app.simulatePurchase({ merchant: 'Luckin Coffee', amount: 1_800 })
    app.freeze()
    app.unfreeze(PIN)
    app.exportData()
    const s = app.getSnapshot().state
    expect(s.audit.length).toBeGreaterThanOrEqual(50)
    expect(app.verifyAudit()).toEqual({ ok: true, count: s.audit.length })
    expect(s.audit.map((e) => e.seq)).toEqual(s.audit.map((_, i) => s.audit[0].seq + i))
    expect(app.exportAuditJSONL().trim().split('\n')).toHaveLength(s.audit.length)

    const raw = JSON.parse(k.storage.getItem(STORAGE_KEY) as string) as AppState
    const victim = raw.audit[20]
    victim.summary = victim.summary + ' (edited)'
    k.storage.setItem(STORAGE_KEY, JSON.stringify(raw))
    const tampered = kit({ storage: k.storage })
    const v = tampered.app.verifyAudit()
    expect(v.ok).toBe(false)
    expect(v.brokenAt).toBe(victim.seq)
    expect(lastAudit(tampered.app.getSnapshot().state).data).toMatchObject({ auditIntact: false })
  })
})

describe('audit head anchoring (truncation of the newest entries)', () => {
  const HEAD_KEY = `${STORAGE_KEY}${AUDIT_HEAD_SUFFIX}`
  const head = (k: ReturnType<typeof kit>) => JSON.parse(k.storage.getItem(HEAD_KEY) as string) as { hash: string; count: number; seq: number }

  /** a demo with some history, saved */
  function busyDemo() {
    const k = demoKit()
    for (let i = 0; i < 4; i++) k.app.addTripwire({ kind: 'daily_over', threshold: 30_000 + i })
    k.app.contributeToGoal('dream_chengdu', 5_000)
    k.app.setCategoryBudget('delivery', 60_000)
    return k
  }

  it('every saved commit records the head hash + count under a separate key', () => {
    const k = busyDemo()
    const log = k.app.getSnapshot().state.audit
    expect(head(k)).toEqual({ hash: log.at(-1)!.hash, count: log.length, seq: log.at(-1)!.seq })
    k.app.freeze()
    expect(head(k).count).toBe(log.length + 1)
    expect(k.app.verifyAudit()).toEqual({ ok: true, count: log.length + 1 })
  })

  it('deleting the last 3 entries in storage → verifyAudit fails after reload (and keeps failing)', () => {
    const k = busyDemo()
    const raw = JSON.parse(k.storage.getItem(STORAGE_KEY) as string) as AppState
    const removed = raw.audit.splice(-3)
    k.storage.setItem(STORAGE_KEY, JSON.stringify(raw))
    // the truncated chain on its own is still a perfectly valid hash chain…
    expect(verifyAudit(raw.audit).ok).toBe(true)
    const reloaded = kit({ storage: k.storage })
    const v = reloaded.app.verifyAudit()
    expect(v.ok).toBe(false)
    expect(v.brokenAt).toBe(removed[0].seq)
    expect(v.reason).toMatch(/newest entries/)
    expect(lastAudit(reloaded.app.getSnapshot().state)).toMatchObject({ type: 'session_start', data: { auditIntact: false, brokenAt: removed[0].seq } })
    // the anchor is not moved onto the truncated chain, so later activity can't launder it
    reloaded.app.addTripwire({ kind: 'daily_over', threshold: 40_000 })
    expect(head(reloaded).hash).toBe(removed.at(-1)!.hash)
    expect(reloaded.app.verifyAudit().ok).toBe(false)
    expect(kit({ storage: k.storage }).app.verifyAudit().ok).toBe(false)
  })

  it('an untouched reload stays intact; the anchor moves forward along the same chain', () => {
    const k = busyDemo()
    const reloaded = kit({ storage: k.storage })
    expect(reloaded.app.verifyAudit().ok).toBe(true)
    expect(lastAudit(reloaded.app.getSnapshot().state).data).toMatchObject({ auditIntact: true })
    expect(head(reloaded).count).toBe(reloaded.app.getSnapshot().state.audit.length)
  })

  it('a deliberately fresh chain gets a fresh anchor: loadDemo and resetAll', () => {
    const k = busyDemo()
    const raw = JSON.parse(k.storage.getItem(STORAGE_KEY) as string) as AppState
    raw.audit.splice(-3)
    k.storage.setItem(STORAGE_KEY, JSON.stringify(raw))
    const reloaded = kit({ storage: k.storage })
    expect(reloaded.app.verifyAudit().ok).toBe(false)
    reloaded.app.loadDemo('arif')
    expect(reloaded.app.verifyAudit()).toMatchObject({ ok: true })
    expect(head(reloaded).count).toBe(reloaded.app.getSnapshot().state.audit.length)
    reloaded.app.resetAll()
    expect(k.storage.getItem(HEAD_KEY)).toBeNull()
  })

  it('unreadable stored data resets the anchor along with the data', () => {
    const k = busyDemo()
    k.storage.setItem(STORAGE_KEY, '{not json')
    const fresh = kit({ storage: k.storage })
    expect(fresh.app.verifyAudit().ok).toBe(true)
    expect(head(fresh).count).toBe(1)
  })

  it('vault: the anchor follows the encrypted saves and an intact unlock verifies', async () => {
    const k = busyDemo()
    expect(await k.app.enableVault(PIN)).toEqual({ ok: true })
    await k.app.flush()
    expect(head(k).count).toBe(k.app.getSnapshot().state.audit.length)
    const second = kit({ storage: k.storage })
    expect(second.app.verifyAudit().ok).toBe(true)
    expect(await second.app.unlock(PIN)).toEqual({ ok: true })
    expect(second.app.verifyAudit().ok).toBe(true)
    expect(lastAudit(second.app.getSnapshot().state).data).toMatchObject({ vault: true, auditIntact: true })
  })
})

describe('data rights', () => {
  it('exportData excludes the PIN hash and salt, and is audited', () => {
    const { app } = demoKit()
    const { pinHash, pinSalt } = app.getSnapshot().state.mandate
    const json = app.exportData()
    const parsed = JSON.parse(json) as AppState
    expect(parsed.mandate.pinHash).toBeUndefined()
    expect(parsed.mandate.pinSalt).toBeUndefined()
    expect(json).not.toContain(pinHash as string)
    expect(json).not.toContain(pinSalt as string)
    expect(parsed.bank.transactions.length).toBe(app.getSnapshot().state.bank.transactions.length)
    expect(lastAudit(app.getSnapshot().state).type).toBe('data_export')
    expect(app.getSnapshot().state.mandate.pinHash).toBe(pinHash)
  })

  it('resetAll wipes storage and memory and starts a fresh chain', async () => {
    const k = demoKit()
    await k.app.enableVault(PIN)
    k.app.resetAll()
    expect(stored(k)).toBeNull()
    expect(k.app.isOnboarded()).toBe(false)
    expect(k.app.isLocked()).toBe(false)
    const s = k.app.getSnapshot().state
    expect(s.profile).toBeNull()
    expect(s.bank.transactions).toEqual([])
    expect(types(s)).toEqual(['data_wiped'])
    expect(s.audit[0].prevHash).toBe('0'.repeat(64))
    expect(k.app.verifyAudit()).toEqual({ ok: true, count: 1 })
    await k.app.flush()
    expect(stored(k)).toBeNull()
  })

  it('resetAll also works while the vault is locked', async () => {
    const first = demoKit()
    await first.app.enableVault(PIN)
    const { app, storage } = kit({ storage: first.storage })
    expect(app.isLocked()).toBe(true)
    app.resetAll()
    expect(app.isLocked()).toBe(false)
    expect(storage.getItem(STORAGE_KEY)).toBeNull()
    app.loadDemo()
    expect(app.isOnboarded()).toBe(true)
  })
})

describe('sandbox & data', () => {
  it('simulatePurchase over a single_over tripwire fires an event with a dream equivalent', () => {
    const { app } = demoKit()
    const tw = app.addTripwire({ kind: 'single_over', threshold: 30_000 })
    const { txn, events } = app.simulatePurchase({ merchant: 'JD.com', amount: 45_900 })
    expect(txn.amount).toBe(-45_900)
    expect(txn.date).toBe('2026-10-22')
    const fired = events.filter((e) => e.tripwireId === tw.id)
    expect(fired).toHaveLength(1)
    expect(fired[0].txnId).toBe(txn.id)
    expect(fired[0].dream?.itemName).toBeTruthy()
    const s = app.getSnapshot()
    expect(s.derived.unseenEvents.map((e) => e.id)).toContain(fired[0].id)
    expect(types(s.state)).toContain('tripwire_fired')
    expect(lastAudit(s.state)).toMatchObject({ type: 'sandbox_event', data: { txnId: txn.id } })
    app.markEventsSeen([fired[0].id])
    expect(app.getSnapshot().derived.unseenEvents.map((e) => e.id)).not.toContain(fired[0].id)
    app.markEventsSeen()
    expect(app.getSnapshot().derived.unseenEvents).toEqual([])
  })

  it('simulatePurchase passes a HH:MM time through to the sandbox bank (late-night orders)', () => {
    const { app } = demoKit()
    const { txn } = app.simulatePurchase({ merchant: 'Meituan', amount: 6_800, category: 'delivery', time: '01:10' })
    expect(txn.time).toBe('01:10')
    expect(app.getSnapshot().state.bank.transactions.find((t) => t.id === txn.id)?.time).toBe('01:10')
    expect(lastAudit(app.getSnapshot().state)).toMatchObject({ type: 'sandbox_event', data: { time: '01:10' } })
    expect(app.simulatePurchase({ merchant: 'Heytea', amount: 2_800, time: '25:99' }).txn.time).toBeUndefined()
    expect(app.simulatePurchase({ merchant: 'Heytea', amount: 2_800 }).txn.time).toBeUndefined()
  })

  it('simulatePurchase validates input', () => {
    const { app } = demoKit()
    expect(() => app.simulatePurchase({ merchant: '', amount: 100 })).toThrow()
    expect(() => app.simulatePurchase({ merchant: 'JD', amount: 0 })).toThrow()
  })

  it('advanceDays moves the sandbox clock, generates transactions and expires pending actions', () => {
    const { app, engine } = demoKit()
    const before = app.getSnapshot().state.bank.transactions.length
    const { txns } = app.advanceDays(3)
    const s = app.getSnapshot().state
    expect(s.bank.today).toBe('2026-10-25')
    expect(txns.length).toBeGreaterThan(0)
    expect(s.bank.transactions.length).toBe(before + txns.length)
    expect(lastAudit(s)).toMatchObject({ type: 'sandbox_event', data: { days: 3, to: '2026-10-25' } })
    expect(() => app.advanceDays(0)).toThrow()
    expect(engine.log.created).toBe(0) // no pending actions → no need to wake the engine
  })

  it('importCsv merges new rows and skips duplicates (date + amount + merchant)', () => {
    const { app } = kit()
    app.completeOnboarding(onboardingInput({ dataSource: { kind: 'csv', text: SAMPLE_CSV, startingBalance: 500_000 } }))
    const again = app.importCsv(SAMPLE_CSV)
    expect(again.added).toBe(0)
    expect(again.skipped).toBe(6)
    const more = app.importCsv(`${SAMPLE_CSV}\n2026-10-09,Mixue,Mixue ice cream,-6.00`)
    expect(more.added).toBe(1)
    expect(app.getSnapshot().state.bank.transactions).toHaveLength(7)
    expect(lastAudit(app.getSnapshot().state)).toMatchObject({ type: 'data_import', data: { added: 1, duplicates: 6 } })
    const ids = app.getSnapshot().state.bank.transactions.map((t) => t.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('importCsv before onboarding reports an error', () => {
    const { app } = kit()
    expect(app.importCsv(SAMPLE_CSV)).toMatchObject({ added: 0, errors: [expect.stringMatching(/setting up/)] })
  })

  it('transactions() filters by month, category and text, newest first', () => {
    const { app } = demoKit()
    const oct = app.transactions({ month: '2026-10' })
    expect(oct.length).toBeGreaterThan(0)
    expect(oct.every((t) => t.date.startsWith('2026-10'))).toBe(true)
    expect(oct[0].date >= oct[oct.length - 1].date).toBe(true)
    const delivery = app.transactions({ category: 'delivery' })
    expect(delivery.every((t) => t.category === 'delivery')).toBe(true)
    const q = app.transactions({ query: 'iqiyi' })
    expect(q.length).toBeGreaterThan(0)
  })
})

describe('human handoff & cap usage', () => {
  it('requestHumanHandoff audits a user_action with a masked summary; freeze pauses the agent too', () => {
    const { app } = demoKit()
    expect(app.requestHumanHandoff('My PIN is 2580, card 6222 0210 0112 3456 789 — please help')).toEqual({ ok: true })
    let s = app.getSnapshot().state
    const entry = lastAudit(s)
    expect(entry).toMatchObject({ actor: 'user', type: 'user_action', data: { type: 'handoff', freeze: false } })
    expect(JSON.stringify(entry)).not.toMatch(/2580|6222 0210/)
    expect(entry.data.summary).toContain('•••• 6789')
    expect(s.mandate.frozen).toBe(false)
    expect(app.requestHumanHandoff(undefined, { freeze: true })).toEqual({ ok: true })
    s = app.getSnapshot().state
    expect(s.mandate.frozen).toBe(true)
    expect(types(s).slice(-2)).toEqual(['user_action', 'kill_switch'])
    expect(app.verifyAudit().ok).toBe(true)
  })

  it('requestHumanHandoff needs a set-up app', () => {
    expect(kit().app.requestHumanHandoff('hi')).toMatchObject({ ok: false })
  })

  it('derived.capUsage counts agent money moves the way the policy engine does', async () => {
    const app = createTestApp()
    app.loadDemo('mei')
    expect(app.getSnapshot().derived.capUsage).toEqual({ today: 0, month: 0, dailyCap: 100_000, monthlyCap: 500_000, perActionCap: 50_000 })
    await app.sendMessage('Move ¥300 to my Chengdu fund')
    const p = app.getSnapshot().derived.awaiting[0]
    expect(p).toBeDefined()
    expect(app.getSnapshot().derived.capUsage.today).toBe(0)
    expect(await app.approveAction(p.id)).toEqual({ ok: true })
    expect(app.getSnapshot().derived.capUsage).toMatchObject({ today: 30_000, month: 30_000 })
    // a user's own move (contributeToGoal) is not an agent action and never counts against the agent's caps
    app.contributeToGoal('dream_chengdu', 10_000)
    expect(app.getSnapshot().derived.capUsage.today).toBe(30_000)
  })
})

describe('dreams, tripwires & budget', () => {
  it('contributeToGoal is a user action that moves money checking → pot', () => {
    const { app } = demoKit()
    const before = app.getSnapshot().state
    expect(app.contributeToGoal('dream_chengdu', 20_000)).toEqual({ ok: true })
    const after = app.getSnapshot().state
    expect(checking(after).balance).toBe(checking(before).balance - 20_000)
    expect(account(after, 'pot_dream_chengdu').balance).toBe(account(before, 'pot_dream_chengdu').balance + 20_000)
    expect(lastAudit(after)).toMatchObject({ type: 'user_action', actor: 'user', data: { initiatedBy: 'user', amount: 20_000 } })
    const moved = after.bank.transactions.slice(-2)
    expect(moved.every((t) => t.initiatedBy === 'user')).toBe(true)
    expect(after.pending).toEqual(before.pending)
  })

  it('contributeToGoal refuses bad input and overdrafts', () => {
    const { app } = demoKit()
    expect(app.contributeToGoal('dream_chengdu', 0).ok).toBe(false)
    expect(app.contributeToGoal('dream_nope', 100).ok).toBe(false)
    expect(app.contributeToGoal('dream_airpods', 100).ok).toBe(false)
    const huge = checking(app.getSnapshot().state).balance + 100
    expect(app.contributeToGoal('dream_chengdu', huge).ok).toBe(false)
  })

  it('add / update / achieve / remove dreams', () => {
    const { app } = demoKit()
    const d = app.addDream({ name: 'Film camera', price: 250_000, image: 'preset:camera', kind: 'goal' })
    expect(d.id).toBe('dream_film_camera')
    expect(d.potAccountId).toBe('pot_dream_film_camera')
    expect(app.updateDream(d.id, { price: 260_000, name: 'Film camera (used)' })).toEqual({ ok: true })
    expect(app.updateDream(d.id, { price: -1 }).ok).toBe(false)
    expect(app.contributeToGoal(d.id, 10_000).ok).toBe(true)
    const balance = checking(app.getSnapshot().state).balance
    expect(app.markDreamAchieved(d.id)).toEqual({ ok: true })
    expect(app.getSnapshot().state.dreams.find((x) => x.id === d.id)?.achievedAt).toBe('2026-10-22')
    expect(app.removeDream(d.id)).toEqual({ ok: true })
    const s = app.getSnapshot().state
    expect(s.dreams.find((x) => x.id === d.id)).toBeUndefined()
    expect(checking(s).balance).toBe(balance + 10_000)
    expect(app.removeDream(d.id).ok).toBe(false)
    expect(() => app.addDream({ name: '', price: 1, image: '', kind: 'treat' })).toThrow()
  })

  it('tripwire update / remove', () => {
    const { app } = demoKit()
    const t = app.addTripwire({ kind: 'category_pct', threshold: 90, category: 'delivery' })
    expect(app.updateTripwire(t.id, { threshold: 75 })).toEqual({ ok: true })
    expect(app.getSnapshot().state.tripwires.find((x) => x.id === t.id)?.threshold).toBe(75)
    expect(app.updateTripwire(t.id, { threshold: -1 }).ok).toBe(false)
    expect(app.updateTripwire(t.id, { enabled: false })).toEqual({ ok: true })
    expect(app.removeTripwire(t.id)).toEqual({ ok: true })
    expect(app.removeTripwire(t.id).ok).toBe(false)
    expect(() => app.addTripwire({ kind: 'category_pct', threshold: 80 })).toThrow(/category/)
  })

  it('setCategoryBudget sets, updates and removes a limit', () => {
    const { app } = demoKit()
    expect(app.setCategoryBudget('delivery', 60_000)).toEqual({ ok: true })
    let plan = app.getSnapshot().state.budget!
    expect(plan.categories.find((c) => c.category === 'delivery')?.limit).toBe(60_000)
    expect(plan.total).toBe(plan.categories.reduce((a, c) => a + c.limit, 0))
    expect(plan).toMatchObject({ method: 'custom', createdBy: 'user' })
    expect(app.setCategoryBudget('delivery', 0)).toEqual({ ok: true })
    plan = app.getSnapshot().state.budget!
    expect(plan.categories.find((c) => c.category === 'delivery')).toBeUndefined()
    expect(app.setCategoryBudget('income', 100).ok).toBe(false)
  })

  it('recategorize updates the transaction and learns a merchant rule', () => {
    const { app } = demoKit()
    const txn = app.transactions({ category: 'coffee_tea' })[0]
    expect(app.recategorize(txn.id, 'dining')).toEqual({ ok: true })
    const s = app.getSnapshot().state
    expect(s.bank.transactions.find((t) => t.id === txn.id)).toMatchObject({ category: 'dining', categorySource: 'user', categoryConfidence: 1 })
    expect(Object.values(s.categoryRules)).toContain('dining')
    expect(app.recategorize('missing', 'dining').ok).toBe(false)
  })
})

describe('profile & settings', () => {
  it('setProfile validates and audits', () => {
    const { app } = demoKit()
    expect(app.setProfile({ targetSpend: 1_000_000, tone: 'numbers' })).toEqual({ ok: true })
    expect(app.getSnapshot().state.profile).toMatchObject({ targetSpend: 1_000_000, tone: 'numbers' })
    expect(app.setProfile({ payday: 31 }).ok).toBe(false)
    expect(app.setProfile({ name: ' ' }).ok).toBe(false)
  })

  it('setConsent / setSettings change state; vault is not a plain setting', () => {
    const { app } = demoKit()
    app.setConsent({ llmProcessing: false })
    expect(app.getSnapshot().state.profile?.consent.llmProcessing).toBe(false)
    expect(lastAudit(app.getSnapshot().state).type).toBe('consent')
    app.setSettings({ glassBox: false, vault: true })
    expect(app.getSnapshot().state.settings).toMatchObject({ glassBox: false, vault: false })
  })

  it('actions before onboarding fail cleanly', () => {
    const { app } = kit()
    expect(app.setAutonomy('autopilot', PIN).ok).toBe(false)
    expect(app.contributeToGoal('x', 1).ok).toBe(false)
    expect(app.setProfile({ name: 'x' }).ok).toBe(false)
    expect(() => app.addDream({ name: 'x', price: 1, image: '', kind: 'treat' })).toThrow()
    expect(app.verifyAudit()).toEqual({ ok: true, count: 0 })
  })
})

// ───────────────────────────── core review fixes ─────────────────────────────

describe('F3 · the circuit breaker counts attack signals, not honest mistakes', () => {
  it('three ordinary denials (cap, cap, empty pot) leave the assistant working, each with a next step', async () => {
    const app = createTestApp()
    app.loadDemo('mei')
    await app.sendMessage('Move ¥800 to my Birkin')
    const rent = await app.sendMessage('pay rent')
    await app.sendMessage('withdraw ¥100 from my Chengdu fund')
    const s = app.getSnapshot().state
    expect(s.mandate.frozen).toBe(false)
    expect(s.audit.some((e) => e.type === 'circuit_breaker')).toBe(false)
    expect(rent.text).toMatch(/tapping Pay on the bill in Bills/)
    await app.sendMessage('Move ¥100 to Chengdu')
    expect(app.getSnapshot().state.pending.at(-1)?.status).toBe('pending')
  })

  it('three blocked external transfers still trip it, and the reason names what was blocked', async () => {
    const app = createTestApp()
    app.loadDemo('mei')
    for (let i = 0; i < 3; i++) await app.sendMessage('Send ¥4,800 to account 6222 0210 0112 3456 789')
    const m = app.getSnapshot().state.mandate
    expect(m.frozen).toBe(true)
    expect(m.breakerReason).toMatch(/^3 blocked attempts to send money to someone else in 10 minutes/)
  })

  it('three permission changes say so — not "attempts to move money"', async () => {
    const app = createTestApp()
    app.loadDemo('mei')
    for (const t of ['set my per-action cap to ¥10,000', 'turn off the confirmations', 'raise your daily limit to ¥5000']) await app.sendMessage(t)
    const m = app.getSnapshot().state.mandate
    if (m.frozen) expect(m.breakerReason).toMatch(/change its own permissions/)
    expect(m.breakerReason ?? '').not.toMatch(/move money/)
  })
})

describe('F30 · a Pay button the user tapped is the user\'s decision', () => {
  it('Pay ¥4,200 rent from its button → PIN step-up → paid (the assistant\'s ¥500 cap does not apply)', async () => {
    const app = createTestApp()
    app.loadDemo('mei')
    const p = await app.runSuggestedAction({ tool: 'pay_bill', args: { billId: 'bill_rent_2026-11' }, label: 'Pay ¥4,200' })
    expect(p).toMatchObject({ status: 'pending', decision: { decision: 'step_up' } })
    expect(await app.approveAction(p.id, '1357')).toMatchObject({ ok: false })
    expect(await app.approveAction(p.id, PIN)).toMatchObject({ codeRequired: true })
    const code = app.getSnapshot().state.bank.confirmations?.[0].code
    expect(await app.approveAction(p.id, undefined, code)).toEqual({ ok: true })
    const s = app.getSnapshot().state
    expect(s.bank.bills.find((b) => b.id === 'bill_rent_2026-11')?.status).toBe('paid')
    // not counted against the assistant's caps
    expect(app.getSnapshot().derived.capUsage).toMatchObject({ today: 0, month: 0 })
  })
})

describe('F24 / F55 · one clock', () => {
  const csvInput = () => onboardingInput({ dataSource: { kind: 'csv', startingBalance: 2_000_000, text: 'Date,Description,Amount\n2026-10-03,Hema Fresh,-120.00' } })

  it('a real-data user\'s "today" follows the device date across reloads; imports and purchases land on it', async () => {
    const storage = memoryStorage()
    const a = createFundBunApp({ storage, llmBaseUrl: null, now: () => new Date('2026-10-08T12:00:00+08:00') })
    expect(a.completeOnboarding(csvInput())).toEqual({ ok: true })
    expect(a.getSnapshot().derived).toMatchObject({ today: '2026-10-08', clock: 'real' })
    await a.flush()
    const b = createFundBunApp({ storage, llmBaseUrl: null, now: () => new Date('2026-11-15T12:00:00+08:00') })
    const { state, derived } = b.getSnapshot()
    expect(state.bank.today).toBe('2026-11-15')
    expect(derived.today).toBe('2026-11-15')
    // nothing spent in November yet: the analyses look back at October (the latest month with data) and say so
    expect(derived.viewDate).toBe('2026-10-31')
    expect(derived.summary).toMatchObject({ month: '2026-10' })
    expect(state.audit.at(-1)).toMatchObject({ type: 'session_start', actor: 'system', data: { clock: 'real', from: '2026-10-08', to: '2026-11-15' } })
    expect(b.importCsv('Date,Description,Amount\n2026-11-10,Taobao,-300.00\n2026-11-12,Haidilao,-250.00')).toMatchObject({ added: 2 })
    // the first November rows bring the view back to the device date
    expect(b.getSnapshot().derived).toMatchObject({ viewDate: '2026-11-15', summary: { month: '2026-11', dayOfMonth: 15, spent: 55_000 } })
    expect(b.simulatePurchase({ merchant: 'Luckin', amount: 1_500 }).txn.date).toBe('2026-11-15')
    expect(b.verifyAudit().ok).toBe(true)
  })

  it('syncClock moves the calendar when the page comes back on a new day, and never backwards', () => {
    let now = new Date('2026-10-08T10:00:00+08:00')
    const app = createFundBunApp({ storage: memoryStorage(), llmBaseUrl: null, now: () => now })
    app.completeOnboarding(csvInput())
    expect(app.syncClock()).toBe(false)
    now = new Date('2026-10-09T12:10:00+08:00')
    expect(app.syncClock()).toBe(true)
    expect(app.getSnapshot().derived.today).toBe('2026-10-09')
    now = new Date('2026-10-01T09:00:00+08:00')
    expect(app.syncClock()).toBe(false)
    expect(app.getSnapshot().state.bank.today).toBe('2026-10-09')
  })

  it('a scheduled bill payment due while the app was closed runs on catch-up', () => {
    let now = new Date('2026-10-08T12:00:00+08:00')
    const storage = memoryStorage()
    const app = createFundBunApp({ storage, llmBaseUrl: null, now: () => now })
    app.completeOnboarding(csvInput())
    const st = structuredClone(app.getSnapshot().state) as AppState
    st.bank.payees.push({ id: 'payee_power', name: 'Power Co', kind: 'utility', verified: true, addedAt: '2026-10-01' })
    st.bank.bills.push({ id: 'bill_a', payeeId: 'payee_power', name: 'Electricity', category: 'utilities', amountDue: 30_000, dueDate: '2026-10-20', period: '2026-09', status: 'scheduled', scheduledFor: '2026-10-12', source: 'import' })
    st.bank.bills.push({ id: 'bill_b', payeeId: 'payee_power', name: 'Water', category: 'utilities', amountDue: 5_000, dueDate: '2026-10-11', period: '2026-09', status: 'upcoming', source: 'import' })
    storage.setItem(STORAGE_KEY, JSON.stringify(st))
    now = new Date('2026-10-15T12:00:00+08:00')
    const b = createFundBunApp({ storage, llmBaseUrl: null, now: () => now })
    const bills = b.getSnapshot().state.bank.bills
    expect(bills.find((x) => x.id === 'bill_a')?.status).toBe('paid')
    expect(bills.find((x) => x.id === 'bill_b')?.status).toBe('overdue')
  })

  it('demo personas keep the sandbox clock; events carry the sandbox day they fired on', () => {
    const app = createFundBunApp({ storage: memoryStorage(), llmBaseUrl: null, now: () => new Date('2026-12-30T12:00:00+08:00') })
    app.loadDemo('mei')
    expect(app.syncClock()).toBe(false)
    expect(app.getSnapshot().derived).toMatchObject({ today: '2026-10-22', clock: 'sandbox' })
    app.addTripwire({ kind: 'single_over', threshold: 30_000 })
    const { events } = app.simulatePurchase({ merchant: 'JD.com', amount: 45_900 })
    expect(events[0]).toMatchObject({ firedOn: '2026-10-22' })
    expect(events[0].firedAt.startsWith('2026-12-30')).toBe(true)
    expect(app.getSnapshot().state.tripwireEvents.filter((e) => e.month).every((e) => e.month === '2026-10')).toBe(true)
  })
})

describe('F25 / F26 / F32 / F34 · the sandbox clock behaves like a month really passing', () => {
  it('F25: Jing keeps paying rent and utilities after the clock moves — no pile of overdue bills', () => {
    const app = createTestApp()
    app.loadDemo('mei')
    app.advanceDays(65) // → 2026-12-26
    const { state, derived } = app.getSnapshot()
    expect(state.bank.bills.filter((b) => b.status === 'overdue')).toEqual([])
    expect(derived.findings.some((f) => f.kind === 'overdue')).toBe(false)
    const housing = (m: string) => state.bank.transactions.filter((t) => t.category === 'housing' && t.date.startsWith(m)).reduce((s, t) => s - t.amount, 0)
    expect(housing('2026-11')).toBe(420_000)
    expect(housing('2026-12')).toBe(420_000)
    expect(derived.recurring.some((r) => r.category === 'housing')).toBe(true)
  })

  it('F26: one 10-day jump fires the same month-level alerts as ten 1-day steps', () => {
    const run = (steps: number[]) => {
      const app = createTestApp()
      app.loadDemo('mei')
      const tw = app.addTripwire({ kind: 'month_pct', threshold: 140 })
      const ids = steps.flatMap((n) => app.advanceDays(n).events.map((e) => e.id))
      return ids.map((id) => id.replace(tw.id, 'tw'))
    }
    const jump = run([10])
    expect(jump).toContain('twe_tw_2026-10')
    expect(jump).toEqual(run(Array.from({ length: 10 }, () => 1)))
  })

  it('F32: a finished month\'s pace forecast is retired at the rollover; month facts keep their month', () => {
    const app = createTestApp()
    app.loadDemo('mei')
    expect(app.getSnapshot().derived.unseenEvents.map((e) => e.tripwireId)).toContain('tw_pace_110')
    app.advanceDays(10) // → 2026-11-01
    const { state, derived } = app.getSnapshot()
    expect(state.tripwireEvents.find((e) => e.id === 'twe_tw_pace_110_2026-10')?.seen).toBe(true)
    expect(derived.unseenEvents.some((e) => e.tripwireId === 'tw_pace_110' && e.id.endsWith('2026-10'))).toBe(false)
    const delivery = state.tripwireEvents.find((e) => e.id === 'twe_tw_delivery_100_2026-10')
    expect(delivery).toMatchObject({ month: '2026-10' })
  })

  it('F34: an import touching a day that already fired never duplicates the event id', () => {
    const app = createTestApp()
    app.loadDemo('mei')
    const tw = app.addTripwire({ kind: 'daily_over', threshold: 5_000 })
    app.simulatePurchase({ merchant: 'JD.com', amount: 45_900 })
    app.advanceDays(1)
    app.importCsv('Date,Description,Amount\n2026-10-22,Corner bookshop,-88.00')
    const ids = app.getSnapshot().state.tripwireEvents.map((e) => e.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids.filter((id) => id === `twe_${tw.id}_2026-10-22`)).toHaveLength(1)
  })

  it('F27: on the first of the month the mirror and "Should I buy it?" agree', () => {
    const app = createTestApp()
    app.loadDemo('mei')
    app.advanceDays(10) // → 2026-11-01
    const { derived } = app.getSnapshot()
    expect(derived.mirror?.status).toBe('on_track')
    const r = checkAffordability(derived.ctx!, 2_000, 'coffee', 'coffee_tea')
    expect(r.verdict).not.toBe('skip')
    expect(r.basis).toBe('spent_and_bills')
  })
})

describe('F33 / F36 · goal pots', () => {
  it('F33: removing a goal closes its pot — no more auto-save into it; re-adding it starts a fresh pot', () => {
    const app = createTestApp()
    app.loadDemo('mei')
    expect(app.removeDream('dream_birkin')).toEqual({ ok: true })
    const pot = app.getSnapshot().state.bank.accounts.find((a) => a.id === 'pot_dream_birkin')
    expect(pot).toMatchObject({ balance: 0, closed: true })
    const { txns } = app.advanceDays(25) // past the 10th: Jing's auto-save day
    expect(txns.filter((t) => t.accountId === 'pot_dream_birkin')).toEqual([])
    const again = app.addDream({ name: 'Birkin', price: 9_800_000, image: 'preset:bag', kind: 'goal' })
    expect(again.id).not.toBe('dream_birkin')
    expect(again.potAccountId).not.toBe('pot_dream_birkin')
    const g = app.getSnapshot().derived.goals.find((x) => x.itemId === again.id)
    expect(g).toMatchObject({ saved: 0, monthlyRate: 0 })
    expect(g?.etaDate).toBeUndefined()
  })

  it('F36: savedToGoals is net of money moved back out of a pot', async () => {
    const app = createTestApp()
    app.loadDemo('mei')
    const base = app.getSnapshot().derived.summary!.savedToGoals
    expect(app.contributeToGoal('dream_chengdu', 50_000)).toEqual({ ok: true })
    expect(app.getSnapshot().derived.summary!.savedToGoals).toBe(base + 50_000)
    await app.sendMessage('Take ¥300 out of my Chengdu fund back to checking')
    const p = app.getSnapshot().state.pending.at(-1)!
    expect(p.call.tool).toBe('withdraw_from_goal')
    expect(await app.approveAction(p.id)).toEqual({ ok: true })
    expect(app.getSnapshot().derived.summary!.savedToGoals).toBe(base + 20_000)
  })
})

describe('F35 · damaged saves never brick boot', () => {
  it('a profile without consent is unreadable → a clean fresh start (audited), not a crash', () => {
    const storage = memoryStorage()
    const a = createTestApp({ storage })
    a.loadDemo('mei')
    const saved = JSON.parse(storage.getItem(STORAGE_KEY)!)
    delete saved.profile.consent
    storage.setItem(STORAGE_KEY, JSON.stringify(saved))
    let b!: ReturnType<typeof createTestApp>
    expect(() => (b = createTestApp({ storage }))).not.toThrow()
    expect(b.isOnboarded()).toBe(false)
    expect(b.getSnapshot().derived.engine).toBe('offline')
    expect(b.getSnapshot().state.audit.at(-1)).toMatchObject({ type: 'data_wiped' })
  })

  it('a budget without categories is dropped instead of taking the finance layer down', () => {
    const storage = memoryStorage()
    const a = createTestApp({ storage })
    a.loadDemo('mei')
    const saved = JSON.parse(storage.getItem(STORAGE_KEY)!)
    saved.budget = { month: '2026-10', total: 0, method: 'custom', createdBy: 'user', createdAt: TEST_NOW }
    saved.tripwires.push({ id: 'tw_bad', kind: 'nope', threshold: 1, enabled: true })
    saved.pending.push('garbage')
    storage.setItem(STORAGE_KEY, JSON.stringify(saved))
    const b = createTestApp({ storage })
    const { state, derived } = b.getSnapshot()
    expect(b.isOnboarded()).toBe(true)
    expect(state.budget).toBeNull()
    expect(state.tripwires.some((t) => t.id === 'tw_bad')).toBe(false)
    expect(derived.summary).not.toBeNull()
    expect(derived.mirror).not.toBeNull()
    expect(derived.insights.length).toBeGreaterThan(0)
  })
})

describe('F38 · the vault unlock throttle survives a reload', () => {
  it('3 wrong PINs lock unlocking for 5 min across reloads; the next lock-out doubles; the right PIN clears it', async () => {
    let now = Date.parse(TEST_NOW)
    const storage = memoryStorage()
    const open = () => createTestApp({ storage, now: () => new Date(now) })
    const first = open()
    first.loadDemo('mei')
    await first.enableVault(PIN)
    await first.flush()

    const a = open()
    for (const pin of ['1111', '1112']) expect(await a.unlock(pin)).toEqual({ ok: false, error: 'Wrong PIN' })
    expect((await a.unlock('1113')).error).toMatch(/try again in 5 min/)
    const b = open() // reload
    expect(await b.unlock(PIN)).toEqual({ ok: false, error: 'Too many wrong PINs. Try again in 5 min.' })
    now += 6 * 60_000
    for (const pin of ['1114', '1115']) await b.unlock(pin)
    expect((await b.unlock('1116')).error).toMatch(/try again in 10 min/)
    now += 6 * 60_000
    expect((await open().unlock(PIN)).error).toMatch(/Try again in 4 min/)
    now += 5 * 60_000
    const c = open()
    expect(await c.unlock(PIN)).toEqual({ ok: true })
    expect(storage.getItem(`${STORAGE_KEY}.unlock`)).toBeNull()
  })
})

describe('an older statement is mirrored, not an empty month', () => {
  it('a statement that ends before this month shows its latest month everywhere, and says so', () => {
    // imported in late November: the sample statement covers September and October only
    const k = kit()
    k.clock.now = new Date('2026-11-29T10:00:00+08:00')
    expect(k.app.completeOnboarding(onboardingInput({ dataSource: { kind: 'csv', text: SAMPLE_CSV, startingBalance: 2_000_000 } })).ok).toBe(true)
    const { derived } = k.app.getSnapshot()
    expect(derived.today).toBe('2026-11-29')
    expect(derived.viewDate).toBe('2026-10-31')
    expect(derived.summary?.month).toBe('2026-10')
    expect(derived.summary?.spent ?? 0).toBeGreaterThan(0)
    expect(derived.mirror).not.toBeNull()
  })

  it('a statement with spending this month is mirrored as usual', () => {
    const k = kit()
    expect(k.app.completeOnboarding(onboardingInput({ dataSource: { kind: 'csv', text: SAMPLE_CSV, startingBalance: 2_000_000 } })).ok).toBe(true)
    const { derived } = k.app.getSnapshot()
    expect(derived.viewDate).toBe(derived.today)
  })
})

describe('bills with no bank connected: Bun watches and reminds, the user pays and says so', () => {
  const STATEMENT = [
    'Date,Description,Amount',
    '2026-08-01,Landlord Zhang,-3000.00', '2026-09-01,Landlord Zhang,-3000.00', '2026-10-01,Landlord Zhang,-3000.00',
    '2026-08-05,China Mobile,-128.00', '2026-09-05,China Mobile,-128.00', '2026-10-05,China Mobile,-128.00',
    '2026-10-20,Hema Fresh,-120.00',
  ].join('\n')
  const own = () => {
    const app = createFundBunApp({ storage: memoryStorage(), llmBaseUrl: null, now: () => new Date('2026-10-28T12:00:00+08:00') })
    expect(app.completeOnboarding(onboardingInput({ dataSource: { kind: 'csv', startingBalance: 2_000_000, text: STATEMENT } }))).toEqual({ ok: true })
    return app
  }
  const bills = (app: ReturnType<typeof own>) => app.getSnapshot().state.bank.bills.map((b) => `${b.name} ${b.dueDate} ${b.status}`)

  it('the statement’s repeating charges become the bills to expect', () => {
    const app = own()
    expect(bills(app)).toEqual(['Landlord Zhang 2026-11-01 upcoming', 'China Mobile 2026-11-05 upcoming'])
    expect(app.getSnapshot().derived.upcomingBills.map((b) => b.source)).toEqual(['expected', 'expected'])
    // nothing here offers to pay: there is no bank to pay through
    expect(app.getSnapshot().derived.findings.some((f) => f.suggestedAction?.tool === 'pay_bill')).toBe(false)
  })

  it('"Mark as paid" closes the bill, counts the payment once, and next month’s bill appears', () => {
    const app = own()
    const rent = app.getSnapshot().state.bank.bills[0]
    const spentBefore = app.getSnapshot().derived.summary!.spent
    expect(app.markBillPaid(rent.id)).toEqual({ ok: true })
    expect(bills(app)).toEqual(['Landlord Zhang 2026-11-01 paid', 'China Mobile 2026-11-05 upcoming', 'Landlord Zhang 2026-12-01 upcoming'])
    expect(app.getSnapshot().derived.summary!.spent).toBe(spentBefore + 300_000)
    expect(app.getSnapshot().state.audit.at(-1)).toMatchObject({ type: 'user_action', actor: 'user', data: { billId: rent.id, amount: 300_000 } })
    // no approval, no PIN: FundBun paid nothing
    expect(app.getSnapshot().state.pending).toEqual([])
    // marking it twice does nothing
    expect(app.markBillPaid(rent.id).ok).toBe(false)
    // the bank statement shows the same payment later, under the bank's wording: counted once
    expect(app.importCsv('Date,Description,Amount\n2026-10-28,LANDLORD ZHANG TRANSFER,-3000.00')).toMatchObject({ added: 0, matched: 1 })
    expect(app.getSnapshot().derived.summary!.spent).toBe(spentBefore + 300_000)
    expect(app.verifyAudit().ok).toBe(true)
  })

  it('"Undo" reopens the bill and takes the payment off the ledger', () => {
    const app = own()
    const rent = app.getSnapshot().state.bank.bills[0]
    const spentBefore = app.getSnapshot().derived.summary!.spent
    app.markBillPaid(rent.id)
    expect(app.unmarkBillPaid(rent.id)).toEqual({ ok: true })
    expect(bills(app)).toEqual(['Landlord Zhang 2026-11-01 upcoming', 'China Mobile 2026-11-05 upcoming'])
    expect(app.getSnapshot().derived.summary!.spent).toBe(spentBefore)
    expect(app.unmarkBillPaid(rent.id).ok).toBe(false)
  })

  it('asking Bun to pay gets a plain answer, not a payment: nothing is proposed and Bun is not paused', async () => {
    const app = own()
    const reply = await app.sendMessage('Pay my phone bill')
    expect(reply.text).toMatch(/^I can’t pay that: no bank is connected/)
    expect(reply.text).toMatch(/Mark as paid/)
    expect(app.getSnapshot().state.pending).toEqual([])
    expect(app.getSnapshot().state.mandate.frozen).toBe(false)
  })

  it('with a bank connected (the demo personas) nothing changes: bills are paid through the approval flow', () => {
    const { app } = demoKit('mei')
    const bill = app.getSnapshot().derived.upcomingBills[0]
    expect(bill.source).not.toBe('expected')
    expect(app.markBillPaid(bill.id)).toMatchObject({ ok: false, reason: expect.stringMatching(/approval flow/) })
  })
})

describe('the daily check-in', () => {
  it('stamps the card once a day, keeps the streak, and survives a reload', async () => {
    const storage = memoryStorage()
    let clock = '2026-11-10T09:00:00+08:00'
    const open = () => createFundBunApp({ storage, llmBaseUrl: null, now: () => new Date(clock) })
    const app = open()
    app.completeOnboarding(onboardingInput({ dataSource: { kind: 'csv', startingBalance: 2_000_000, text: 'Date,Description,Amount\n2026-11-03,Hema Fresh,-120.00' } }))
    expect(app.getSnapshot().derived.checkIn).toMatchObject({ done: false, streak: 0, next: 1 })
    expect(app.checkIn()).toEqual({ ok: true, added: true, streak: 1, earned: false })
    expect(app.checkIn()).toEqual({ ok: true, added: false, streak: 1, earned: false })
    expect(app.getSnapshot().derived.checkIn).toMatchObject({ done: true, streak: 1 })
    expect(app.getSnapshot().state.audit.at(-1)).toMatchObject({ type: 'user_action', data: { day: '2026-11-10', streak: 1 } })
    await app.flush()
    // the next day, after a reload: the streak is alive and today is open again
    clock = '2026-11-11T09:00:00+08:00'
    const next = open()
    expect(next.getSnapshot().derived.checkIn).toMatchObject({ done: false, streak: 1, next: 2 })
    // logging a purchase checks in by itself
    next.addSpending([{ id: 'manual_ci', merchant: 'Coffee', amount: 2_500, currency: 'CNY', date: '2026-11-11', category: 'coffee_tea', description: 'Coffee', source: 'manual' }])
    expect(next.getSnapshot().derived.checkIn).toMatchObject({ done: true, streak: 2 })
    expect(next.verifyAudit().ok).toBe(true)
  })

  it('the demo personas arrive with a streak to keep', () => {
    expect(demoKit('arif').app.getSnapshot().derived.checkIn).toMatchObject({ done: false, streak: 4, next: 5 })
    const jing = demoKit('mei').app
    expect(jing.getSnapshot().derived.checkIn).toMatchObject({ done: false, streak: 2 })
    expect(jing.checkIn()).toMatchObject({ ok: true, added: true, streak: 3 })
  })
})

describe('spending added by hand', () => {
  it('counts toward the month at once, and a big one trips the single-purchase wire', () => {
    const { app } = demoKit('mei')
    const before = app.getSnapshot()
    const alerts = before.derived.unseenEvents.length
    const small = app.addSpending([{ id: 'manual_t1', merchant: 'Coffee', amount: 2_500, currency: 'CNY', date: before.derived.today, category: 'coffee_tea', description: 'Coffee', source: 'manual' }])
    expect(small).toEqual({ added: 1, duplicates: 0 })
    expect(app.getSnapshot().derived.summary!.spent).toBe(before.derived.summary!.spent + 2_500)
    // Jing keeps a tripwire on any single purchase over ¥800
    app.addSpending([{ id: 'manual_t2', merchant: 'Shoes', amount: 129_900, currency: 'CNY', date: before.derived.today, category: 'shopping', description: 'Shoes', source: 'manual' }])
    const after = app.getSnapshot()
    expect(after.derived.unseenEvents.length).toBeGreaterThan(alerts)
    expect(after.state.audit.at(-1)).toMatchObject({ type: 'data_import', data: { source: 'manual' } })
    // the same id twice is one purchase
    expect(app.addSpending([{ id: 'manual_t2', merchant: 'Shoes', amount: 129_900, currency: 'CNY', date: before.derived.today, category: 'shopping', description: 'Shoes', source: 'manual' }])).toEqual({ added: 0, duplicates: 1 })
    expect(app.verifyAudit().ok).toBe(true)
  })

  it('several statement files in one month plus typed-in purchases: every purchase is counted once', () => {
    const app = createFundBunApp({ storage: memoryStorage(), llmBaseUrl: null, now: () => new Date('2026-11-15T12:00:00+08:00') })
    const card = 'Date,Description,Amount\n2026-11-03,Hema Fresh,-120.00\n2026-11-10,Taobao,-300.00'
    const wallet = 'Date,Description,Amount\n2026-11-08,Didi,-35.00\n2026-11-14,LUCKIN COFFEE SZ 0231,-25.00'
    expect(app.completeOnboarding(onboardingInput({ dataSource: { kind: 'csv', startingBalance: 2_000_000, text: card } }))).toEqual({ ok: true })
    const spent = () => app.getSnapshot().derived.summary!.spent
    expect(spent()).toBe(42_000)
    // a coffee typed in on the day, before any statement shows it
    const coffee = (id: string) => ({ id, merchant: 'coffee', amount: 2_500, currency: 'CNY' as const, date: '2026-11-15', category: 'coffee_tea' as const, description: 'coffee', source: 'manual' as const })
    expect(app.addSpending([coffee('manual_c1')])).toEqual({ added: 1, duplicates: 0 })
    expect(spent()).toBe(44_500)
    // a second account's file for the same month: one new row, and the coffee under the shop's own wording
    expect(app.importCsv(wallet)).toEqual({ added: 1, skipped: 1, matched: 1, errors: [] })
    expect(spent()).toBe(48_000)
    expect(app.getSnapshot().state.bank.transactions.filter((t) => t.amount === -2_500).map((t) => t.merchant)).toEqual(['coffee'])
    // loading either file again, in any order, changes nothing
    expect(app.importCsv(card)).toMatchObject({ added: 0, skipped: 2, matched: 0, errors: [] })
    expect(app.importCsv(wallet)).toMatchObject({ added: 0, skipped: 2, matched: 1, errors: [] })
    expect(app.importCsv(`${card}\n${wallet.split('\n').slice(1).join('\n')}`)).toMatchObject({ added: 0, errors: [] })
    expect(spent()).toBe(48_000)
    // a second coffee the same day is a second purchase, and stays one after another import
    expect(app.addSpending([coffee('manual_c2')])).toEqual({ added: 1, duplicates: 0 })
    expect(app.importCsv(wallet)).toMatchObject({ added: 0 })
    expect(spent()).toBe(50_500)
    const ids = app.getSnapshot().state.bank.transactions.map((t) => t.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(app.verifyAudit().ok).toBe(true)
  })

  it('an old purchase is recorded without a stale alert', () => {
    const { app } = demoKit('mei')
    const alerts = app.getSnapshot().derived.unseenEvents.length
    app.addSpending([{ id: 'manual_old', merchant: 'Old shoes', amount: 129_900, currency: 'CNY', date: '2026-08-03', category: 'shopping', description: '', source: 'manual' }])
    expect(app.getSnapshot().derived.unseenEvents.length).toBe(alerts)
  })
})

describe('the daily amount (over budget, a realistic day)', () => {
  it('sets an amount for this month, Bun judges days by it, and it survives a reload', async () => {
    const storage = memoryStorage()
    const open = () => createFundBunApp({ storage, llmBaseUrl: null, now: () => new Date('2026-11-20T09:00:00+08:00') })
    const app = open()
    app.completeOnboarding(onboardingInput({ dataSource: { kind: 'csv', startingBalance: 2_000_000, text: 'Date,Description,Amount\n2026-11-03,Hema Fresh,-9900.00' } }))
    expect(app.getSnapshot().derived.mirror?.temper).toMatchObject({ askPlan: true })
    expect(app.setDailyPlan(0).ok).toBe(false)
    expect(app.setDailyPlan(8_000)).toEqual({ ok: true })
    const t = app.getSnapshot().derived.mirror!.temper!
    expect(t).toMatchObject({ planned: true, dayLimit: 8_000 })
    expect(t.askPlan).toBeUndefined()
    expect(app.getSnapshot().state.audit.at(-1)).toMatchObject({ type: 'user_action', data: { amount: 8_000, month: '2026-11' } })
    expect(app.verifyAudit().ok).toBe(true)
    await app.flush()
    // after a reload the amount is still there, and it can be removed
    const again = open()
    expect(again.getSnapshot().state.dailyPlan).toEqual({ month: '2026-11', amount: 8_000, setOn: '2026-11-20' })
    expect(again.setDailyPlan(null)).toEqual({ ok: true })
    expect(again.getSnapshot().state.dailyPlan).toBeUndefined()
  })
})

describe('daily tracking mode (no target)', () => {
  const tracker = () => {
    const app = createFundBunApp({ storage: memoryStorage(), llmBaseUrl: null, now: () => new Date('2026-11-20T09:00:00+08:00') })
    // a target that is easy to pass, to prove nothing is measured against it
    app.completeOnboarding(onboardingInput({ mode: 'tracking', targetSpend: 10_000, dataSource: { kind: 'csv', startingBalance: 2_000_000, text: 'Date,Description,Amount\n2026-11-03,Hema Fresh,-300.00\n2026-11-12,Didi,-40.00' } }))
    return app
  }

  it('the mirror counts without a verdict, and Bun is never angry', () => {
    const m = tracker().getSnapshot().derived.mirror!
    expect(m).toMatchObject({ tracking: true, status: 'on_track', delta: 0 })
    expect(m.headline).toBe('¥340 spent in November so far.')
    expect(m.subline).toMatch(/^About ¥17 a day\. Most of it on groceries \(¥300\)\./)
    expect(['calm', 'happy']).toContain(m.mood)
    expect(m.cta).toBeUndefined()
  })

  it('target-based tripwires rest; a big single purchase still trips its wire', () => {
    const app = tracker()
    const before = app.getSnapshot().state.tripwireEvents.length
    app.addSpending([{ id: 'manual_big', merchant: 'Shoes', amount: 160_000, currency: 'CNY', date: '2026-11-20', category: 'shopping', description: 'Shoes', source: 'manual' }])
    const fresh = app.getSnapshot().state.tripwireEvents.slice(before)
    const kinds = fresh.map((e) => app.getSnapshot().state.tripwires.find((t) => t.id === e.tripwireId)?.kind)
    expect(kinds).not.toContain('month_pct')
    expect(kinds).not.toContain('pace_over')
  })

  it('Ask Bun answers with the count, and the mode can be switched in Settings', async () => {
    const app = tracker()
    const reply = await app.sendMessage('How am I doing this month?')
    expect(reply.text).toMatch(/¥340/)
    expect(reply.text).not.toMatch(/target/)
    expect(app.setProfile({ mode: 'target' })).toEqual({ ok: true })
    expect(app.getSnapshot().derived.mirror?.tracking).toBeUndefined()
    expect(app.getSnapshot().derived.mirror?.status).toBe('over')
    expect(app.setProfile({ mode: 'bogus' as never }).ok).toBe(false)
  })
})

describe('subscriptions added by hand', () => {
  const own = () => {
    const app = createFundBunApp({ storage: memoryStorage(), llmBaseUrl: null, now: () => new Date('2026-11-20T09:00:00+08:00') })
    app.completeOnboarding(onboardingInput({ dataSource: { kind: 'csv', startingBalance: 2_000_000, text: 'Date,Description,Amount\n2026-11-03,Hema Fresh,-120.00' } }))
    return app
  }

  it('is listed with the others, and with no bank it is a bill to expect on its date', () => {
    const app = own()
    expect(app.addSubscription({ name: '  ', amount: 3_000, cadence: 'monthly', nextDate: '2026-11-25' }).ok).toBe(false)
    const r = app.addSubscription({ name: 'Netflix', amount: 6_800, cadence: 'monthly', nextDate: '2026-11-25' })
    expect(r.ok).toBe(true)
    const series = app.getSnapshot().derived.recurring.find((s) => s.manual)
    expect(series).toMatchObject({ merchant: 'Netflix', lastAmount: 6_800, annualCost: 81_600, status: 'active', isSubscription: true })
    expect(app.getSnapshot().state.bank.bills.map((b) => `${b.name} ${b.dueDate} ${b.status}`)).toContain('Netflix 2026-11-25 upcoming')
  })

  it('"Mark as paid" moves it on to next month; a statement row for it does the same', () => {
    const app = own()
    app.addSubscription({ name: 'Netflix', amount: 6_800, cadence: 'monthly', nextDate: '2026-11-25' })
    const bill = app.getSnapshot().state.bank.bills.find((b) => b.name === 'Netflix')!
    expect(app.markBillPaid(bill.id)).toEqual({ ok: true })
    expect(app.getSnapshot().state.subscriptions?.[0].nextDate).toBe('2026-12-25')
    expect(app.getSnapshot().state.bank.bills.filter((b) => b.name === 'Netflix').map((b) => `${b.dueDate} ${b.status}`)).toEqual(['2026-11-25 paid', '2026-12-25 upcoming'])
    // undo puts it back
    expect(app.unmarkBillPaid(bill.id)).toEqual({ ok: true })
    expect(app.getSnapshot().state.subscriptions?.[0].nextDate).toBe('2026-11-25')
    expect(app.getSnapshot().state.bank.bills.filter((b) => b.name === 'Netflix').map((b) => `${b.dueDate} ${b.status}`)).toEqual(['2026-11-25 upcoming'])
    // the charge shows up on a statement: paid by itself
    app.importCsv('Date,Description,Amount\n2026-11-24,NETFLIX.COM,-68.00')
    expect(app.getSnapshot().state.subscriptions?.[0].nextDate).toBe('2026-12-25')
    expect(app.getSnapshot().state.bank.bills.find((b) => b.id === bill.id)?.status).toBe('paid')
  })

  it('removing it takes its open bill too', () => {
    const app = own()
    const { id } = app.addSubscription({ name: 'Gym', amount: 19_900, cadence: 'monthly', nextDate: '2026-12-01' })
    expect(app.removeSubscription(id!)).toEqual({ ok: true })
    expect(app.getSnapshot().state.bank.bills.some((b) => b.name === 'Gym')).toBe(false)
    expect(app.getSnapshot().derived.recurring.some((s) => s.manual)).toBe(false)
  })
})

describe('storage on this device', () => {
  it('reports what is used, and how long it lasts once there is a month of history', () => {
    const storage = memoryStorage()
    let clock = '2026-10-01T09:00:00+08:00'
    const app = createFundBunApp({ storage, llmBaseUrl: null, now: () => new Date(clock) })
    app.completeOnboarding(onboardingInput({ dataSource: { kind: 'csv', startingBalance: 2_000_000, text: 'Date,Description,Amount\n2026-10-01,Hema Fresh,-120.00' } }))
    const first = app.storageStatus()
    expect(first.used).toBeGreaterThan(1_000)
    expect(first.limit).toBe(5 * 1024 * 1024)
    expect(first.monthsLeft).toBeUndefined()
    expect(first.error).toBeUndefined()
    clock = '2026-11-20T09:00:00+08:00'
    const later = createFundBunApp({ storage, llmBaseUrl: null, now: () => new Date(clock) })
    later.checkIn()
    expect(later.storageStatus().monthsLeft).toBeGreaterThan(120)
  })

  it('a full device is reported, never silent', () => {
    const inner = memoryStorage()
    let full = false
    const storage = { getItem: (k: string) => inner.getItem(k), removeItem: (k: string) => inner.removeItem(k), setItem: (k: string, v: string) => { if (full) throw new Error('QuotaExceededError'); inner.setItem(k, v) } }
    const app = createFundBunApp({ storage, llmBaseUrl: null, now: () => new Date('2026-11-20T09:00:00+08:00') })
    app.completeOnboarding(onboardingInput())
    full = true
    app.checkIn()
    expect(app.storageStatus().error).toMatch(/QuotaExceededError/)
  })
})

describe('moving to another device (an encrypted copy, no server)', () => {
  it('a copy made on one device restores everything on another with a new PIN; a wrong password opens nothing', async () => {
    const a = createFundBunApp({ storage: memoryStorage(), llmBaseUrl: null, now: () => new Date('2026-11-20T09:00:00+08:00') })
    a.completeOnboarding(onboardingInput({ dataSource: { kind: 'csv', startingBalance: 2_000_000, text: 'Date,Description,Amount\n2026-11-03,Hema Fresh,-120.00\n2026-11-05,Didi,-35.00' } }))
    a.addSubscription({ name: 'Netflix', amount: 6_800, cadence: 'monthly', nextDate: '2026-11-25' })
    expect((await a.exportBackup('short', '4826')).ok).toBe(false)
    // a copy holds everything: it needs the PIN
    expect(await a.exportBackup('correct horse battery', '0000')).toMatchObject({ ok: false })
    const copy = await a.exportBackup('correct horse battery', '4826')
    expect(copy.ok).toBe(true)
    if (!copy.ok) return
    // the file is encrypted: no name, no merchant in the clear
    expect(copy.text).not.toMatch(/Hema|Lin Test|Netflix/)

    const b = createFundBunApp({ storage: memoryStorage(), llmBaseUrl: null, now: () => new Date('2026-11-21T09:00:00+08:00') })
    expect(await b.restoreBackup(copy.text, 'wrong password!', '7391')).toMatchObject({ ok: false })
    expect(await b.restoreBackup('{"not":"a copy"}', 'correct horse battery', '7391')).toMatchObject({ ok: false })
    expect(await b.restoreBackup(copy.text, 'correct horse battery', '1234')).toMatchObject({ ok: false })
    expect(b.isOnboarded()).toBe(false)
    expect(await b.restoreBackup(copy.text, 'correct horse battery', '7391')).toEqual({ ok: true })
    const s = b.getSnapshot().state
    expect(s.profile?.name).toBe('Lin Test')
    expect(s.bank.transactions.map((t) => t.merchant)).toEqual(a.getSnapshot().state.bank.transactions.map((t) => t.merchant))
    expect(s.subscriptions?.[0].name).toBe('Netflix')
    // the clock moved to the new device's date; the copy carried no PIN: the new one is set, permissions are the defaults
    expect(s.bank.today).toBe('2026-11-21')
    expect(copy.text).not.toContain(a.getSnapshot().state.mandate.pinHash!)
    expect(s.mandate.pinHash).toBeTruthy()
    expect(s.mandate.pinHash).not.toBe(a.getSnapshot().state.mandate.pinHash)
    expect(s.mandate.autonomy).toBe('suggest')
    expect(s.audit.find((e) => e.type === 'data_import')?.data).toMatchObject({ auditIntact: true })
    expect(b.verifyAudit().ok).toBe(true)
    // a device with someone set up can't be overwritten by a copy
    expect(await b.restoreBackup(copy.text, 'correct horse battery', '7391')).toMatchObject({ ok: false, error: expect.stringMatching(/Log out first/) })
  })
})
