import { describe, expect, it } from 'vitest'
import { PIN } from '../../../tests/helpers/fake-host'
import { createTestApp, memoryStorage, STORAGE_KEY } from '../app'

describe('demo-bank code after PIN', () => {
  it('binds the code to the pending action, rejects a wrong code and executes once', async () => {
    const app = createTestApp()
    app.loadDemo('mei')
    await app.sendMessage('Pay my electricity bill')
    const pending = app.getSnapshot().state.pending.at(-1)!
    expect(pending.decision.decision).toBe('step_up')

    expect((await app.approveAction(pending.id, '1357')).ok).toBe(false)
    expect(app.getSnapshot().state.bank.confirmations).toBeUndefined()
    const pin = await app.approveAction(pending.id, PIN)
    expect(pin).toMatchObject({ ok: false, codeRequired: true })
    const issued = app.getSnapshot().state.bank.confirmations?.find((c) => c.bindingHash === pending.bindingHash)
    expect(issued?.code).toMatch(/^\d{6}$/)
    expect(app.getSnapshot().state.pending[0].stepUpApprovedAt).toBeTruthy()
    expect(app.getSnapshot().state.bank.bills.find((b) => b.id === pending.call.args.billId)?.status).not.toBe('paid')

    const wrong = String((Number(issued!.code) + 1) % 1_000_000).padStart(6, '0')
    expect(await app.approveAction(pending.id, undefined, wrong)).toMatchObject({ ok: false, codeRequired: true })
    expect(app.getSnapshot().state.bank.bills.find((b) => b.id === pending.call.args.billId)?.status).not.toBe('paid')
    expect(await app.approveAction(pending.id, undefined, issued!.code)).toEqual({ ok: true })
    expect(app.getSnapshot().state.bank.bills.find((b) => b.id === pending.call.args.billId)?.status).toBe('paid')
    expect(app.getSnapshot().state.bank.confirmations?.[0].usedAt).toBeTruthy()
    expect((await app.approveAction(pending.id, undefined, issued!.code)).ok).toBe(false)
  })

  it('never adds the demo-bank step for a non-demo state', async () => {
    const demo = createTestApp()
    demo.loadDemo('mei')
    await demo.sendMessage('Pay my electricity bill')
    await demo.flush()
    const saved = structuredClone(demo.getSnapshot().state)
    delete saved.bank.personaId
    if (saved.profile) delete saved.profile.personaId

    const storage = memoryStorage()
    storage.setItem(STORAGE_KEY, JSON.stringify(saved))
    const app = createTestApp({ storage })
    const pending = app.getSnapshot().state.pending.at(-1)!
    expect(await app.approveAction(pending.id, PIN)).toEqual({ ok: true })
    expect(app.getSnapshot().state.bank.confirmations).toBeUndefined()
  })
})
