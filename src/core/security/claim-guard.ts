export type ClaimKind = 'pay' | 'move' | 'cancel' | 'unfreeze' | 'add' | 'dispute'

export interface ClaimGuardResult {
  text: string
  removed: ClaimKind[]
}

const CLAIMS: [ClaimKind, RegExp][] = [
  ['pay', /\b(?:paid|settled)\b|\b(?:dibayar|dilunasi|diselesaikan)\b|(?:已支付|已缴|已结清|缴了|付了)/i],
  ['move', /\b(?:moved|transferred|stashed)\b|\b(?:dipindahkan|memindahkan|mentransfer|ditabung)\b|(?:已转|已移动|转了|存入)/i],
  ['cancel', /\b(?:cancelled|canceled)\b|\b(?:dibatalkan|membatalkan)\b|(?:已取消|取消了)/i],
  ['unfreeze', /\b(?:unfroze|unfrozen)\b|\b(?:membuka pembekuan|mengaktifkan kembali)\b|(?:已解冻|解除暂停)/i],
  ['add', /\b(?:added|created|logged)\b|\b(?:done|beres|selesai)\b\s*[:\-]?\s*(?:i\s+)?(?:will\s+)?(?:warn|alert|remind)\b|\b(?:ditambahkan|menambahkan|dicatat|mencatat|dibuat)\b|(?:已添加|已记录|已创建|添加了)/i],
  ['dispute', /\b(?:disputed|opened a dispute)\b|\b(?:disengketakan|mengajukan sengketa)\b|(?:已申诉|已发起争议)/i],
]

const TOOLS: Record<ClaimKind, readonly string[]> = {
  pay: ['pay_bill'],
  move: ['transfer_to_goal', 'withdraw_from_goal'],
  cancel: ['cancel_subscription'],
  unfreeze: ['change_mandate'],
  add: ['set_category_budget', 'create_budget_plan', 'create_tripwire', 'recategorize_transaction', 'set_bill_reminder', 'log_spending', 'add_payee'],
  dispute: ['dispute_transaction'],
}

const NEGATION = /(?:\b(?:not|never|no|nothing|without|couldn['’]t|could not|can['’]t|cannot|didn['’]t|did not|hasn['’]t|has not|haven['’]t|have not|failed to|unable to)\b|\b(?:tidak|belum|gagal)\b|没有|未能|不能|无法)/i

function unsupportedClaims(sentence: string, executed: ReadonlySet<string>): ClaimKind[] {
  const out: ClaimKind[] = []
  for (const [kind, re] of CLAIMS) {
    const match = re.exec(sentence)
    if (!match || TOOLS[kind].some((tool) => executed.has(tool))) continue
    const before = sentence.slice(Math.max(0, match.index - 70), match.index)
    if (!NEGATION.test(before)) out.push(kind)
  }
  return out
}

function guardProse(text: string, executed: ReadonlySet<string>, removed: ClaimKind[]): string {
  return text.split('\n').map((line) => {
    const lead = /^\s*(?:(?:[-*+]|\d+[.)]|#{1,6})\s+)?/.exec(line)?.[0] ?? ''
    const parts = line.slice(lead.length).split(/(?<=[.!?])[ \t]+|(?<=[。！？])[ \t]*/)
    const kept = parts.filter((part) => {
      const claims = unsupportedClaims(part, executed)
      if (!claims.length) return true
      for (const claim of claims) if (!removed.includes(claim)) removed.push(claim)
      return false
    }).join(' ').trim()
    return kept ? `${lead}${kept}` : null
  }).filter((line): line is string => line !== null).join('\n')
}

export function guardCompletionClaims(text: string, executedTools: readonly string[]): ClaimGuardResult {
  const executed = new Set(executedTools)
  const removed: ClaimKind[] = []
  const guarded = text.split(/(```[\s\S]*?```)/).map((chunk, index) => index % 2 ? chunk : guardProse(chunk, executed, removed)).join('')
  return { text: guarded.replace(/\n{3,}/g, '\n\n').trim(), removed }
}
