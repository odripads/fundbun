// @vitest-environment jsdom
import { Fragment, act, createElement as h } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTestApp, memoryStorage, type FundBunApp } from '../../../core/app'
import type { ChatCard, SuggestedAction } from '../../../core/types'
import { AppProvider, type EngineStatus } from '../../state'
import { ToastProvider, ToastViewport } from '../ds'
import { byText, changeValue, cleanup, click, flush, key, render } from '../ds/testing'
import { ActionCard, ApprovalHost, ChatCardView, PlanCard, closeApproval, useProposeAction } from './index'

const TEST_NOW = Date.parse('2026-10-22T10:00:00+08:00')

function demo(): FundBunApp {
  const app = createTestApp({ storage: memoryStorage() })
  app.loadDemo('mei')
  return app
}

function Proposer({ action }: { action: SuggestedAction }) {
  const propose = useProposeAction()
  return h('button', { type: 'button', onClick: () => void propose(action) }, 'Go')
}

async function mount(app: FundBunApp, child: ReturnType<typeof h>) {
  const status: EngineStatus = { ready: true, app }
  const r = await render(h(AppProvider, { status, children: h(ToastProvider, { children: h(Fragment, null, child, h(ApprovalHost), h(ToastViewport)) }) }))
  await flush()
  return r
}

const dialog = () => Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"]')).at(-1) ?? null

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(TEST_NOW)
})

afterEach(async () => {
  closeApproval()
  await cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('useProposeAction', () => {
  it('opens the approval sheet when the policy wants a tap, and "Not now" rejects it', async () => {
    const app = demo()
    const { container } = await mount(app, h(Proposer, { action: { tool: 'pay_bill', args: { billId: app.getSnapshot().derived.upcomingBills.find((b) => b.name === 'Electricity')!.id }, label: 'Pay electricity' } }))
    await click(byText(container, 'Go', 'button'))
    await flush()
    const sheet = dialog()!
    expect(sheet).not.toBeNull()
    expect(sheet.textContent).toContain('Enter your PIN to approve')
    expect(sheet.textContent).toContain('You confirm + code')
    expect(sheet.textContent).toContain('T3')
    await click(byText(sheet, 'Not now', 'button'))
    await flush()
    expect(app.getSnapshot().state.pending.at(-1)!.status).toBe('rejected')
    expect(document.body.textContent).toContain('Okay, nothing ran')
  })

  it('asks for a demo-bank code after the PIN and shows the simulated SMS only on request', async () => {
    const app = demo()
    const billId = app.getSnapshot().derived.upcomingBills.find((b) => b.name === 'Electricity')!.id
    const { container } = await mount(app, h(Proposer, { action: { tool: 'pay_bill', args: { billId }, label: 'Pay electricity' } }))
    await click(byText(container, 'Go', 'button'))
    await flush()
    let sheet = dialog()!
    const pinPad = byText(sheet, 'Enter your PIN to approve', 'p')!.closest('[role="group"]')!
    for (const digit of '2580') await key(pinPad, digit)
    await key(pinPad, 'Enter')
    await flush()
    sheet = dialog()!
    expect(sheet.textContent).toContain('Enter the 6-digit bank code')
    expect(sheet.textContent).toContain('Bank demo only · one use · expires 10 minutes')
    expect(app.getSnapshot().state.bank.bills.find((b) => b.id === billId)?.status).not.toBe('paid')

    await click(byText(sheet, 'Bank demo: view the simulated SMS', 'button'))
    const code = app.getSnapshot().state.bank.confirmations?.[0].code!
    expect(sheet.textContent).toContain(code)
    const codePad = byText(sheet, 'Enter the 6-digit bank code', 'p')!.closest('[role="group"]')!
    for (const digit of code) await key(codePad, digit)
    await key(codePad, 'Enter')
    await flush()
    expect(app.getSnapshot().state.bank.bills.find((b) => b.id === billId)?.status).toBe('paid')
  })

  it('toasts an action that ran on its own, with a working Undo', async () => {
    const app = demo()
    const { container } = await mount(app, h(Proposer, { action: { tool: 'create_tripwire', args: { kind: 'daily_over', threshold: 30_000 }, label: 'Alert me on days over ¥300' } }))
    await click(byText(container, 'Go', 'button'))
    await flush()
    const p = app.getSnapshot().state.pending.at(-1)!
    expect(p.status).toBe('executed')
    const toast = byText(document.body, 'Done', 'p')!.closest('li')!
    await click(byText(toast, 'Undo', 'button'))
    await flush()
    expect(app.getSnapshot().state.pending.find((x) => x.id === p.id)!.status).toBe('undone')
    expect(document.body.textContent).toContain('Undone')
  })

  it('explains a denial with the policy’s own reason', async () => {
    const app = demo()
    const { container } = await mount(app, h(Proposer, { action: { tool: 'transfer_external', args: { amount: 480_000, to: '6222021001123456789' }, label: 'Send it' } }))
    await click(byText(container, 'Go', 'button'))
    await flush()
    expect(document.body.textContent).toContain('Bun can’t do that')
    expect(dialog()).toBeNull()
  })

  it('points read-only buttons at the chat', async () => {
    const app = demo()
    const { container } = await mount(app, h(Proposer, { action: { tool: 'analyze_bills', args: {}, label: 'Check bills' } }))
    await click(byText(container, 'Go', 'button'))
    await flush()
    expect(document.body.textContent).toContain('Bun has the answer')
    expect(byText(document.body, 'Open chat', 'button')).not.toBeNull()
  })
})

describe('ActionCard', () => {
  it('builds the card from the preview and decision only, and renders a one-line receipt', async () => {
    const app = demo()
    await app.sendMessage('Move ¥300 to my Chengdu fund')
    const p = app.getSnapshot().state.pending.at(-1)!
    const { container } = await mount(app, h(Fragment, null, h(ActionCard, { pendingId: p.id }), h(ActionCard, { pendingId: p.id, compact: true })))
    const card = container.querySelector('article')!
    expect(card.dataset.tier).toBe('2')
    expect(card.textContent).toContain('You confirm')
    expect(card.textContent).toContain('T2')
    expect(card.textContent).toContain(p.preview.title)
    for (const e of p.preview.effects) expect(card.textContent).toContain(e)
    expect(card.textContent).toContain(`Signed · ${p.bindingHash.slice(0, 6)}…`)
    // the seal explains itself
    await click(byText(card, /Signed ·/, 'button'))
    expect(card.textContent).toContain('what you approve is exactly what runs')
    expect(card.textContent).toContain(p.bindingHash)
    // why it needs approval: reasons + rule ids
    await click(byText(card, /Why does this need approval\?/, 'button'))
    expect(card.textContent).toContain('P-TIER-MATRIX')
    const receipt = container.querySelector('[data-phase="pending"]:not(article)')!
    expect(receipt.textContent).toContain('Waiting for your OK')
    expect(byText(receipt as HTMLElement, 'Review', 'button')).not.toBeNull()
  })

  it('renders nothing for an unknown pending id', async () => {
    const { container } = await mount(demo(), h(ActionCard, { pendingId: 'pa_missing' }))
    expect(container.querySelector('article')).toBeNull()
  })
})

describe('PlanCard', () => {
  it('shows the current step, this turn’s changes and each step’s only allowed tool', async () => {
    const app = demo()
    await app.sendMessage('Help me get back on track')
    const plan = app.getSnapshot().state.plans[0]
    const { container } = await mount(app, h(PlanCard, { planId: plan.id }))
    expect(container.textContent).toContain(`Task plan · ${plan.steps.length} steps · step`)
    expect(container.textContent).toMatch(/updated this turn/)
    expect(container.textContent).toContain('Allowed tool: Read month overview')
    expect(container.querySelectorAll('[data-status]').length).toBeGreaterThan(0)
    expect(container.textContent?.match(/Allowed tool:/g)).toHaveLength(plan.steps.length)
  })
})

describe('ChatCardView', () => {
  it('edits a task draft inline and Review opens the gated action', async () => {
    const app = demo()
    const reply = await app.sendMessage('Log an expense')
    const card = reply.cards?.find((c) => c.type === 'task_draft')!
    const { container } = await mount(app, h(ChatCardView, { card }))
    expect(container.textContent).toContain('Filling in')
    expect(container.querySelector<HTMLButtonElement>('button[disabled]')?.textContent).toBe('Review')

    const inputs = Array.from(container.querySelectorAll('input'))
    await changeValue(inputs[0], 'Luckin')
    await act(async () => { inputs[0].dispatchEvent(new FocusEvent('focusout', { bubbles: true })) })
    await changeValue(inputs[1], '25')
    await act(async () => { inputs[1].dispatchEvent(new FocusEvent('focusout', { bubbles: true })) })
    const category = container.querySelector('select')!
    await act(async () => {
      category.value = 'coffee_tea'
      category.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await flush()
    expect(app.getSnapshot().state.taskDrafts[0].args).toMatchObject({ merchant: 'Luckin', amount: 2500, category: 'coffee_tea' })
    const review = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) => b.textContent === 'Review')!
    expect(review.disabled).toBe(false)
    await click(review)
    await flush()
    expect(app.getSnapshot().state.pending[0]).toMatchObject({ status: 'pending', call: { tool: 'log_spending' } })
    expect(dialog()?.textContent).toContain('Nothing happens until you approve')
  })

  it('renders every card type from structured data', async () => {
    const app = demo()
    const cards: ChatCard[] = []
    for (const q of ['How am I doing this month?', 'Where did my money go?', 'Show my Taobao transactions', 'Check my bills', 'List my subscriptions', 'Any insights for me?', 'Can I afford ¥1,299 sneakers?', 'Show my goals', 'Make me a budget plan', 'Explain my electricity bill', 'Help me get back on track', 'Move ¥200 to my fund', 'Cancel a subscription']) {
      const m = await app.sendMessage(q)
      cards.push(...(m.cards ?? []))
    }
    cards.push({ type: 'notice', level: 'block', title: 'Blocked: test', text: 'Never allowed.' })
    const types = new Set(cards.map((c) => c.type))
    expect([...types].sort()).toEqual(['action', 'affordability', 'breakdown', 'budget', 'clarify', 'findings', 'goals', 'insights', 'mirror', 'notice', 'plan', 'recurring', 'task_draft', 'transactions', 'xray'])
    const { container } = await mount(app, h(Fragment, null, ...cards.map((card, i) => h(ChatCardView, { key: i, card }))))
    expect(container.textContent).toContain('Where October went')
    expect(container.textContent).toContain('Bill check')
    expect(container.textContent).toContain('Subscriptions & regulars')
    expect(container.textContent).toContain('What Bun noticed')
    expect(container.textContent).toContain('Not this month')
    expect(container.textContent).toContain('Your dreams')
    expect(container.textContent).toContain('Budget · October')
    expect(container.textContent).toContain('Hidden instructions found and ignored')
    expect(container.textContent).toContain('Task plan')
    expect(Array.from(container.querySelectorAll('[role="alert"]')).some((a) => a.textContent?.includes('Blocked: test'))).toBe(true)
    // an untrusted merchant memo is shown as quoted text, never as markup
    expect(container.textContent).toContain('Note from the merchant (not checked)')
    expect(container.querySelector('script')).toBeNull()
  })
})
