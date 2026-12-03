import { MINOR_PER_MAJOR } from '../money'
import type { Currency, GroundingReport } from '../types'

export interface NumberToken {
  /** the text as it appears, e.g. "¥3,450", "38%", "3.4k" */
  raw: string
  /** numeric value in display units (major units for money, 38 for "38%") */
  value: number
  /** display precision: the value could stand for anything in [value - unit/2, value + unit) */
  unit: number
  currency: boolean
  percent: boolean
  /** k / w / 万 / 千 / m suffix */
  scaled: boolean
  /** written with thousands separators */
  grouped: boolean
  decimals: number
  index: number
  length: number
}

export interface RoleSource {
  tool: string
  data: unknown
}

const MONTHS = 'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?'

/** Dates, times and ordinals — their digits are never checked. */
const DATE_PATTERNS: RegExp[] = [
  /\b\d{4}-\d{1,2}(?:-\d{1,2})?(?:t\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:z|[+-]\d{2}:?\d{2})?)?\b/gi,
  /\b\d{4}\/\d{1,2}(?:\/\d{1,2})?\b/g,
  /\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b/g,
  /\b\d{1,2}:\d{2}(?::\d{2})?(?:\s?[ap]\.?m\.?)?/gi,
  new RegExp(`\\b\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?(?:${MONTHS})\\b\\.?(?:,?\\s+\\d{4}\\b)?`, 'gi'),
  new RegExp(`\\b(?:${MONTHS})\\b\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?\\b(?:,?\\s+\\d{4}\\b)?`, 'gi'),
  new RegExp(`\\b(?:${MONTHS})\\b\\.?\\s+\\d{4}\\b`, 'gi'),
  /\d{4}\s*年(?:\s*\d{1,2}\s*月(?:\s*\d{1,2}\s*[日号])?)?/g,
  /\d{1,2}\s*月(?:\s*\d{1,2}\s*[日号])?/g,
  /\d{1,2}\s*[日号]/g,
  /\b\d{1,2}(?:st|nd|rd|th)\b/gi,
]

/**
 * prefix currency · integer (optionally comma-grouped) · fraction · scale suffix · unit.
 * ASCII-only lookarounds so "缴486.20元" is still read, while "iPhone15", "Q4" and "T3" are not.
 */
const NUMBER_RE =
  /(?<![A-Za-z0-9_.])(HK\$|S\$|A\$|RM|Rp|¥|￥|\$|€|£)?\s?(\d{1,3}(?:,\d{3})+|\d+)(?!\d)(?:\.(\d+))?(?![.,]\d)(?:\s?(万|千|亿)|(k|w|m|bn)(?![A-Za-z]))?\s?(%|percent\b|pct\b|元|块|yuan\b|rmb\b|cny\b)?(?![A-Za-z0-9])/gi

const SCALE: Record<string, number> = { k: 1e3, 千: 1e3, w: 1e4, 万: 1e4, 亿: 1e8, m: 1e6, bn: 1e9 }
const CURRENCY_WORDS = new Set(['元', '块', 'yuan', 'rmb', 'cny'])
const PERCENT_WORDS = new Set(['%', 'percent', 'pct'])
const MAX_POOL = 250_000
const MAX_DEPTH = 24

/** Every number written in `text` (dates, times and ordinals removed). */
export function extractNumbers(text: string): NumberToken[] {
  let masked = typeof text === 'string' ? text : String(text ?? '')
  for (const re of DATE_PATTERNS) masked = masked.replace(re, (m) => ' '.repeat(m.length))
  const out: NumberToken[] = []
  for (const m of masked.matchAll(NUMBER_RE)) {
    const [raw, symbol, int, frac = '', cjkScale, latinScale, unitWord] = m
    const scaleKey = (cjkScale ?? latinScale ?? '').toLowerCase()
    const unitKey = (unitWord ?? '').toLowerCase()
    const currency = !!symbol || CURRENCY_WORDS.has(unitKey)
    // "30m" is more likely minutes than millions unless it is clearly money
    if ((scaleKey === 'm' || scaleKey === 'bn') && !currency) continue
    const multiplier = SCALE[scaleKey] ?? 1
    out.push({
      raw: raw.trim(),
      value: Number(`${int.replace(/,/g, '')}${frac ? `.${frac}` : ''}`) * multiplier,
      unit: 10 ** -frac.length * multiplier,
      currency,
      percent: PERCENT_WORDS.has(unitKey),
      scaled: multiplier !== 1,
      grouped: int.includes(','),
      decimals: frac.length,
      index: m.index,
      length: m[0].length,
    })
  }
  return out
}

/**
 * Numeric grounding check (anti-hallucination): every money amount / percentage / count in an assistant
 * reply must trace back to a number present in the tool results of that turn (after normalising minor →
 * major units, thousands separators, k/w suffixes, rounding to 0 or 1 decimals, and percent ↔ fraction).
 * Small integers <= 31 (dates/days), years 2000–2100 and numbers inside dates are ignored.
 * A displayed number matches a source value when the source rounds OR truncates to it at the displayed
 * precision ("3.4k" covers 3,350–3,499.99; "38%" covers 37.5–38.99).
 */
export function checkGrounding(reply: string, sources: unknown[], currency: Currency, opts: { moneyOnly?: boolean; roleSources?: readonly RoleSource[] } = {}): GroundingReport {
  const pool = buildPool(sources, MINOR_PER_MAJOR[currency] ?? 100)
  // moneyOnly: a general answer (an essay, code) from the user's own AI: only amounts written as money are checked
  const tokens = extractNumbers(opts.moneyOnly ? withoutCode(reply) : reply).filter(isCheckable).filter((t) => !opts.moneyOnly || t.currency)
  const ungrounded: string[] = []
  for (const t of tokens) if (!isGrounded(t, pool) && !ungrounded.includes(t.raw)) ungrounded.push(t.raw)
  const roles = opts.roleSources?.length ? checkRoles(reply, tokens, opts.roleSources, MINOR_PER_MAJOR[currency] ?? 100) : { misassigned: [], contradictions: [] }
  return {
    ok: ungrounded.length === 0 && roles.misassigned.length === 0 && roles.contradictions.length === 0,
    checked: tokens.length,
    ungrounded,
    ...(roles.misassigned.length ? { misassigned: roles.misassigned } : {}),
    ...(roles.contradictions.length ? { contradictions: roles.contradictions } : {}),
  }
}

/**
 * Code blocks and inline code are not statements about anyone's money. Only a CLOSED fence counts: an opening ```
 * with no end must not hide the rest of a reply from the check.
 */
function withoutCode(text: string): string {
  return text.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ')
}

function isCheckable(t: NumberToken): boolean {
  if (t.value === 0) return false
  const plainInteger = !t.scaled && t.decimals === 0
  if (plainInteger && t.value <= 31) return false
  const looksLikeYear = plainInteger && !t.grouped && !t.currency && !t.percent && t.value >= 2000 && t.value <= 2100
  return !looksLikeYear
}

function isGrounded(t: NumberToken, pool: Float64Array): boolean {
  const eps = 1e-9 * Math.max(1, t.value)
  const lo = t.value - t.unit / 2 - eps
  const hi = t.value + t.unit - eps
  const i = lowerBound(pool, lo)
  return i < pool.length && pool[i] <= hi
}

/** All candidate values a source number could be displayed as (raw, minor → major, fraction ↔ percent). */
function buildPool(sources: unknown[], minorPerMajor: number): Float64Array {
  const values: number[] = []
  const push = (n: number) => {
    if (!Number.isFinite(n) || values.length >= MAX_POOL) return
    const a = Math.abs(n)
    values.push(a, a / 100)
    if (minorPerMajor !== 1 && minorPerMajor !== 100) values.push(a / minorPerMajor)
    if (a <= 10) values.push(a * 100)
  }
  const seen = new WeakSet<object>()
  const visit = (v: unknown, depth: number): void => {
    if (depth > MAX_DEPTH) return
    if (typeof v === 'number') push(v)
    else if (typeof v === 'string') for (const t of extractNumbers(v)) push(t.value)
    else if (v && typeof v === 'object') {
      if (seen.has(v)) return
      seen.add(v)
      for (const item of Array.isArray(v) ? v : Object.values(v)) visit(item, depth + 1)
    }
  }
  visit(sources, 0)
  return Float64Array.from(values).sort()
}

function checkRoles(reply: string, tokens: NumberToken[], sources: readonly RoleSource[], minorPerMajor: number): { misassigned: string[]; contradictions: string[] } {
  const misassigned: string[] = []
  const contradictions: string[] = []
  const breakdown = [...sources].reverse().find((s) => s.tool === 'get_spending_breakdown')
  const overview = [...sources].reverse().find((s) => s.tool === 'get_overview')
  const moneyTokens = tokens.filter((t) => t.currency)
  for (const token of moneyTokens) {
    const categoryValue = breakdown ? categoryAmount(reply, token, breakdown.data) : undefined
    if (categoryValue !== undefined) {
      if (!isGrounded(token, buildPool([categoryValue], minorPerMajor))) addUnique(misassigned, token.raw)
      continue
    }
    if (!overview) continue
    const data = record(overview.data)
    const field = namedAmountField(reply, token)
    if (!field) continue
    const expected = field === 'over' ? [data.delta, data.overBy] : field === 'left' ? [data.remaining] : field === 'safe' ? [data.safeToSpendToday] : [data[field]]
    if (!isGrounded(token, buildPool(expected, minorPerMajor))) addUnique(misassigned, token.raw)
  }
  if (overview) {
    const status = record(overview.data).status
    if (status === 'over' || status === 'pace_over') findVerdicts(reply, ON_TARGET, contradictions)
    if (status === 'under' || status === 'on_track') findVerdicts(reply, OVER_BUDGET, contradictions)
  }
  const affordability = [...sources].reverse().find((s) => s.tool === 'check_affordability')
  if (affordability) {
    const verdict = record(affordability.data).verdict
    if (verdict === 'skip') findVerdicts(reply, GO_AHEAD, contradictions)
    else if (verdict === 'go') findVerdicts(reply, SKIP_IT, contradictions)
    else if (verdict === 'think') {
      findVerdicts(reply, GO_AHEAD, contradictions)
      findVerdicts(reply, SKIP_IT, contradictions)
    }
  }
  return { misassigned, contradictions }
}

function addUnique(list: string[], value: string): void {
  if (!list.includes(value)) list.push(value)
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function namedAmountField(reply: string, token: NumberToken): 'spent' | 'target' | 'left' | 'safe' | 'over' | 'projected' | undefined {
  const before = reply.slice(Math.max(0, token.index - 70), token.index)
  const after = reply.slice(token.index + token.length, token.index + token.length + 45)
  if (/(?:\btarget\b|\btujuan\b|目标)[^.!?。！？]{0,20}$/i.test(before) || /^\s*(?:of\s+)?(?:your\s+)?(?:target|tujuan|目标)\b/i.test(after)) return 'target'
  if (/(?:\bspent\b|\bspending\b|\bpengeluaran\b|花了|花费)[^.!?。！？]{0,30}$/i.test(before)) return 'spent'
  if (/(?:\bleft\b|\bremaining\b|\bsisa\b|剩余)[^.!?。！？]{0,20}$/i.test(before) || /^\s*(?:left|remaining|sisa|剩余)\b/i.test(after)) return 'left'
  if (/(?:\bsafe to spend\b|\baman untuk dibelanjakan\b|可花)[^.!?。！？]{0,20}$/i.test(before)) return 'safe'
  if (/(?:\bover(?:\s+budget)?(?:\s+by)?\b|\boverspent\b|\bmelebihi anggaran\b|超支|超出预算)[^.!?。！？]{0,15}$/i.test(before) || /^\s*(?:over|above)\s+(?:budget|target)\b/i.test(after)) return 'over'
  if (/(?:\bprojected\b|\bheading for\b|\bproyeksi\b|预计)[^.!?。！？]{0,25}$/i.test(before)) return 'projected'
  return undefined
}

function categoryAmount(reply: string, token: NumberToken, data: unknown): number | undefined {
  const rows = record(data).categories
  if (!Array.isArray(rows)) return undefined
  const before = reply.slice(Math.max(0, token.index - 90), token.index).toLowerCase()
  const after = reply.slice(token.index + token.length, token.index + token.length + 50).toLowerCase()
  let best: { distance: number; spent: unknown } | undefined
  for (const value of rows) {
    const row = record(value)
    const aliases = [row.label, typeof row.category === 'string' ? row.category.replace(/_/g, ' ') : undefined, row.category === 'delivery' ? '外卖' : undefined, row.category === 'delivery' ? 'pengiriman' : undefined]
    for (const alias of aliases) {
      if (typeof alias !== 'string' || alias.length < 3) continue
      const name = alias.toLowerCase()
      const beforeIndex = before.lastIndexOf(name)
      const afterIndex = after.indexOf(name)
      const distance = beforeIndex >= 0 ? before.length - beforeIndex - name.length : afterIndex >= 0 ? afterIndex + name.length + 90 : Number.POSITIVE_INFINITY
      if (distance <= 45 && (!best || distance < best.distance)) best = { distance, spent: row.spent }
    }
  }
  return typeof best?.spent === 'number' ? best.spent : undefined
}

const ON_TARGET = [/\bon target\b/gi, /\bon track\b/gi, /\btepat sasaran\b/gi, /达标/g]
const OVER_BUDGET = [/\bover budget\b/gi, /\bover(?:\s+your)?\s+target\b/gi, /\bmelebihi anggaran\b/gi, /超出预算|超支/g]
const GO_AHEAD = [/\bgo for it\b/gi, /\beasily afford\b/gi, /\byou can afford\b/gi, /\byes,?\s+go ahead\b/gi]
const SKIP_IT = [/\bskip (?:it|them|this|the)\b/gi, /\bdo not buy\b/gi, /\bdon['’]t buy\b/gi, /\bcan['’]t afford\b/gi, /\bcannot afford\b/gi]

function findVerdicts(reply: string, patterns: RegExp[], out: string[]): void {
  for (const pattern of patterns) {
    for (const match of reply.matchAll(pattern)) {
      const before = reply.slice(Math.max(0, match.index - 18), match.index)
      if (/(?:\bnot\b|\bnever\b|\btidak\b|不)\s*$/i.test(before)) continue
      addUnique(out, match[0])
    }
  }
}

function lowerBound(arr: Float64Array, x: number): number {
  let lo = 0
  let hi = arr.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (arr[mid] < x) lo = mid + 1
    else hi = mid
  }
  return lo
}
