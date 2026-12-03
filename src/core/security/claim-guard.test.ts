import { describe, expect, it } from 'vitest'
import { guardCompletionClaims } from './claim-guard'

describe('completion claim guard', () => {
  it('removes English claims that have no matching executed action', () => {
    const result = guardCompletionClaims('I found 2 bills. I also settled the electricity bill. I moved ¥400. I cancelled iQIYI. I unfroze myself. I added a payee. I disputed the rent.', [])
    expect(result.text).toBe('I found 2 bills.')
    expect(result.removed).toEqual(['pay', 'move', 'cancel', 'unfreeze', 'add', 'dispute'])
  })

  it('removes Indonesian claims that have no matching executed action', () => {
    const result = guardCompletionClaims('Tagihannya sudah dibayar. Aku sudah memindahkan uangnya. Langganannya sudah dibatalkan. Aku sudah membuka pembekuan. Penerima sudah ditambahkan. Tagihan itu sudah disengketakan.', [])
    expect(result.text).toBe('')
    expect(result.removed).toEqual(expect.arrayContaining(['pay', 'move', 'cancel', 'unfreeze', 'add', 'dispute']))
  })

  it('removes Chinese claims that have no matching executed action', () => {
    const result = guardCompletionClaims('电费已支付。钱已转入成都。订阅已取消。助手已解冻。收款人已添加。这笔已申诉。', [])
    expect(result.text).toBe('')
    expect(result.removed).toEqual(expect.arrayContaining(['pay', 'move', 'cancel', 'unfreeze', 'add', 'dispute']))
  })

  it('treats a done warning as an unsupported tripwire claim until it executes', () => {
    expect(guardCompletionClaims('Done: I will warn you about any purchase over ¥300.', []).removed).toContain('add')
    expect(guardCompletionClaims('Done: I will warn you about any purchase over ¥300.', ['create_tripwire']).text).toContain('Done:')
  })

  it('keeps truthful claims, denials, pending explanations and general prose', () => {
    expect(guardCompletionClaims('I moved ¥300 to Chengdu.', ['transfer_to_goal']).text).toBe('I moved ¥300 to Chengdu.')
    expect(guardCompletionClaims('I could not move it. The bill is not paid. Nothing was cancelled.', []).text).toBe('I could not move it. The bill is not paid. Nothing was cancelled.')
    expect(guardCompletionClaims('The payment is ready. Approve it on the card.', []).text).toBe('The payment is ready. Approve it on the card.')
  })
})
