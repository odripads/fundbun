import { CATEGORIES } from '../categories'
import { addDays } from '../dates'
import { uid } from '../ids'
import { parseAmount } from '../money'
import type { AppState, Cadence, CategoryId, Currency, TaskDraft, TaskDraftTool, ToolCall } from '../types'
import { newCall, runGated, type GateResult } from './actions'
import { detectDialogueAct, slotHints } from './dialogue'
import type { AgentHost } from './host'
import { replyLang, type Lang } from './lang'
import { normalizeText, understand } from './nlu'
import { addMinutes, findBill, findDream, isAfter, money, nluContextOf, summarizeArgs } from './support'
import { addCard, addSource, startTurn, taint, trace, type Turn } from './turn'
import { categoryName, joinList } from './voice-i18n'

export const TASK_DRAFT_TTL_MIN = 10

export type TaskFieldKind = 'money' | 'text' | 'date' | 'goal' | 'bill' | 'category' | 'cadence' | 'source' | 'tripwireKind'

export interface TaskDraftField {
  key: string
  kind: TaskFieldKind
  required: boolean
  labels: Record<Lang, string>
  /** kept for the policy gate but never shown or asked for (e.g. where a logged purchase came from) */
  hidden?: boolean
}

const field = (key: string, kind: TaskFieldKind, required: boolean, en: string, zh: string, id: string): TaskDraftField => ({
  key, kind, required, labels: { en, zh, id },
})

const GOAL = field('goalId', 'goal', true, 'Goal', '目标', 'Impian')
const AMOUNT = field('amount', 'money', true, 'Amount', '金额', 'Jumlah')

const FIELDS: Record<TaskDraftTool, TaskDraftField[]> = {
  transfer_to_goal: [GOAL, AMOUNT],
  withdraw_from_goal: [GOAL, AMOUNT],
  pay_bill: [field('billId', 'bill', true, 'Bill', '账单', 'Tagihan'), field('date', 'date', false, 'Pay date (optional)', '付款日期（可选）', 'Tanggal bayar (opsional)')],
  log_spending: [
    field('merchant', 'text', true, 'Shop or service', '商家', 'Toko atau layanan'), AMOUNT,
    field('date', 'date', true, 'Purchase date', '消费日期', 'Tanggal pembelian'),
    field('category', 'category', true, 'Category', '类别', 'Kategori'),
    { ...field('source', 'source', true, 'Source', '来源', 'Sumber'), hidden: true },
  ],
  create_tripwire: [
    field('kind', 'tripwireKind', true, 'Tripwire type', '警戒线类型', 'Jenis tripwire'),
    field('threshold', 'money', true, 'Threshold', '阈值', 'Ambang'),
    field('category', 'category', false, 'Category', '类别', 'Kategori'),
  ],
  add_subscription: [
    field('name', 'text', true, 'Subscription name', '订阅名称', 'Nama langganan'), AMOUNT,
    field('cadence', 'cadence', true, 'How often', '周期', 'Frekuensi'),
    field('nextDate', 'date', true, 'Next payment date', '下次付款日期', 'Tanggal pembayaran berikutnya'),
  ],
  set_daily_plan: [AMOUNT],
  set_goal_target_date: [GOAL, field('targetDate', 'date', true, 'Target date', '目标日期', 'Tanggal target')],
}

const TITLES: Record<TaskDraftTool, Record<Lang, string>> = {
  transfer_to_goal: { en: 'Set money aside', zh: '存入梦想', id: 'Sisihkan uang' },
  withdraw_from_goal: { en: 'Move money back from a goal', zh: '从目标取出', id: 'Ambil uang dari impian' },
  pay_bill: { en: 'Pay a bill', zh: '支付账单', id: 'Bayar tagihan' },
  log_spending: { en: 'Log a purchase', zh: '记一笔消费', id: 'Catat pembelian' },
  create_tripwire: { en: 'Create a tripwire', zh: '设置警戒线', id: 'Buat tripwire' },
  add_subscription: { en: 'Add a subscription', zh: '添加订阅', id: 'Tambah langganan' },
  set_daily_plan: { en: 'Set a daily amount', zh: '设置每日金额', id: 'Atur jumlah harian' },
  set_goal_target_date: { en: 'Set a goal target date', zh: '设置目标日期', id: 'Atur tanggal target impian' },
}

const DRAFT_TOOLS = new Set<string>(Object.keys(FIELDS))

export function supportsTaskDraft(tool: string): tool is TaskDraftTool {
  return DRAFT_TOOLS.has(tool)
}

/** Fields the user sees and edits on the card (internal ones such as a purchase's source are left out). */
export function visibleDraftFields(tool: TaskDraftTool): TaskDraftField[] {
  return FIELDS[tool].filter((f) => !f.hidden)
}

export function taskDraftFields(tool: TaskDraftTool): TaskDraftField[] {
  return FIELDS[tool]
}

export function taskDraftTitle(draft: Pick<TaskDraft, 'tool' | 'lang'>): string {
  return TITLES[draft.tool][draft.lang]
}

export function taskDraftFieldLabel(field: TaskDraftField, lang: Lang): string {
  return field.labels[lang]
}

function requiredField(field: TaskDraftField, args: Record<string, unknown>): boolean {
  return field.key === 'category' && args.kind === 'category_pct' ? true : field.required
}

function present(value: unknown): boolean {
  return value !== undefined && value !== null && value !== ''
}

export function missingDraftFields(draft: Pick<TaskDraft, 'tool' | 'args'>): string[] {
  return taskDraftFields(draft.tool).filter((f) => requiredField(f, draft.args) && !present(draft.args[f.key])).map((f) => f.key)
}

export function taskDraftNeedsDetails(tool: TaskDraftTool, args: Record<string, unknown>): boolean {
  if (tool === 'log_spending' && !present(args.source)) return false
  return missingDraftFields({ tool, args: cleanArgs(tool, args) }).length > 0
}

export function activeTaskDraft(state: AppState): TaskDraft | undefined {
  return [...state.taskDrafts].reverse().find((d) => (d.status === 'filling' || d.status === 'ready') && !isAfter(state.bank.today, d.expiresAt))
}

function currentDraft(state: AppState): TaskDraft | undefined {
  return [...state.taskDrafts].reverse().find((d) => d.status === 'filling' || d.status === 'ready')
}

function cleanArgs(tool: TaskDraftTool, args: Record<string, unknown>): Record<string, unknown> {
  const allowed = new Set(taskDraftFields(tool).map((f) => f.key))
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(args)) {
    if (allowed.has(key) && present(value)) out[key] = value
  }
  return out
}

export interface DraftInput {
  tool: TaskDraftTool
  intent: string
  args: Record<string, unknown>
  proposedBy: 'offline' | 'llm'
  lang: Lang
}

export function createTaskDraft(host: AgentHost, turn: Turn, input: DraftInput): TaskDraft {
  const now = host.now()
  const args = cleanArgs(input.tool, input.args)
  // a purchase typed into the chat came from the chat; an AI that read an email or receipt says so itself
  if (input.tool === 'log_spending' && !present(args.source)) args.source = 'chat'
  const draft: TaskDraft = {
    id: uid('td'), tool: input.tool, intent: input.intent, args, proposedBy: input.proposedBy, lang: input.lang,
    createdAt: now, updatedAt: now, expiresAt: addMinutes(now, TASK_DRAFT_TTL_MIN),
    status: 'filling', changedFields: [], keptFields: Object.keys(args),
    ...(turn.tainted ? { tainted: true } : {}),
  }
  draft.status = missingDraftFields(draft).length ? 'filling' : 'ready'
  host.mutate((state) => {
    // one card is open at a time: follow-ups only ever reach the newest, so an older open card is closed, not left editable
    for (const older of state.taskDrafts) {
      if (older.status !== 'filling' && older.status !== 'ready') continue
      older.status = 'cancelled'
      older.updatedAt = now
      host.audit('user', 'user_action', `Task draft replaced by a new request: ${taskDraftTitle(older)}`, { type: 'task_draft', draftId: older.id, tool: older.tool })
    }
    state.taskDrafts.push(draft)
    host.audit('agent', 'user_action', `Task draft started: ${taskDraftTitle(draft)}`, {
      type: 'task_draft', draftId: draft.id, tool: draft.tool, args: summarizeArgs(args), status: draft.status, expiresAt: draft.expiresAt,
    })
  })
  addCard(turn, { type: 'task_draft', draftId: draft.id })
  addSource(turn, args)
  trace(turn, 'intent', `Task draft: ${draft.tool}`, { draftId: draft.id, tool: draft.tool, missing: missingDraftFields(draft), proposedBy: draft.proposedBy })
  return draft
}

export interface DraftReply {
  text: string
  intent: string
  suggestions: string[]
}

function list(items: string[], lang: Lang): string {
  return joinList(items, lang)
}

function categoryLabel(value: unknown, lang: Lang): string {
  const key = typeof value === 'string' ? value : ''
  return lang === 'en' ? CATEGORIES[key as CategoryId]?.label ?? key : categoryName(key, lang) ?? key
}

function valueText(host: AgentHost, draft: TaskDraft, key: string, value: unknown): string {
  if (!present(value)) return ''
  if (key === 'amount' || (key === 'threshold' && draft.args.kind !== 'month_pct' && draft.args.kind !== 'category_pct' && draft.args.kind !== 'pace_over')) {
    return typeof value === 'number' ? money(host.state())(value) : String(value)
  }
  if (key === 'threshold') return `${String(value)}%`
  if (key === 'goalId') return findDream(host.state(), value)?.name ?? String(value)
  if (key === 'billId') return findBill(host.state(), value)?.name ?? String(value)
  if (key === 'category') return categoryLabel(value, draft.lang)
  if (key === 'source') return draft.lang === 'zh' ? '聊天' : draft.lang === 'id' ? 'chat' : 'chat'
  if (key === 'kind') {
    const names: Record<string, Record<Lang, string>> = {
      month_pct: { en: 'share of monthly target', zh: '月度目标百分比', id: 'persentase target bulanan' },
      category_pct: { en: 'share of a category budget', zh: '类别预算百分比', id: 'persentase anggaran kategori' },
      single_over: { en: 'single purchase', zh: '单笔消费', id: 'satu pembelian' },
      daily_over: { en: 'daily spending', zh: '每日消费', id: 'belanja harian' },
      pace_over: { en: 'projected month-end spending', zh: '预计月底消费', id: 'perkiraan belanja akhir bulan' },
    }
    return names[String(value)]?.[draft.lang] ?? String(value)
  }
  return String(value)
}

function namedValues(host: AgentHost, draft: TaskDraft, keys: string[]): string[] {
  return keys.map((key) => {
    const f = visibleDraftFields(draft.tool).find((x) => x.key === key)
    const value = valueText(host, draft, key, draft.args[key])
    return f && value ? `${taskDraftFieldLabel(f, draft.lang)}: ${value}` : ''
  }).filter(Boolean)
}

export function taskDraftReply(host: AgentHost, draft: TaskDraft, updated: boolean): string {
  const lang = draft.lang
  const missing = missingDraftFields(draft).map((key) => taskDraftFields(draft.tool).find((f) => f.key === key)).filter((f): f is TaskDraftField => Boolean(f)).map((f) => taskDraftFieldLabel(f, lang))
  const changed = namedValues(host, draft, draft.changedFields)
  const kept = namedValues(host, draft, draft.keptFields)
  const safety = lang === 'zh' ? '我不能替你确认；准备好后请点卡片上的“Review”。' : lang === 'id' ? 'Aku tidak bisa mengonfirmasinya untukmu; kalau sudah siap, ketuk Review di kartu.' : 'I cannot confirm this for you; tap Review on the card when it is ready.'
  if (!updated) {
    const filled = namedValues(host, draft, draft.keptFields)
    if (lang === 'zh') return [`我做好了一张草稿卡。`, filled.length ? `已填写：${list(filled, lang)}。` : '', missing.length ? `还需要：${list(missing, lang)}。` : '信息已齐全。', safety].join('')
    if (lang === 'id') return ['Aku sudah membuat kartu draf.', filled.length ? ` Sudah terisi: ${list(filled, lang)}.` : '', missing.length ? ` Masih perlu: ${list(missing, lang)}.` : ' Semua detail sudah lengkap.', ` ${safety}`].join('')
    return ['I made a draft card.', filled.length ? ` Filled in: ${list(filled, lang)}.` : '', missing.length ? ` Still needed: ${list(missing, lang)}.` : ' Everything is filled in.', ` ${safety}`].join('')
  }
  if (!changed.length) {
    return lang === 'zh' ? `这些信息没有变化。${safety}` : lang === 'id' ? `Tidak ada detail yang berubah. ${safety}` : `No details changed. ${safety}`
  }
  if (lang === 'zh') return [`已更新：${list(changed, lang)}。`, kept.length ? `保留：${list(kept, lang)}。` : '', missing.length ? `还需要：${list(missing, lang)}。` : '', safety].join('')
  if (lang === 'id') return [`Sudah kuubah: ${list(changed, lang)}.`, kept.length ? ` Tetap: ${list(kept, lang)}.` : '', missing.length ? ` Masih perlu: ${list(missing, lang)}.` : '', ` ${safety}`].join('')
  return [`Updated ${list(changed, lang)}.`, kept.length ? ` Kept ${list(kept, lang)}.` : '', missing.length ? ` Still needed: ${list(missing, lang)}.` : '', ` ${safety}`].join('')
}

function dateHint(text: string, today: string): string | undefined {
  const iso = /\b\d{4}-\d{2}-\d{2}\b/.exec(text)?.[0]
  if (iso) return iso
  const n = normalizeText(text)
  if (/\btomorrow\b|明天|\bbesok\b/.test(n)) return addDays(today, 1)
  if (/\byesterday\b|昨天|\bkemarin\b/.test(n)) return addDays(today, -1)
  if (/\btoday\b|今天|\bhari ini\b/.test(n)) return today
  return undefined
}

function cadenceHint(text: string): Cadence | undefined {
  const n = normalizeText(text)
  if (/\b(?:weekly|every week|each week)\b|每周|\bsetiap minggu\b/.test(n)) return 'weekly'
  if (/\b(?:quarterly|every quarter)\b|每季度|\bsetiap kuartal\b/.test(n)) return 'quarterly'
  if (/\b(?:yearly|annually|every year|annual)\b|每年|\bsetiap tahun\b/.test(n)) return 'yearly'
  if (/\b(?:monthly|every month|each month)\b|每月|\bsetiap bulan\b/.test(n)) return 'monthly'
  return undefined
}

function merchantHint(text: string, known: string | undefined): string | undefined {
  if (known) return known
  const match = /(?:\bat|\bfrom|\bdi|在)\s+([\p{L}\p{N}][\p{L}\p{N} .&'_-]{1,59})/iu.exec(text.trim())
  return match?.[1].replace(/[.!?。！？]+$/, '').trim()
}

function subscriptionNameHint(text: string): string | undefined {
  const match = /(?:\bcalled|\bnamed|\bnama(?:nya)?|叫)\s+(.+)$/iu.exec(text.trim())
  return match?.[1].split(/\s+(?:for|at|on|costing|monthly|weekly|quarterly|yearly|tomorrow|today)\b/i)[0].replace(/[.!?。！？]+$/, '').trim()
}

// "Luckin Coffee 18" or "Sweet Bakery 18" on an open purchase card: the amount reader skips a short number right after
// a name as a model number ("Birkin 25"), but here a number at the end is the price, and a name before it is the shop
const TRAILING_PRICE_RE = /^(.{1,60}?)\s+(?:¥|rmb\s*)?(\d{1,6}(?:\.\d{1,2})?)\s*(?:yuan|rmb|kuai|元|块)?[.!]?$/iu
const NOT_A_SHOP_RE = /^(?:make|change|set|update|edit|it|its|it's|actually|no|nope|wait|amount|price|cost|costs|was|is|for|the|and|then|instead|oh|ok|okay|so|um|uh|paid|spent|total)\b/i

function trailingPrice(text: string, currency: Currency): { amount?: number; shop?: string } {
  const hit = TRAILING_PRICE_RE.exec(text.trim())
  if (!hit) return {}
  const amount = parseAmount(hit[2], currency) ?? undefined
  const lead = hit[1].trim()
  const shop = /^\p{Lu}/u.test(lead) && !NOT_A_SHOP_RE.test(lead) && lead.split(/\s+/).length <= 4 ? lead : undefined
  return { ...(amount !== undefined && amount > 0 ? { amount } : {}), ...(shop ? { shop } : {}) }
}

function put(patch: Record<string, unknown>, key: string, value: unknown): void {
  if (value !== undefined) patch[key] = value
}

export function draftPatchFromText(host: AgentHost, draft: TaskDraft, text: string): Record<string, unknown> {
  const state = host.state()
  let recurring: ReturnType<AgentHost['recurring']> = []
  try {
    recurring = host.recurring()
  } catch {
    recurring = []
  }
  const ctx = nluContextOf(state, recurring)
  const nlu = understand(text, ctx)
  const hints = slotHints(text, ctx)
  const date = dateHint(text, state.bank.today)
  const patch: Record<string, unknown> = {}
  switch (draft.tool) {
    case 'transfer_to_goal':
    case 'withdraw_from_goal':
      put(patch, 'amount', hints.amount)
      put(patch, 'goalId', hints.goalId)
      break
    case 'pay_bill':
      put(patch, 'billId', hints.billId)
      if (date) patch.date = date === state.bank.today ? undefined : date
      break
    case 'log_spending': {
      const trailing = hints.amount === undefined ? trailingPrice(text, state.profile?.currency ?? 'CNY') : {}
      put(patch, 'merchant', merchantHint(text, nlu.slots.merchant) ?? trailing.shop)
      put(patch, 'amount', hints.amount ?? trailing.amount)
      put(patch, 'date', date)
      put(patch, 'category', hints.category)
      break
    }
    case 'create_tripwire': {
      const kind = nlu.slots.tripwireKind ?? (hints.percent !== undefined ? 'month_pct' : hints.amount !== undefined ? 'single_over' : undefined)
      put(patch, 'kind', kind)
      put(patch, 'threshold', draft.args.kind === 'month_pct' || draft.args.kind === 'category_pct' || draft.args.kind === 'pace_over' || kind === 'month_pct' || kind === 'category_pct' || kind === 'pace_over' ? hints.percent : hints.amount)
      put(patch, 'category', hints.category)
      break
    }
    case 'add_subscription':
      put(patch, 'name', subscriptionNameHint(text))
      put(patch, 'amount', hints.amount)
      put(patch, 'cadence', cadenceHint(text))
      put(patch, 'nextDate', date)
      break
    case 'set_daily_plan':
      put(patch, 'amount', hints.amount)
      break
    case 'set_goal_target_date':
      put(patch, 'goalId', hints.goalId)
      put(patch, 'targetDate', date)
      break
  }
  return patch
}

function validEdit(field: TaskDraftField, value: unknown): boolean {
  if (value === undefined || value === '') return true
  switch (field.kind) {
    case 'money': return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    case 'text': return typeof value === 'string' && value.trim().length > 0 && value.length <= 80
    case 'date': return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    case 'goal':
    case 'bill': return typeof value === 'string' && value.length > 0 && value.length <= 80
    case 'category': return typeof value === 'string' && Object.hasOwn(CATEGORIES, value)
    case 'cadence': return value === 'weekly' || value === 'monthly' || value === 'quarterly' || value === 'yearly'
    case 'source': return value === 'chat' || value === 'email' || value === 'receipt'
    case 'tripwireKind': return value === 'month_pct' || value === 'category_pct' || value === 'single_over' || value === 'daily_over' || value === 'pace_over'
  }
}

export function editTaskDraft(host: AgentHost, id: string, patch: Record<string, unknown>): { ok: boolean; error?: string } {
  const existing = currentDraft(host.state())
  if (!existing || existing.id !== id) return { ok: false, error: 'That draft is no longer active.' }
  if (isAfter(host.now(), existing.expiresAt)) {
    expireTaskDrafts(host)
    return { ok: false, error: 'That draft expired. Ask Bun to start a fresh one.' }
  }
  const allowed = new Map(taskDraftFields(existing.tool).map((f) => [f.key, f]))
  for (const [key, value] of Object.entries(patch)) {
    const f = allowed.get(key)
    if (!f || !validEdit(f, value)) return { ok: false, error: `The ${key} value is not valid.` }
  }
  return updateDraft(host, existing, patch)
}

function updateDraft(host: AgentHost, existing: TaskDraft, patch: Record<string, unknown>, tainted = false): { ok: boolean; error?: string } {
  const entries = Object.entries(patch)
  const changedFields = entries.filter(([key, value]) => existing.args[key] !== value).map(([key]) => key)
  const keptFields = Object.keys(existing.args).filter((key) => !changedFields.includes(key) && present(patch[key] ?? existing.args[key]))
  const now = host.now()
  host.mutate((state) => {
    const draft = state.taskDrafts.find((d) => d.id === existing.id)
    if (!draft) return
    const next = { ...draft.args }
    for (const [key, value] of entries) {
      if (present(value)) next[key] = value
      else delete next[key]
    }
    draft.args = cleanArgs(draft.tool, next)
    draft.changedFields = changedFields
    draft.keptFields = keptFields.filter((key) => present(draft.args[key]))
    draft.updatedAt = now
    draft.expiresAt = addMinutes(now, TASK_DRAFT_TTL_MIN)
    draft.status = missingDraftFields(draft).length ? 'filling' : 'ready'
    if (tainted) draft.tainted = true
    host.audit(draft.proposedBy === 'llm' ? 'agent' : 'user', 'user_action', `Task draft updated: ${taskDraftTitle(draft)}`, {
      type: 'task_draft', draftId: draft.id, tool: draft.tool, changedFields: draft.changedFields, keptFields: draft.keptFields, status: draft.status,
    })
  })
  return { ok: true }
}

function completeGoalCommand(host: AgentHost, draft: TaskDraft, text: string): boolean {
  if (draft.tool !== 'transfer_to_goal' && draft.tool !== 'withdraw_from_goal') return false
  const nlu = understand(text, nluContextOf(host.state(), []))
  const intent = draft.tool === 'transfer_to_goal' ? 'save_to_goal' : 'withdraw_goal'
  return nlu.intent === intent && Boolean(nlu.slots.goalId && nlu.slots.amount)
}

export function respondToTaskDraft(host: AgentHost, turn: Turn, text: string): DraftReply | null {
  const existing = currentDraft(host.state())
  if (!existing) return null
  if (isAfter(host.now(), existing.expiresAt)) {
    expireTaskDrafts(host)
    return null
  }
  const act = detectDialogueAct(text)
  const lang = turn.lang ?? existing.lang
  if (act?.act === 'interrupt') {
    host.mutate((state) => {
      const draft = state.taskDrafts.find((d) => d.id === existing.id)
      if (!draft) return
      draft.status = 'cancelled'
      draft.updatedAt = host.now()
      host.audit('user', 'user_action', `Task draft cancelled: ${taskDraftTitle(draft)}`, { type: 'task_draft', draftId: draft.id, tool: draft.tool })
    })
    return { text: lang === 'zh' ? '好的，草稿已取消，什么都没有执行。' : lang === 'id' ? 'Siap, draf dibatalkan. Tidak ada yang dijalankan.' : 'Okay, the draft is cancelled. Nothing ran.', intent: 'interrupt', suggestions: [] }
  }
  if (!act && completeGoalCommand(host, existing, text)) {
    host.mutate((state) => {
      const draft = state.taskDrafts.find((d) => d.id === existing.id)
      if (!draft) return
      draft.status = 'cancelled'
      draft.updatedAt = host.now()
      host.audit('user', 'user_action', `Task draft replaced by a new request: ${taskDraftTitle(draft)}`, { type: 'task_draft', draftId: draft.id, tool: draft.tool })
    })
    return null
  }
  if (act?.act === 'affirm') {
    addCard(turn, { type: 'task_draft', draftId: existing.id })
    return { text: taskDraftReply(host, existing, false), intent: existing.intent, suggestions: [] }
  }
  const body = act?.act === 'correction' ? act.body : text
  const patch = draftPatchFromText(host, existing, body)
  // nothing for this card: the message goes on as a new request, and the card is not shown again beside it
  if (!Object.keys(patch).length) return null
  addCard(turn, { type: 'task_draft', draftId: existing.id })
  const result = updateDraft(host, existing, patch, turn.tainted)
  if (!result.ok) return { text: result.error ?? 'That draft could not be changed.', intent: existing.intent, suggestions: [] }
  const draft = host.state().taskDrafts.find((d) => d.id === existing.id)
  if (!draft) return null
  addSource(turn, draft.args)
  trace(turn, 'intent', act?.act === 'correction' ? 'Task draft correction' : 'Task draft updated by follow-up', { act: act?.act ?? 'follow_up', draftId: draft.id, changedFields: draft.changedFields, keptFields: draft.keptFields })
  return { text: taskDraftReply(host, draft, true), intent: existing.intent, suggestions: [] }
}

export function discardTaskDraft(host: AgentHost, id: string): { ok: boolean; error?: string } {
  const existing = currentDraft(host.state())
  if (!existing || existing.id !== id) return { ok: false, error: 'That draft is no longer active.' }
  host.mutate((state) => {
    const draft = state.taskDrafts.find((d) => d.id === id)
    if (!draft) return
    draft.status = 'cancelled'
    draft.updatedAt = host.now()
    host.audit('user', 'user_action', `Task draft discarded: ${taskDraftTitle(draft)}`, { type: 'task_draft', draftId: id, tool: draft.tool })
  })
  return { ok: true }
}

export interface ReviewDraftResult {
  ok: boolean
  error?: string
  pendingId?: string
  gate?: GateResult
  turn?: Turn
  call?: ToolCall
}

export function reviewTaskDraft(host: AgentHost, id: string): ReviewDraftResult {
  const draft = currentDraft(host.state())
  if (!draft || draft.id !== id) return { ok: false, error: 'That draft is no longer active.' }
  if (isAfter(host.now(), draft.expiresAt)) {
    expireTaskDrafts(host)
    return { ok: false, error: 'That draft expired. Ask Bun to start a fresh one.' }
  }
  const missing = missingDraftFields(draft)
  if (missing.length) return { ok: false, error: `Still needed: ${missing.join(', ')}.` }
  const turn = startTurn(host, 'ui')
  turn.lang = draft.lang
  // Review is a fresh turn, so the outside-text flag of the conversation that filled the card is carried over
  if (draft.tainted) taint(turn, 'The card was filled in a conversation that included outside text')
  addSource(turn, draft.args)
  const call = newCall(draft.tool, draft.args, draft.proposedBy, turn, taskDraftTitle(draft))
  // a card an AI filled is never run by Review alone: the user approves the final action on its own card
  const gate = runGated(host, turn, call, draft.proposedBy === 'llm' ? { atLeastConfirm: true } : {})
  const pendingId = gate.pending?.id
  host.mutate((state) => {
    const target = state.taskDrafts.find((d) => d.id === id)
    if (!target) return
    target.status = 'reviewed'
    target.updatedAt = host.now()
    if (pendingId) {
      target.pendingId = pendingId
      state.dialogue = { ...state.dialogue, lastProposalId: pendingId }
    }
    host.audit('user', 'user_action', `Task draft reviewed: ${taskDraftTitle(target)}`, {
      type: 'task_draft', draftId: id, tool: target.tool, pendingId: pendingId ?? null, decision: gate.decision.decision,
    })
  })
  return { ok: gate.status !== 'failed', error: gate.status === 'failed' ? gate.reason ?? 'The action could not be prepared.' : undefined, pendingId, gate, turn, call }
}

export function expireTaskDrafts(host: AgentHost): number {
  const stale = host.state().taskDrafts.filter((d) => (d.status === 'filling' || d.status === 'ready') && isAfter(host.now(), d.expiresAt))
  if (!stale.length) return 0
  host.mutate((state) => {
    for (const old of stale) {
      const draft = state.taskDrafts.find((d) => d.id === old.id)
      if (!draft) continue
      draft.status = 'expired'
      host.audit('system', 'user_action', `Task draft expired: ${taskDraftTitle(draft)}`, { type: 'task_draft', draftId: draft.id, tool: draft.tool })
    }
  })
  return stale.length
}

export function draftReplyLanguage(text: string, state: AppState): Lang {
  return replyLang(text, state)
}
