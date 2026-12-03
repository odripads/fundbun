import type { PolicyDecision, ToolCall } from '../types'
import type { AgentHost } from './host'
import { INTENT_TOOL, understand, type NluResult } from './nlu'
import { TOOL_SPECS, isToolName } from './specs'
import { nluContextOf } from './support'
import type { Turn } from './turn'

export function guardRequest(call: ToolCall, turn: Turn, host: AgentHost, decision: PolicyDecision): PolicyDecision {
  if (call.proposedBy !== 'llm' || turn.source !== 'chat' || !turn.request || decision.decision === 'deny' || !isToolName(call.tool) || TOOL_SPECS[call.tool].tier === 0) return decision
  const nlu = understand(turn.request, context(host))
  if (requestMatches(call, nlu, host)) return decision
  const reason = turn.lang === 'zh'
    ? 'AI 提议的内容与你在这条消息中的要求不符。请先检查卡片，确认前不会发生任何变化。'
    : turn.lang === 'id'
      ? 'Detail yang diajukan AI tidak cocok dengan permintaanmu di pesan ini. Periksa kartunya sebelum ada perubahan.'
      : "The AI's proposed details do not match what you asked for in this message. Check the card before anything happens."
  return {
    ...decision,
    decision: decision.decision === 'step_up' ? 'step_up' : 'confirm',
    reasons: [reason, ...decision.reasons],
    ruleIds: ['P-REQUEST-MISMATCH', ...decision.ruleIds],
  }
}

function context(host: AgentHost) {
  try {
    return nluContextOf(host.state(), host.recurring())
  } catch {
    return nluContextOf(host.state(), [])
  }
}

function requestMatches(call: ToolCall, nlu: NluResult, host: AgentHost): boolean {
  const expected = nlu.intent === 'bills' && nlu.slots.reminder ? 'set_bill_reminder' : INTENT_TOOL[nlu.intent]
  if (expected !== call.tool) return false
  const args = call.args
  const slots = nlu.slots
  switch (call.tool) {
    case 'transfer_to_goal':
    case 'withdraw_from_goal':
      return slots.goalId !== undefined && slots.amount !== undefined && args.goalId === slots.goalId && args.amount === slots.amount
    case 'set_category_budget':
      return slots.category !== undefined && slots.amount !== undefined && args.category === slots.category && args.limit === slots.amount
    case 'create_tripwire': {
      if (slots.tripwireKind !== undefined && args.kind !== slots.tripwireKind) return false
      const threshold = slots.tripwireKind === 'month_pct' || slots.tripwireKind === 'category_pct' || slots.tripwireKind === 'pace_over' ? slots.percent : slots.amount
      return threshold !== undefined && args.threshold === threshold
    }
    case 'create_budget_plan':
      return slots.budgetMethod === undefined || args.method === slots.budgetMethod
    case 'set_bill_reminder':
      return (slots.billId === undefined || args.billId === slots.billId) && (slots.daysBefore === undefined || args.daysBefore === slots.daysBefore)
    case 'pay_bill':
      return slots.billId === undefined || args.billId === slots.billId
    case 'cancel_subscription':
      return slots.recurringId === undefined || args.recurringId === slots.recurringId
    case 'dispute_transaction': {
      const txn = host.state().bank.transactions.find((t) => t.id === args.txnId)
      const wanted = slots.merchant ?? (slots.recurringId ? host.recurring().find((r) => r.id === slots.recurringId)?.merchant : undefined)
      if (!txn || !wanted) return true
      const left = txn.merchant.toLowerCase()
      const right = wanted.toLowerCase()
      return left.includes(right) || right.includes(left)
    }
    default:
      // the rest are tier 1 changes the user can undo (a purchase log, a reminder, a daily amount); any tool added
      // later that moves money or cannot be undone needs its own case above, and until then is never waved through
      return TOOL_SPECS[call.tool].tier <= 1
  }
}
