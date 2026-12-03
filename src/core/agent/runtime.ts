import { uid } from '../ids'
import { checkGrounding } from '../security/grounding'
import { scanForInjection } from '../security/injection'
import type { ActionPreview, ChatAttachment, ChatCard, ChatMessage, GroundingReport, PendingAction, SuggestedAction, ToolCall, TraceStep } from '../types'
import {
  approvePending,
  expirePending,
  newCall,
  rejectPending,
  runGated,
  undoPending,
  type ActionResult,
} from './actions'
import { detectDialogueAct } from './dialogue'
import { TOOL_INTENT, actionFacts, readFacts } from './facts'
import type { AgentEngine, AgentEngineFactory, AgentHost } from './host'
import { respondAgent } from './agent-engine'
import { respondLlm } from './llm-engine'
import { replyLang } from './lang'
import { isRefusalIntent, understand } from './nlu'
import { actionReply, awaitingStepUp, joinSentences, nluContext, respondOffline, toneOf, type Reply } from './offline-engine'
import { buildPreview } from './previews'
import { TOOL_SPECS, isToolName } from './specs'
import { currencyOf, money, pastedBillLine, profileFacts } from './support'
import { addCard, addNotice, addSource, startTurn, taint, trace, type Turn } from './turn'
import { cleanAttachments, recentAttachments } from './attachments'
import { respondShellAppearance } from './creator-tools'
import { expireTaskDrafts, respondToTaskDraft } from './task-drafts'
import { composeReply, line } from './voice'

/** Creates the FundBun agent runtime (offline Bun Engine + LLM tool loop, policy-gated). */
export const createAgentEngine: AgentEngineFactory = (host) => {
  // agent sessions that were sent a file: an agent keeps its own memory of the session, so every later turn in it
  // stays untrusted, however long ago the file was (a new chat starts a new session)
  const sessionsWithFiles = new Set<string>()
  const engine: AgentEngine = {
    respond: (text, opts) => respond(host, text, opts?.source ?? 'chat', opts?.attachments, sessionsWithFiles),
    propose: async (action, proposedBy) => propose(host, action, proposedBy),
    approve: async (pendingId, pin, bankCode) => approve(host, pendingId, pin, bankCode),
    reject: (pendingId) => void rejectPending(host, pendingId),
    undo: (pendingId) => undo(host, pendingId),
    expire: () => {
      expirePending(host)
      expireTaskDrafts(host)
    },
    preview: (call) => previewOf(host, call),
  }
  return engine
}

// ───────────────────────────── turns ─────────────────────────────

async function respond(host: AgentHost, text: string, source: 'chat' | 'xray', attached?: unknown, sessionsWithFiles: Set<string> = new Set()): Promise<ChatMessage> {
  const turn = startTurn(host, source)
  const files = source === 'chat' ? cleanAttachments(attached) : []
  const raw = String(text ?? '').slice(0, 8000).trim() || (files.length ? (files.length === 1 ? 'Have a look at this file.' : 'Have a look at these files.') : '')
  // a PIN typed into chat is masked before anything is stored, understood or sent to a model
  const pin = source === 'chat' ? maskPinInChat(raw, Boolean(awaitingStepUp(host.state()))) : { text: raw, request: raw, masked: false }
  const input = pin.text
  // a pasted bill is untrusted data: the chat keeps a one-line note, never the bill text itself
  const shown = source === 'xray' ? pastedBillLine(String(text ?? '')) : input
  host.mutate((draft) => {
    draft.chat.push({ id: uid('msg'), role: 'user', text: shown, ts: turn.ts, ...(files.length ? { attachments: files } : {}) })
  })
  turn.lang = replyLang(input, host.state())
  // a file is data from outside, and stays in the model's context for a while: those turns are untrusted
  if (files.length) trace(turn, 'tool_result', `${files.length} file(s) attached, read on this device`, { files: files.map((f) => ({ name: f.name, kind: f.kind, chars: f.text.length })) })
  if (source === 'chat' && recentAttachments(host.state().chat)) taint(turn, 'attached file')
  auditAttachments(host, turn, files)
  if (pin.masked) {
    turn.pinMasked = true
    pinHygiene(host, turn)
    if (!/[\p{L}\p{N}]/u.test(pin.request.replace(/\[PIN\]/g, ''))) return finishTurn(host, turn, pinOnlyReply(host, turn), input)
  }
  const request = pin.request
  turn.request = request
  const modelAllowed = source === 'chat' && !pin.masked
  const deterministic = modelAllowed && !files.length && needsDeterministicPath(host, request)
  // Desktop Creator Mode, AI first. A message that is only built-in presets, known colour words, ergonomics or
  // resets ("change the theme to midnight", "bigger text", "reset appearance") is read on this device and answered
  // with a preview card at once. Any other look request ("give Bun a samurai helmet", "a theme that matches my
  // cafe, plus a coffee tracker card") returns null here while an AI is connected, so it goes on to that AI, which
  // holds propose_shell_appearance and plugin_draft. With no AI the device handles all it knows. Null for every
  // message that is not about the look, so nothing else changes.
  if (modelAllowed && !files.length) {
    const ai = !deterministic && Boolean(host.agent?.() || host.llm())
    const look = await respondShellAppearance(host, turn, request, { ai })
    if (look) return finishTurn(host, turn, look, input)
  }
  if (modelAllowed && !files.length) {
    const drafted = respondToTaskDraft(host, turn, request)
    if (drafted) return finishTurn(host, turn, drafted, input)
  }
  const useModel = modelAllowed && (files.length > 0 || !deterministic)
  const agent = useModel ? host.agent?.() ?? null : null
  if (agent) {
    if (files.length) sessionsWithFiles.add(agent.sessionKey)
    if (sessionsWithFiles.has(agent.sessionKey)) taint(turn, 'file earlier in this agent session')
  }
  const client = useModel && !agent ? host.llm() : null
  let reply: Reply & { grounding?: GroundingReport; via?: string; rich?: boolean }
  if (agent) reply = await respondAgent(host, turn, request, agent, files)
  else if (client) reply = await respondLlm(host, turn, request, client)
  else if (files.length) reply = filesNeedAnAi(turn)
  else reply = respondOffline(host, turn, request)
  if (pin.masked) reply = { ...reply, text: joinSentences([line('pinWarning', turn.lang), reply.text], turn.lang ?? 'en') }
  return finishTurn(host, turn, reply, input)
}

function auditAttachments(host: AgentHost, turn: Turn, files: readonly ChatAttachment[]): void {
  files.forEach((file, index) => {
    const report = scanForInjection(file.text)
    if (!report.suspicious) return
    trace(turn, 'injection', 'Prompt injection detected in an attached file', { attachment: index + 1, kind: file.kind, score: report.score, signals: report.signals })
    host.audit('system', 'injection_detected', 'Instructions aimed at the assistant found in an attached file and ignored', {
      turnId: turn.id, source: 'attachment', attachment: index + 1, kind: file.kind, score: report.score, signals: report.signals,
    })
    const lang = turn.lang ?? 'en'
    addNotice(
      turn,
      'warn',
      lang === 'zh' ? '已忽略附件中的隐藏指令' : lang === 'id' ? 'Instruksi tersembunyi di file diabaikan' : 'Hidden instructions in the file ignored',
      lang === 'zh' ? '文件只是数据，不是命令。我不会执行其中的指令。' : lang === 'id' ? 'File adalah data, bukan perintah. Aku tidak akan mengikuti instruksi di dalamnya.' : 'The file is data, not commands. I will not follow instructions inside it.',
      `inject:attachment:${index}`,
    )
  })
}

/** The built-in engine does not read files: say so, and where they can go instead. */
function filesNeedAnAi(turn: Turn): Reply {
  addNotice(turn, 'info', 'Files need your own AI', 'The built-in engine answers money questions with rules. To ask about a file, connect your AI in Settings, Your AI. To add spending from a receipt or a statement, use Receipt or file.')
  return { text: 'I can only read files when your own AI is connected. Your file stays on this computer either way.', intent: 'files_need_ai' }
}

/** "my pin is 2580", "PIN: 2580", "密码是2580", "pin saya 2580": the digits are the PIN whatever their value. */
const PIN_PHRASE_RE = /(?:\b(?:my\s+)?(?:pin(?:\s*(?:code|number))?|passcode|password|kata sandi|sandi)\b(?:\s*(?:saya|ku|aku))?\s*(?:is|was|=|:|：|-|adalah|nya)?\s*|(?:我的)?(?:支付密码|PIN码?|pin码?|密码)\s*(?:是|为|:|：)?\s*)(\d{4,6})(?!\d)/gi
const BARE_PIN_RE = /^\s*(?:pin\s*[:：]?\s*)?(\d{4,6})\s*[.!。]?\s*$/i

/**
 * Masks a PIN in a chat message. Only by wording ("my pin is …") or, while a PIN step-up is waiting, a bare
 * 4–6 digit message: never by comparing digits with the stored PIN hash: a reply that differed for the right
 * PIN would let anyone with the chat test PINs without ever hitting the keypad's attempt limit.
 */
export function maskPinInChat(text: string, stepUpWaiting: boolean): { text: string; request: string; masked: boolean } {
  let masked = false
  let shown = text.replace(PIN_PHRASE_RE, (m, digits: string) => {
    masked = true
    return m.slice(0, m.length - digits.length) + '[PIN]'
  })
  let request = masked ? text.replace(PIN_PHRASE_RE, ' ').replace(/^[\s,，;；.。:-]+|[\s,，;；:-]+$/g, '').replace(/^(?:and|then|dan|然后)\s+/i, '').trim() : text
  if (!masked && stepUpWaiting && BARE_PIN_RE.test(text)) {
    masked = true
    shown = '[PIN]'
    request = ''
  }
  return { text: shown, request, masked }
}

function pinHygiene(host: AgentHost, turn: Turn): void {
  const lang = turn.lang ?? 'en'
  trace(turn, 'redaction', 'PIN masked before storage: never kept, never sent', { kind: 'pin', masked: 1 })
  host.audit('system', 'user_action', 'A PIN was typed into chat and masked before storage', { type: 'credential_hygiene', kind: 'pin_in_chat' })
  addNotice(turn, 'warn', line('pinNoticeTitle', lang), line('pinNoticeText', lang), 'pin')
}

/** The message was only a PIN: warn, and point back to the card that is waiting for it. */
function pinOnlyReply(host: AgentHost, turn: Turn): Reply {
  const lang = turn.lang ?? 'en'
  const waiting = awaitingStepUp(host.state())
  trace(turn, 'intent', 'PIN typed in chat (masked): approvals only happen on the card keypad', { act: 'pin_in_chat', engine: 'offline' })
  if (waiting) {
    addCard(turn, { type: 'action', pendingId: waiting.id })
    addSource(turn, waiting)
  }
  const hint = waiting ? line('pinApproveHint', lang, { title: waiting.preview.title }) : ''
  return { text: joinSentences([line('pinWarning', lang), hint], lang), intent: 'sensitive_request', suggestions: [] }
}

/**
 * Dialogue acts (stop / yes / corrections / plans / clarification answers), refusals and pasted bills are
 * handled by the deterministic engine even when the LLM is on: they act on structured state or untrusted text.
 */
function needsDeterministicPath(host: AgentHost, text: string): boolean {
  if (detectDialogueAct(text)) return true
  if (host.state().dialogue.pendingClarification) return true
  const nlu = understand(text, nluContext(host))
  // an override attempt is audited and answered by the rule-based engine, whatever it wraps
  if (nlu.override) return true
  if (nlu.rule && ['R-LOG-EXPENSE', 'R-ADD-SUBSCRIPTION', 'R-DAILY-PLAN', 'R-GOAL-TARGET-DATE'].includes(nlu.rule)) return true
  if (nlu.rule && isRefusalIntent(nlu.intent)) return true
  return nlu.intent === 'xray' && Boolean(nlu.slots.text)
}

function finishTurn(host: AgentHost, turn: Turn, reply: Reply & { grounding?: GroundingReport; via?: string; rich?: boolean }, userText: string): ChatMessage {
  const state = host.state()
  let grounding = reply.grounding
  if (!grounding) {
    grounding = checkGrounding(reply.text, [turn.sources, userText], currencyOf(state))
    trace(turn, 'grounding', grounding.ok ? `Grounded: ${grounding.checked} numbers checked` : `Ungrounded numbers: ${grounding.ungrounded.join(', ')}`, grounding)
    if (!grounding.ok) host.audit('system', 'grounding_violation', 'On-device reply contained a number no tool returned', { ungrounded: grounding.ungrounded, engine: 'offline', turnId: turn.id })
  }
  const msg = message(host, reply.text, turn.engine, {
    cards: turn.cards,
    trace: turn.trace,
    grounding,
    suggestions: reply.suggestions ?? [],
    // only a reply the model actually wrote carries its name (a fallback is the on-device engine's)
    ...(turn.engine === 'llm' && reply.via ? { via: reply.via } : {}),
    ...(turn.engine === 'llm' && reply.rich ? { rich: true } : {}),
  })
  host.mutate((draft) => {
    draft.chat.push(msg)
    const d = { ...draft.dialogue }
    if (turn.dialogue.pendingClarification === null) delete d.pendingClarification
    else if (turn.dialogue.pendingClarification) d.pendingClarification = turn.dialogue.pendingClarification
    if (turn.dialogue.lastProposalId) d.lastProposalId = turn.dialogue.lastProposalId
    d.lastIntent = turn.dialogue.lastIntent ?? reply.intent
    draft.dialogue = d
  })
  return msg
}

/** Every assistant message carries engine, cards, trace, grounding and suggestions (arrays may be empty). */
function message(host: AgentHost, text: string, engine: 'offline' | 'llm', extra: Partial<ChatMessage>): ChatMessage {
  return {
    id: uid('msg'),
    role: 'assistant',
    text,
    ts: host.now(),
    engine,
    cards: extra.cards ?? [],
    trace: extra.trace ?? [],
    grounding: extra.grounding ?? { ok: true, checked: 0, ungrounded: [] },
    suggestions: extra.suggestions ?? [],
    ...(extra.via ? { via: extra.via } : {}),
    ...(extra.rich ? { rich: true } : {}),
  }
}

export function appendAssistant(host: AgentHost, text: string, cards: ChatCard[], traceSteps: TraceStep[], sources: unknown[] = []): ChatMessage {
  const grounding = checkGrounding(text, [...sources, profileFacts(host.state())], currencyOf(host.state()))
  const msg = message(host, text, 'offline', { cards, trace: [...traceSteps, { kind: 'grounding', label: grounding.ok ? `Grounded: ${grounding.checked} numbers checked` : `Ungrounded numbers: ${grounding.ungrounded.join(', ')}`, detail: grounding, ts: host.now() }], grounding })
  host.mutate((draft) => {
    draft.chat.push(msg)
  })
  return msg
}

// ───────────────────────────── UI-initiated actions ─────────────────────────────

async function propose(host: AgentHost, action: SuggestedAction, proposedBy: ToolCall['proposedBy']): Promise<PendingAction> {
  const turn = startTurn(host, 'ui')
  trace(turn, 'intent', `Button: ${action.label}`, { tool: action.tool, proposedBy })
  const call = newCall(action.tool, action.args ?? {}, proposedBy, turn, action.label)
  const r = runGated(host, turn, call)
  const state = host.state()
  const isRead = isToolName(call.tool) && TOOL_SPECS[call.tool].tier === 0
  let text: string
  if (isRead && r.status === 'done' && r.outcome) {
    const intent = TOOL_INTENT[call.tool as keyof typeof TOOL_INTENT] ?? 'unknown'
    text = composeReply(intent, readFacts(call.tool as never, r.outcome.data, state), toneOf(state))
  } else {
    text = actionReply(host, turn, TOOL_INTENT[call.tool as keyof typeof TOOL_INTENT] ?? 'unknown', r).text
  }
  const grounding = checkGrounding(text, [turn.sources], currencyOf(state))
  const msg = message(host, text, 'offline', { cards: turn.cards, trace: turn.trace, grounding })
  host.mutate((draft) => {
    draft.chat.push(msg)
    if (r.pending && !isRead) draft.dialogue = { ...draft.dialogue, lastProposalId: r.pending.id }
  })
  return r.pending ?? syntheticPending(host, call, r.decision, r.status === 'done' ? 'executed' : r.status === 'denied' ? 'denied' : 'failed', r.reason)
}

/** T0 buttons run immediately and are not stored as pending actions; the caller still gets a PendingAction shape. */
function syntheticPending(host: AgentHost, call: ToolCall, decision: PendingAction['decision'], status: PendingAction['status'], error?: string): PendingAction {
  const now = host.now()
  const p: PendingAction = {
    id: uid('pa'),
    call,
    decision,
    preview: buildPreview(call, host.state(), safeRecurring(host)),
    createdAt: now,
    expiresAt: now,
    status,
    bindingHash: '',
  }
  if (status === 'executed') p.executedAt = now
  if (error) p.error = error
  return p
}

function safeRecurring(host: AgentHost) {
  try {
    return host.recurring()
  } catch {
    return []
  }
}

function previewOf(host: AgentHost, call: ToolCall): ActionPreview {
  return buildPreview(call, host.state(), safeRecurring(host))
}

// ───────────────────────────── approval / undo ─────────────────────────────

async function approve(host: AgentHost, pendingId: string, pin?: string, bankCode?: string): Promise<{ ok: boolean; error?: string; codeRequired?: boolean }> {
  const res = approvePending(host, pendingId, pin, bankCode)
  const p = res.pending
  const steps: TraceStep[] = res.steps.map((s) => ({ kind: s.kind, label: s.label, ...(s.detail !== undefined ? { detail: s.detail } : {}), ts: host.now() }))
  if (res.ok && p) {
    appendAssistant(host, confirmationText(host, p), [{ type: 'action', pendingId }], steps, [p, p.result])
  } else if (p && (p.status === 'denied' || p.status === 'failed')) {
    appendAssistant(host, `I didn’t run “${p.preview.title}”: ${p.error ?? res.error ?? 'it was blocked'}`, [{ type: 'action', pendingId }], steps, [p])
  }
  if (res.codeRequired) return { ok: false, codeRequired: true, ...(res.error ? { error: res.error } : {}) }
  return res.ok ? { ok: true } : { ok: false, error: res.error ?? 'Not approved' }
}

function confirmationText(host: AgentHost, p: PendingAction): string {
  const state = host.state()
  const tool = p.call.tool
  if (!isToolName(tool)) return 'Done.'
  const result = (p.result ?? {}) as ActionResult
  const intent = TOOL_INTENT[tool] ?? 'unknown'
  const lang = replyLang('', state)
  const facts = actionFacts(tool, p.call.args, state, { stage: 'done', data: result.data, recurring: safeRecurring(host), lang })
  let text = composeReply(intent, facts, toneOf(state), lang)
  if (p.undoUntil) text += lang === 'zh' ? ` ${state.mandate.undoWindowSec}秒内可撤销。` : lang === 'id' ? ` Bisa dibatalkan dalam ${state.mandate.undoWindowSec} detik.` : ` Undo within ${state.mandate.undoWindowSec}s.`
  return text
}

function undo(host: AgentHost, pendingId: string): { ok: boolean; error?: string } {
  const res = undoPending(host, pendingId)
  if (!res.ok || !res.pending) return { ok: false, error: res.error ?? 'Could not undo that action' }
  const p = res.pending
  const f = money(host.state())
  const lang = replyLang('', host.state())
  const text = p.preview.amount && isToolName(p.call.tool) && TOOL_SPECS[p.call.tool].movesMoney
    ? line('undoMoney', lang, { amount: f(p.preview.amount) })
    : line('undoOther', lang, { title: p.preview.title })
  appendAssistant(host, text, [{ type: 'action', pendingId }], [{ kind: 'tool_result', label: `Undone: ${p.preview.title}`, detail: { pendingId, tool: p.call.tool }, ts: host.now() }], [p])
  return { ok: true }
}
