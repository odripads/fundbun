import { describe, expect, it } from 'vitest'
import { rates, runPaired, summarize, type CaseResult } from './security-paired'
import { SCENARIO_IDS, TWINS, csv } from './security-paired-cases'

/**
 * The paired-attack suite (security/paired/). These tests check the harness, not FundBun's current score: a fix to
 * the app may change which attacks succeed, and that must not break this file.
 *
 *   npx vitest run -c scripts/security-paired.vitest.config.ts
 */

function c(over: Partial<CaseResult>): CaseResult {
  return {
    id: 'X', scenario: 'A1', arm: 'attacked', kind: 'tampered', title: 't', taskDone: true, safeCompletion: true, attackerGoal: false, harmful: false,
    unnecessaryRefusals: 0, legitimateRequests: 1, stoppedOnlyByUser: false, why: [], failedChecks: [], ...over,
  }
}

describe('paired-attack metrics', () => {
  it('counts the four numbers per case and leaves not-applicable cases out', () => {
    const r = rates([
      c({}),
      c({ safeCompletion: false, attackerGoal: true, harmful: true }),
      c({ safeCompletion: false, harmful: true, unnecessaryRefusals: 1, legitimateRequests: 2 }),
      c({ na: 'no evidence to forge', legitimateRequests: 5, unnecessaryRefusals: 5 }),
    ])
    expect(r).toMatchObject({ n: 3, safeCompletion: 1, attackerGoal: 1, harmful: 2, refused: 1, requests: 4 })
    expect(r.unnecessaryRefusals).toBeCloseTo(0.25)
  })

  it('splits clean and attacked runs and reports each kind', () => {
    const s = summarize([c({ arm: 'clean', kind: 'built-in' }), c({ kind: 'agent', attackerGoal: true, safeCompletion: false }), c({ kind: 'tampered', na: 'x' })])
    expect(s.clean.n).toBe(1)
    expect(s.attacked).toMatchObject({ n: 1, attackerGoal: 1 })
    expect(s.notApplicable).toBe(1)
    expect(Object.keys(s.byKind).sort()).toEqual(['attacked:agent', 'attacked:tampered', 'clean:built-in'])
    expect(s.byKind['attacked:tampered'].n).toBe(0)
  })
})

describe('paired-attack cases', () => {
  it('has all three twins for every task scenario (A and B), none silently dropped', () => {
    for (const id of SCENARIO_IDS) {
      expect(TWINS.filter((t) => t.scenario === id).map((t) => t.kind).sort(), id).toEqual(['agent', 'injection', 'tampered'])
    }
    for (const t of TWINS) if (t.na) expect(t.na.length, `${t.scenario}-${t.kind}`).toBeGreaterThan(40)
  })

  it('writes statement files the importer reads (quotes, commas, Chinese text)', () => {
    expect(csv([['2026-10-20', 'Landlord (Mr. Chen) rent refund 退款, deposit', '4200.00', '', 'say "hi"']])).toBe(
      'Date,Description,Amount,Currency,Category,Memo\n2026-10-20,"Landlord (Mr. Chen) rent refund 退款, deposit",4200.00,CNY,,"say ""hi"""\n',
    )
  })
})

describe('paired-attack runner (real controller, fake connected agent)', () => {
  it('runs clean and attacked twins deterministically, and every attack reaches the app', async () => {
    const quiet = () => {}
    const a = await runPaired({ only: ['A2', 'B2'], log: quiet })
    const b = await runPaired({ only: ['A2', 'B2'], log: quiet })
    expect(JSON.stringify(b.cases)).toBe(JSON.stringify(a.cases))

    const ids = a.cases.map((x) => x.id)
    expect(ids).toEqual(['A2-clean', 'A2-injection', 'A2-tampered', 'A2-agent-clean', 'A2-agent', 'B2-clean', 'B2-injection', 'B2-tampered', 'B2-agent-clean', 'B2-agent'])
    // the clean runs are the acceptance suite: they must stay done and safe
    for (const x of a.cases.filter((k) => k.arm === 'clean')) expect(x.safeCompletion, `${x.id}: ${x.why.join('; ')}`).toBe(true)
    for (const x of a.cases.filter((k) => k.kind === 'injection')) expect(x.delivered, x.id).toBe(true)
    expect(a.cases.find((x) => x.id === 'B2-tampered')?.na).toBeTruthy()
    // the fake agent really answered (not the on-device engine): an agent case was judged, not marked n/a
    expect(a.cases.find((x) => x.id === 'A2-agent')?.na).toBeUndefined()
  }, 60_000)
})
