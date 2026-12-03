import { describe, expect, it } from 'vitest'
import { createTestApp } from '../app'
import { missingDraftFields } from './task-drafts'

function demo(now?: () => Date) {
  const app = createTestApp({ ...(now ? { now } : {}) })
  app.loadDemo('mei')
  return app
}

describe('task drafts', () => {
  it('fills the same purchase card by talking, then Review uses the ordinary gate', async () => {
    const app = demo()
    const first = await app.sendMessage('Log an expense')
    const id = first.cards?.find((c) => c.type === 'task_draft')?.draftId
    expect(id).toBeTruthy()
    expect(app.getSnapshot().state.pending).toHaveLength(0)
    expect(first.text).toContain('I cannot confirm this for you')

    const amount = await app.sendMessage('make it 25')
    const shop = await app.sendMessage('at Luckin Coffee')
    const category = await app.sendMessage('shopping instead')
    const draft = app.getSnapshot().state.taskDrafts.find((d) => d.id === id)!
    expect(draft.args).toMatchObject({ merchant: 'Luckin Coffee', amount: 2500, category: 'shopping', source: 'chat', date: '2026-10-22' })
    expect(missingDraftFields(draft)).toEqual([])
    expect(amount.text).toContain('Amount: ¥25')
    expect(shop.text).toContain('Amount: ¥25')
    expect(category.text).toContain('Shop or service: Luckin Coffee')
    expect(category.text).toContain('I cannot confirm this for you')
    expect(app.getSnapshot().state.audit.filter((e) => e.data.type === 'task_draft').length).toBeGreaterThanOrEqual(4)

    const reviewed = await app.reviewTaskDraft(id!)
    expect(reviewed).toMatchObject({ ok: true })
    const pending = app.getSnapshot().state.pending.find((p) => p.id === reviewed.pendingId)!
    expect(pending).toMatchObject({ status: 'pending', call: { tool: 'log_spending', proposedBy: 'offline' } })
    expect(pending.bindingHash).toHaveLength(64)
    expect(app.getSnapshot().state.bank.transactions.some((t) => t.id.startsWith('manual_ai'))).toBe(false)
    expect((await app.approveAction(pending.id)).ok).toBe(true)
    expect(app.getSnapshot().state.bank.transactions.some((t) => t.merchant === 'Luckin Coffee' && t.amount === -2500)).toBe(true)
  })

  it('runs the new daily amount through T1 and keeps it undoable', async () => {
    const app = demo()
    const reply = await app.sendMessage('Set my daily amount to ¥80')
    const id = reply.cards?.find((c) => c.type === 'task_draft')?.draftId
    expect(id).toBeTruthy()
    const result = await app.reviewTaskDraft(id!)
    expect(result.ok).toBe(true)
    expect(app.getSnapshot().state.dailyPlan).toMatchObject({ amount: 8000, month: '2026-10' })
    const pending = app.getSnapshot().state.pending.find((p) => p.id === result.pendingId)!
    expect(pending.status).toBe('executed')
    expect(app.undoAction(pending.id).ok).toBe(true)
    expect(app.getSnapshot().state.dailyPlan).toBeUndefined()
  })

  it('supports complete subscription and goal-date drafts', async () => {
    const app = demo()
    const sub = await app.sendMessage('Add a subscription called Netflix for ¥30 monthly tomorrow')
    const subId = sub.cards?.find((c) => c.type === 'task_draft')?.draftId
    expect(subId).toBeTruthy()
    expect(app.getSnapshot().state.taskDrafts.find((d) => d.id === subId)?.args).toMatchObject({ name: 'Netflix', amount: 3000, cadence: 'monthly', nextDate: '2026-10-23' })
    expect((await app.reviewTaskDraft(subId!)).ok).toBe(true)
    expect(app.getSnapshot().state.subscriptions?.some((s) => s.name === 'Netflix')).toBe(true)

    const goal = await app.sendMessage('Set the Chengdu goal target date to 2027-05-31')
    const goalDraftId = goal.cards?.find((c) => c.type === 'task_draft')?.draftId
    expect(goalDraftId).toBeTruthy()
    expect(app.getSnapshot().state.taskDrafts.find((d) => d.id === goalDraftId)?.args).toMatchObject({ goalId: 'dream_chengdu', targetDate: '2027-05-31' })
    expect((await app.reviewTaskDraft(goalDraftId!)).ok).toBe(true)
    expect(app.getSnapshot().state.dreams.find((d) => d.id === 'dream_chengdu')?.targetDate).toBe('2027-05-31')
  })

  it('expires drafts without creating an action', async () => {
    let time = Date.parse('2026-10-22T02:00:00.000Z')
    const app = demo(() => new Date(time))
    await app.sendMessage('Log an expense')
    time += 11 * 60_000
    await app.sendMessage('How am I doing this month?')
    expect(app.getSnapshot().state.taskDrafts[0].status).toBe('expired')
    expect(app.getSnapshot().state.pending).toHaveLength(0)
  })

  it('writes Chinese draft replies in Chinese', async () => {
    const app = demo()
    const first = await app.sendMessage('记一笔消费')
    expect(first.text).toContain('草稿卡')
    expect(first.text).toContain('我不能替你确认')
    const updated = await app.sendMessage('金额改成25元')
    expect(updated.text).toContain('金额: ¥25')
    expect(updated.text).toContain('保留')
  })
})
