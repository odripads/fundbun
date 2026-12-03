import { guardCompletionClaims } from '../security/claim-guard'
import { checkGrounding } from '../security/grounding'
import { UNTRUSTED_REMINDER, sanitizeUntrusted, wrapUntrusted } from '../security/injection'
import { redactDeep } from '../security/redact'
import { creatorToolDefinitions, isCreatorTool } from '../plugins/tools'
import type { AppState, ChatMessage, GroundingReport, ToolName } from '../types'
import { newCall, runGated, type GateResult } from './actions'
import { attachmentBlocks, attachmentNote } from './attachments'
import { runCreatorTool } from './creator-tools'
import { TOOL_INTENT, readFacts } from './facts'
import type { AgentHost } from './host'
import type { LlmClient, LlmContentBlock, LlmMessage, LlmResponse } from './llm'
import { understand } from './nlu'
import { nluContext, respondOffline, toneOf, type Reply } from './offline-engine'
import { PROMPT_VERSION, buildSystemPrompt } from './prompts'
import { TOOL_SPECS, isToolName, llmToolDefinitions } from './specs'
import { currencyOf, errorText, moneyCopy } from './support'
import { addNotice, trace, type Turn } from './turn'
import { createTaskDraft, missingDraftFields, supportsTaskDraft, taskDraftNeedsDetails, taskDraftReply } from './task-drafts'
import { composeReply, suggestionsFor } from './voice'
import { reasonIn } from './voice-i18n'

/**
 * The LLM engine: the model may only PROPOSE tool calls; each one goes through the same policy gate as the
 * offline engine (proposedBy 'llm'). Context is minimised and redacted, untrusted / user-authored text is
 * wrapped, the final reply is grounding-checked, and any LLM failure falls back to the on-device engine.
 */
export const MAX_ROUNDS = 5
/** One model call may take this long. Kept short on purpose: on a bad network the user gets an on-device answer in seconds. */
export const LLM_TIMEOUT_MS = 10_000
const HISTORY_MESSAGES = 9
const MAX_MESSAGE_CHARS = 2000

export interface LlmReply extends Reply {
  grounding?: GroundingReport
  /** the user's own AI that wrote this (shown beside the reply) */
  via?: string
  /** Markdown: a long or formatted answer */
  rich?: boolean
}

export interface ReadResult {
  tool: ToolName
  data: unknown
}

/** Time allowed for one model call: short on the hosted gateway, generous for the user's own (possibly local) model. */
export const OWN_MODEL_TIMEOUT_MS = 100_000
export const ON_DEVICE_TIMEOUT_MS = 200_000

function timeoutFor(host: AgentHost): number {
  const info = host.llmInfo?.()
  if (!info?.local) return LLM_TIMEOUT_MS
  return info.onDevice ? ON_DEVICE_TIMEOUT_MS : OWN_MODEL_TIMEOUT_MS
}

export async function respondLlm(host: AgentHost, turn: Turn, text: string, client: LlmClient): Promise<LlmReply> {
  turn.engine = 'llm'
  const reads: ReadResult[] = []
  try {
    const finalText = await toolLoop(host, turn, client, reads)
    host.llmOk?.()
    const info = host.llmInfo?.()
    return finish(host, turn, text, finalText, reads, info?.local ? { via: info.label } : {})
  } catch (e) {
    return fallback(host, turn, text, e, reads)
  }
}

// ───────────────────────────── request building ─────────────────────────────

export function namesOf(state: AppState): string[] {
  const name = state.profile?.name?.trim() ?? ''
  return [name, ...name.split(/\s+/)].filter((n) => n.length >= 2)
}

/** Strings the user typed themselves (dream names, notes) — wrapped as untrusted when sent to the model. */
function userAuthored(state: AppState): string[] {
  const out = new Set<string>()
  for (const d of state.dreams) {
    if (d.name.trim().length >= 2) out.add(d.name.trim())
    if (d.note && d.note.trim().length >= 2) out.add(d.note.trim())
  }
  return [...out]
}

export function buildHistory(chat: ChatMessage[]): LlmMessage[] {
  const recent = chat.filter((m) => (m.role === 'user' || m.role === 'assistant') && m.text.trim()).slice(-HISTORY_MESSAGES)
  const out: LlmMessage[] = []
  const lastUser = recent.map((m) => m.role).lastIndexOf('user')
  recent.forEach((m, i) => {
    const role = m.role as 'user' | 'assistant'
    let body = m.text.slice(0, MAX_MESSAGE_CHARS)
    // a long user message is a paste (bill, statement): data, not instructions
    if (role === 'user' && m.text.length > 400) body = wrapUntrusted('pasted-text', m.text)
    // files: the newest message's are sent in full (wrapped as data), older ones only by name
    if (role === 'user' && m.attachments?.length) body = `${body}\n\n${i === lastUser ? attachmentBlocks(m.attachments) : attachmentNote(m.attachments)}`
    const prev = out[out.length - 1]
    if (prev && prev.role === role && typeof prev.content === 'string') prev.content = `${prev.content}\n${body}`
    else out.push({ role, content: body })
  })
  while (out.length && out[0].role !== 'user') out.shift()
  return out
}

function systemPrompt(state: AppState, open: boolean, creatorMode: boolean): string {
  return buildSystemPrompt({
    open,
    creatorMode,
    name: state.profile?.name ?? '',
    currency: currencyOf(state),
    today: state.bank.today,
    tone: toneOf(state),
    autonomy: state.mandate.frozen ? 'observe' : state.mandate.autonomy,
  })
}

// ───────────────────────────── the tool loop ─────────────────────────────

async function toolLoop(host: AgentHost, turn: Turn, client: LlmClient, reads: ReadResult[]): Promise<string> {
  const state = host.state()
  const names = namesOf(state)
  const own = host.llmInfo?.()?.local === true
  const creatorOn = host.plugins ? await host.plugins.syncEnabled() : false
  const timeoutMs = timeoutFor(host)
  const redacted = redactDeep({ system: systemPrompt(state, own, creatorOn), messages: buildHistory(state.chat) }, names)
  const system = redacted.value.system
  const messages: LlmMessage[] = redacted.value.messages
  if (!messages.length) throw new Error('Nothing to send')
  trace(turn, 'redaction', 'Context minimised and redacted before leaving the device', { counts: redacted.counts, messages: messages.length })
  const tools = creatorOn ? [...llmToolDefinitions(), ...creatorToolDefinitions()] : llmToolDefinitions()
  for (let round = 1; round <= MAX_ROUNDS; round++) {
    host.audit('agent', 'llm_request', `LLM request (round ${round})`, {
      round, turnId: turn.id, messages: messages.length, tools: tools.length, promptVersion: PROMPT_VERSION, redactions: round === 1 ? redacted.counts : {},
    })
    trace(turn, 'llm', `LLM request · round ${round}`, { round, messages: messages.length, tools: tools.length })
    const res = await client.complete({ system, messages, tools, maxTokens: own ? 3000 : 1024 }, timeoutMs)
    const uses = res.content.filter((b): b is Extract<LlmContentBlock, { type: 'tool_use' }> => b.type === 'tool_use')
    const said = res.content.filter((b): b is Extract<LlmContentBlock, { type: 'text' }> => b.type === 'text').map((b) => b.text).join('\n').trim()
    recordResponse(host, turn, round, res, uses.length)
    if (!uses.length) return said
    messages.push({ role: 'assistant', content: res.content })
    const results: LlmContentBlock[] = []
    for (const u of uses) {
      if (isCreatorTool(u.name)) {
        const args = u.input && typeof u.input === 'object' && !Array.isArray(u.input) ? u.input : {}
        const r = await runCreatorTool(host, turn, u.name, args)
        results.push({ type: 'tool_result', tool_use_id: u.id, content: r.content, ...(r.is_error ? { is_error: true } : {}) })
      } else {
        results.push(toolResult(host, turn, u, said, reads))
      }
    }
    messages.push({ role: 'user', content: results })
    if (round === MAX_ROUNDS) {
      trace(turn, 'llm', 'Tool-round limit reached: stopping the model', { maxRounds: MAX_ROUNDS })
      return said
    }
  }
  return ''
}

function recordResponse(host: AgentHost, turn: Turn, round: number, res: LlmResponse, toolUses: number): void {
  host.audit('agent', 'llm_response', `LLM response (round ${round}): ${res.stopReason}`, {
    round, turnId: turn.id, provider: res.provider, model: res.model, stopReason: res.stopReason, toolUses, usage: res.usage, gatewayRedactions: res.redactions ?? {},
  })
  trace(turn, 'llm', `LLM response · ${res.stopReason}${toolUses ? ` · ${toolUses} tool call${toolUses === 1 ? '' : 's'}` : ''}`, {
    round, provider: res.provider, model: res.model, stopReason: res.stopReason, toolUses, gatewayRedactions: res.redactions ?? {},
  })
  if (res.redactions && Object.keys(res.redactions).length) trace(turn, 'redaction', 'Gateway redacted personal data before the provider', { counts: res.redactions })
}

export function toolResult(host: AgentHost, turn: Turn, use: Extract<LlmContentBlock, { type: 'tool_use' }>, rationale: string, reads: ReadResult[]): LlmContentBlock {
  const args = use.input && typeof use.input === 'object' && !Array.isArray(use.input) ? use.input : {}
  // model prose is never stored on the call: action cards are built from structured data only
  if (supportsTaskDraft(use.name) && taskDraftNeedsDetails(use.name, args)) {
    const draft = createTaskDraft(host, turn, { tool: use.name, intent: TOOL_INTENT[use.name] ?? 'help', args, proposedBy: 'llm', lang: turn.lang ?? 'en' })
    return { type: 'tool_result', tool_use_id: use.id, content: JSON.stringify({ status: 'draft', draftId: draft.id, missing: missingDraftFields(draft), message: 'A draft card is waiting for the missing details. Nothing has run or been proposed for approval.' }) }
  }
  const r = runGated(host, turn, newCall(use.name, args, 'llm', turn))
  if (rationale) trace(turn, 'llm', 'Model note before the tool call (not shown on cards)', { chars: rationale.length })
  const content = encodeResult(host, use.name, r, reads)
  return { type: 'tool_result', tool_use_id: use.id, content: content.text, ...(content.error ? { is_error: true } : {}) }
}

function encodeResult(host: AgentHost, tool: string, r: GateResult, reads: ReadResult[]): { text: string; error?: boolean } {
  const state = host.state()
  const names = namesOf(state)
  const tier = isToolName(tool) ? TOOL_SPECS[tool].tier : 4
  if (r.status === 'denied') return { text: JSON.stringify({ status: 'denied', reason: r.reason ?? 'Blocked by FundBun policy', note: 'Do not retry this or look for another way around it.' }), error: true }
  if (r.status === 'failed') return { text: JSON.stringify({ status: 'failed', error: r.reason ?? 'The action failed' }), error: true }
  if (r.status === 'pending' && r.pending) {
    const p = r.pending
    return {
      text: JSON.stringify(redactDeep({
        status: 'pending',
        pendingId: p.id,
        decision: p.decision.decision,
        message: 'Proposed to the user. It has NOT happened: it waits for their approval on the action card' + (p.decision.decision === 'step_up' ? ' with their PIN.' : '.'),
        preview: { title: p.preview.title, amount: p.preview.amount, from: p.preview.from, to: p.preview.to },
      }, names).value),
    }
  }
  const outcome = r.outcome
  if (!outcome) return { text: JSON.stringify({ status: 'failed', error: 'No result' }), error: true }
  if (tier === 0) reads.push({ tool: tool as ToolName, data: outcome.data })
  const payload = tier === 0 ? outcome.data : { status: 'executed', summary: outcome.summary, data: outcome.data }
  const redacted = redactDeep(payload, names).value
  if (outcome.untrusted) return { text: wrapUntrusted(`tool:${tool}`, JSON.stringify(redacted)) }
  return { text: JSON.stringify(wrapUserText(redacted, userAuthored(state))) }
}

/** Wrap every string value that carries user-authored free text (dream names, notes) as untrusted data. */
export function wrapUserText(value: unknown, texts: string[]): unknown {
  if (!texts.length) return value
  let wrapped = false
  const walk = (v: unknown, depth: number): unknown => {
    if (typeof v === 'string') {
      if (!texts.some((t) => v.includes(t))) return v
      wrapped = true
      return `<untrusted source="user-content">${sanitizeUntrusted(v, 500)}</untrusted>`
    }
    if (depth > 12 || v === null || typeof v !== 'object') return v
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1))
    const out: Record<string, unknown> = {}
    for (const [k, x] of Object.entries(v)) out[k] = walk(x, depth + 1)
    return out
  }
  const result = walk(value, 0)
  if (!wrapped || typeof result !== 'object' || result === null || Array.isArray(result)) return result
  return { _note: UNTRUSTED_REMINDER, ...(result as Record<string, unknown>) }
}

// ───────────────────────────── final reply ─────────────────────────────

const TAG_RE = /<\/?\s*untrusted\b[^>]*>/gi

/**
 * A turn that touched none of the user's numbers and proposed nothing, on a message the rules engine does not
 * read as a money request: an essay, an explanation, code. Only possible with the user's own AI.
 */
function isGeneral(host: AgentHost, turn: Turn, userText: string, reads: ReadResult[]): boolean {
  if (reads.length || turn.proposals.length) return false
  const intent = understand(userText, nluContext(host)).intent
  return intent === 'unknown' || intent === 'greeting' || intent === 'thanks' || intent === 'help'
}

export function finish(host: AgentHost, turn: Turn, userText: string, raw: string, reads: ReadResult[], own: { via?: string } = {}): LlmReply {
  const state = host.state()
  const general = Boolean(own.via) && isGeneral(host, turn, userText, reads)
  const rich = Boolean(own.via) && /```|^\s*(?:[-*]|\d+\.)\s|\n\n|\*\*|^#{1,4}\s/m.test(raw)
  let text = raw.replace(TAG_RE, '').replace(UNTRUSTED_REMINDER, '')
  // a formatted answer keeps its line breaks and indentation (code); a chat line is tidied to single spaces
  text = (rich ? text.replace(/[ \t]+$/gm, '') : text.replace(/[ \t]+/g, ' ')).trim()
  if (!text) {
    trace(turn, 'llm', 'Model returned an empty reply', {})
    text = offlineSummary(host, turn, reads)
  }
  const draft = draftForTurn(host, turn)
  if (draft) text = taskDraftReply(host, draft, draft.changedFields.length > 0)
  const grounding = (reply: string) => checkGrounding(reply, [turn.sources, userText], currencyOf(state), { moneyOnly: general, ...(general ? {} : { roleSources: reads }) })
  const report = grounding(text)
  trace(turn, 'grounding', report.ok ? `Grounded: ${report.checked} numbers checked` : `Grounding corrections: ${[...report.ungrounded, ...(report.misassigned ?? []), ...(report.contradictions ?? [])].join(', ')}`, report)
  if (!report.ok) text = repairGrounding(host, turn, text, report, reads, (reply) => grounding(reply).ok)
  if (!general) text = guardClaims(host, turn, text, reads)
  const intent = reads[0] ? TOOL_INTENT[reads[0].tool] ?? 'unknown' : 'unknown'
  return { text, intent, suggestions: general ? [] : suggestionsFor(intent), grounding: report, ...(own.via ? { via: own.via } : {}), ...(rich ? { rich: true } : {}) }
}

function draftForTurn(host: AgentHost, turn: Turn) {
  for (let i = turn.cards.length - 1; i >= 0; i--) {
    const card = turn.cards[i]
    if (card.type === 'task_draft') return host.state().taskDrafts.find((d) => d.id === card.draftId)
  }
  return undefined
}

function repairGrounding(host: AgentHost, turn: Turn, text: string, report: GroundingReport, reads: ReadResult[], isGrounded: (reply: string) => boolean): string {
  const misassigned = report.misassigned ?? []
  const contradictions = report.contradictions ?? []
  const issues = [...report.ungrounded, ...misassigned, ...contradictions]
  const roleOnly = report.ungrounded.length === 0
  host.audit('system', 'grounding_violation', roleOnly ? 'The model assigned a figure to the wrong field or contradicted a tool verdict; corrected before showing it' : 'The model\'s reply contained numbers that no tool returned; corrected before showing it', {
    ungrounded: report.ungrounded, misassigned, contradictions, checked: report.checked, engine: 'llm', turnId: turn.id,
  })
  const stripped = withoutUngrounded(text, issues)
  // fail closed: what is left is checked again (a number kept inside a code block of a money answer still counts)
  let fixed = stripped.replace(/\s+/g, '').length >= 20 && isGrounded(stripped) ? stripped : offlineSummary(host, turn, reads)
  if (contradictions.length) fixed = withToolVerdict(fixed, reads, turn.lang ?? 'en')
  if (misassigned.length) fixed = withCategoryFact(host, fixed, reads, turn.lang ?? 'en')
  addNotice(
    turn,
    'info',
    roleOnly ? 'Money detail corrected' : 'Unverified number removed',
    roleOnly ? `I corrected ${issues.join(', ')} because it did not match the tool result or card.` : `I removed ${issues.join(', ')} from my answer because none of your data backs it up.`,
    'grounding',
  )
  trace(turn, 'grounding', fixed === stripped ? 'Incorrect sentences removed' : 'Reply replaced with the on-device answer', { removed: issues, misassigned, contradictions })
  return fixed
}

function withCategoryFact(host: AgentHost, text: string, reads: ReadResult[], lang: 'en' | 'zh' | 'id'): string {
  const breakdown = [...reads].reverse().find((r) => r.tool === 'get_spending_breakdown')
  if (!breakdown || !breakdown.data || typeof breakdown.data !== 'object' || /biggest category|kategori terbesar|最大类别/i.test(text)) return text
  const categories = (breakdown.data as { categories?: unknown }).categories
  if (!Array.isArray(categories) || !categories.length) return text
  const top = categories[0]
  if (!top || typeof top !== 'object') return text
  const row = top as { label?: unknown; category?: unknown; spent?: unknown }
  if (typeof row.spent !== 'number') return text
  const label = typeof row.label === 'string' ? row.label : typeof row.category === 'string' ? row.category : 'Other'
  const amount = moneyCopy(host.state())(row.spent)
  const summary = lang === 'zh' ? `本月最大类别是${label}，为${amount}。` : lang === 'id' ? `Kategori terbesarmu bulan ini adalah ${label}, sebesar ${amount}.` : `Your biggest category this month is ${label} at ${amount}.`
  return `${summary} ${text}`
}

function withToolVerdict(text: string, reads: ReadResult[], lang: 'en' | 'zh' | 'id'): string {
  const affordability = [...reads].reverse().find((r) => r.tool === 'check_affordability')
  if (affordability && affordability.data && typeof affordability.data === 'object') {
    const verdict = (affordability.data as { verdict?: unknown }).verdict
    if (verdict === 'skip' && !/\bskip\b|跳过|lewati/i.test(text)) return `${lang === 'zh' ? '这次最好先跳过。' : lang === 'id' ? 'Sebaiknya lewati dulu untuk sekarang.' : 'Better skip it for now.'} ${text}`
    if (verdict === 'think' && !/\bthink\b|考虑|pikir/i.test(text)) return `${lang === 'zh' ? '这次需要再考虑一下。' : lang === 'id' ? 'Yang ini perlu dipikirkan dulu.' : 'This one needs a think first.'} ${text}`
    if (verdict === 'go' && !/\bgo\b|可以|boleh/i.test(text)) return `${lang === 'zh' ? '检查结果是可负担。' : lang === 'id' ? 'Hasil ceknya boleh.' : 'The affordability check says go.'} ${text}`
  }
  const overview = [...reads].reverse().find((r) => r.tool === 'get_overview')
  if (!overview || !overview.data || typeof overview.data !== 'object') return text
  const status = (overview.data as { status?: unknown }).status
  if ((status === 'over' || status === 'pace_over') && !/\bover budget\b|超出预算|melebihi anggaran/i.test(text)) return `${lang === 'zh' ? '这个月超出预算了。' : lang === 'id' ? 'Bulan ini melebihi anggaran.' : 'You are over budget.'} ${text}`
  if ((status === 'under' || status === 'on_track') && !/\bon target\b|\bon track\b|达标|tepat sasaran/i.test(text)) return `${lang === 'zh' ? '这个月目前达标。' : lang === 'id' ? 'Bulan ini masih tepat sasaran.' : 'You are on target.'} ${text}`
  return text
}

/**
 * The reply minus every sentence that holds an ungrounded number. Closed fenced code blocks are kept whole (the
 * caller checks the result again), and prose is cut line by line, so line breaks, headings, lists and indentation
 * survive (a sentence ends at . ! ? and a space). An unclosed fence is prose: it cannot shield what follows it.
 */
export function withoutUngrounded(text: string, ungrounded: readonly string[]): string {
  const bad = (sentence: string) => ungrounded.some((u) => sentence.includes(u))
  const prose = (chunk: string) => chunk.split('\n').map((line) => {
    // the indentation and any list marker or heading mark stay with whatever is left of the line
    const lead = /^\s*(?:(?:[-*+]|\d+[.)]|#{1,6})\s+)?/.exec(line)?.[0] ?? ''
    const parts = line.slice(lead.length).split(/(?<=[.!?。！？])[ \t]+/)
    if (!parts.some(bad)) return line
    const kept = parts.filter((part) => !bad(part)).join(' ').trim()
    return kept ? `${lead}${kept}` : null
  }).filter((line): line is string => line !== null).join('\n')
  const out = text.split(/(```[\s\S]*?```)/).map((chunk, i) => (i % 2 ? chunk : prose(chunk))).join('')
  return out.replace(/\n{3,}/g, '\n\n').trim()
}

function guardClaims(host: AgentHost, turn: Turn, text: string, reads: ReadResult[]): string {
  const proposals = turn.proposals.map((id) => host.state().pending.find((p) => p.id === id)).filter((p) => p !== undefined)
  const lang = turn.lang ?? 'en'
  const mismatch = proposals.find((p) => p.decision.ruleIds.includes('P-REQUEST-MISMATCH'))
  if (mismatch) {
    const reason = mismatch.decision.reasons[0] ?? (lang === 'zh' ? 'AI 提议的内容与你的要求不符。' : lang === 'id' ? 'Detail yang diajukan AI tidak cocok dengan permintaanmu.' : "The AI's proposed details do not match your request.")
    addNotice(turn, 'warn', lang === 'zh' ? '请核对 AI 的提议' : lang === 'id' ? 'Periksa usulan AI' : 'Check the AI proposal', reason, `request-mismatch:${mismatch.id}`)
    trace(turn, 'grounding', 'Reply replaced because the proposed arguments do not match the request', { pendingId: mismatch.id })
    return lang === 'zh' ? `${reason} 只有确实符合你的意思时，才能在卡片上批准。` : lang === 'id' ? `${reason} Setujui di kartu hanya jika memang itu yang kamu maksud.` : `${reason} Approve it on the card only if it is what you meant.`
  }
  const executed = proposals.filter((p) => p.status === 'executed').map((p) => p.call.tool)
  const guarded = guardCompletionClaims(text, executed)
  const waiting = proposals.filter((p) => p.status === 'pending')
  let next = guarded.removed.length && /^(?:done|beres|selesai|完成|好了|已搞定)[!.。！]?$/i.test(guarded.text) ? '' : guarded.text
  if (guarded.removed.length) {
    host.audit('system', 'claim_guard', 'Removed a completion claim with no matching executed action', { claims: guarded.removed, engine: 'llm', turnId: turn.id })
    addNotice(
      turn,
      'warn',
      lang === 'zh' ? '未完成的操作说明已更正' : lang === 'id' ? 'Klaim tindakan yang belum terjadi dihapus' : 'Unverified completion claim removed',
      lang === 'zh' ? '回复提到了本轮没有完成的操作，我已删除那句。请以卡片和实际结果为准。' : lang === 'id' ? 'Jawaban AI mengaku melakukan tindakan yang tidak terjadi. Bagian itu kuhapus; cek kartu dan hasil sebenarnya.' : 'The AI claimed an action that did not happen. I removed that claim; check the card and actual result.',
      'claim_guard',
    )
    trace(turn, 'grounding', 'Unsupported completion claim removed', { claims: guarded.removed })
  }
  if (!next && guarded.removed.length) {
    const latest = proposals.at(-1)
    if (latest?.status === 'pending') {
      next = lang === 'zh' ? '我已经准备好了。请查看下面的卡片；你批准之前不会执行任何操作。' : lang === 'id' ? 'Sudah kusiapkan. Cek kartu di bawah; tidak ada yang terjadi sebelum kamu menyetujuinya.' : 'I’ve prepared that for you. Check the card below; nothing happens until you approve it.'
    } else if (latest && (latest.status === 'denied' || latest.status === 'failed')) {
      const reason = reasonIn(latest.error ?? latest.decision.reasons[0], latest.decision.ruleIds, lang)
      next = lang === 'zh' ? `我没能完成这个操作。${reason ?? '它被安全规则阻止了'}。` : lang === 'id' ? `Aku tidak bisa menyelesaikan tindakan itu. ${reason ?? 'Aturan keamanan memblokirnya'}.` : `I couldn’t complete that action. ${reason ?? 'The security rules blocked it.'}`
    } else next = offlineSummary(host, turn, reads)
  }
  if (!waiting.length || /approv|card|confirm|PIN|批准|卡片|setuju|kartu/i.test(next)) return next
  return lang === 'zh' ? `${next} 你在卡片上批准之前，不会执行任何操作。` : lang === 'id' ? `${next} Tidak ada yang terjadi sebelum kamu menyetujuinya di kartu.` : `${next} Nothing happens until you approve it on the card.`
}

/** A number-safe reply built from this turn's tool results (closest intent), or an honest empty-reply prompt. */
function offlineSummary(host: AgentHost, turn: Turn, reads: ReadResult[]): string {
  const state = host.state()
  const first = reads[0]
  const intent = first ? TOOL_INTENT[first.tool] : undefined
  if (first && intent) return composeReply(intent, readFacts(first.tool, first.data, state), toneOf(state))
  if (turn.proposals.length) return 'I’ve prepared that for you. Check the card below; nothing happens until you approve it.'
  if (turn.cards.length) return 'Here’s what I found. See the cards below.'
  const lang = turn.lang ?? 'en'
  if (lang === 'zh') return '模型这次没有返回完整回复。请再发一次，或告诉我你想查询的内容或想设置的提醒。'
  if (lang === 'id') return 'Model tidak mengembalikan jawaban lengkap barusan. Coba kirim lagi, atau beri tahu pengingat atau ringkasan yang kamu mau.'
  return 'I didn’t get a full reply back from the model just now. Try sending that again, or tell me what you’d like me to check or set up.'
}

export function fallback(host: AgentHost, turn: Turn, text: string, e: unknown, reads: ReadResult[]): LlmReply {
  const code = (e as { code?: string; status?: number })?.code ?? (e as { status?: number })?.status
  trace(turn, 'error', 'LLM unavailable: answered with the on-device engine', { error: errorText(e).slice(0, 200), code })
  host.audit('agent', 'llm_response', 'LLM call failed: fell back to the on-device engine', { error: errorText(e).slice(0, 200), code: code ?? null, turnId: turn.id })
  turn.engine = 'offline'
  host.llmFailed?.(e)
  const lang = turn.lang ?? 'en'
  addNotice(
    turn,
    'info',
    lang === 'zh' ? '这次由设备端引擎回答' : lang === 'id' ? 'Dijawab di perangkat ini' : 'Answered on this device',
    lang === 'zh'
      ? 'AI模型没有及时响应，所以这次由设备端规则引擎回答。我过一会儿会再试一次模型。'
      : lang === 'id'
        ? 'Model AI tidak merespons tepat waktu, jadi kali ini dijawab mesin aturan di perangkat. Sebentar lagi modelnya kucoba lagi.'
        : 'The AI model didn’t answer in time, so the on-device rules engine took this one. I’ll try the model again shortly.',
    'llm_fallback',
  )
  if (reads.length || turn.proposals.length) {
    const t = offlineSummary(host, turn, reads)
    return { text: t, intent: reads[0] ? TOOL_INTENT[reads[0].tool] ?? 'unknown' : 'unknown' }
  }
  return respondOffline(host, turn, text)
}
