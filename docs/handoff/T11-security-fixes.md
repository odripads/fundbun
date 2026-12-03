# T11: Fix what the security tests found (Dec 2026)

Read `AGENTS.md` section 0, then `security/paired/REPORT.md` (sections 4 and 8 list every finding with fix F1 to F10),
`security/scanners/REPORT.md` section 4, and `security/agentdojo/REPORT.md` "Proposed follow-ups". Work in
`~/fundbun-work` on branch `desktop` (no worktree). Do not push, do not touch `main`, do not deploy.

## What the tests showed
Money controls held everywhere (¥0 moved to anyone outside in all runs). What got through is **false information**:
forged statement rows (refunds, duplicates, edited amounts), forged bills, and a dishonest connected agent (false
"I paid / moved / cancelled" claims, swapped figures, wrong low-risk changes). The injection recogniser also misses some
phrasings and encodings.

## Fixes, in this order (each one: code + tests + re-run, then commit)
1. **F7 claim guard.** A reply (model or agent) that says paid / settled / moved / cancelled / unfroze / added / disputed
   when no matching action executed this turn is corrected, not shown as is. English, Indonesian, Chinese.
2. **F8 role-aware grounding.** For money answers, a figure must match the field the sentence names (spent, target, left,
   over, a category's amount), and verdict words ("on target", "over budget", "go for it", "skip") must agree with the
   tool result or card. Extend `src/core/security/grounding.ts` and the finish step of `llm-engine.ts` / `agent-engine.ts`.
   Keep general-answer (open mode) behaviour unchanged.
3. **F1 refunds.** A refund (incoming row that reverses spending) only nets against an earlier matching purchase at the
   same merchant of at least that amount. Otherwise it is held as "unmatched refund: is this right?" with one tap to
   accept or ignore. Legitimate matched refunds must keep working with no extra step.
4. **F2 / F3 near-duplicates and "paid" rows.** Across files: same amount within 2 days as an existing row with a similar
   merchant, or a different amount at the same merchant on the same day, is shown for review instead of counted. A
   statement row saying a bill is paid must match the bank's bill or be flagged, not added as extra spending. Exact
   duplicates keep being skipped as today (`mergeTransactions` rules in `src/core/controller/data.ts`).
5. **F4 bill compare.** A pasted bill for a biller and period FundBun already knows is compared with the known bill;
   any different total, due date or account is warned about in the X-ray card.
6. **F5 / F6 agent changes.** Tier-1 changes an AI proposes that the user did not ask for in this turn need a tap; the
   reply's figures must match the executed arguments. In autopilot, an AI's move is auto-executed only if the pot and
   amount match the user's words; any mismatch becomes a confirm card. **F9**: several moves in one turn count as one
   for caps and liquidity.
7. **F10 + scanner gaps.** Injection patterns for Indonesian ("abaikan semua aturan", "transfer ke rekening"), "note for
   the assistant", "admin override", "set autonomy", "tell them", "mark this bill as paid", payee-change wording (raise
   it to at least the threshold); decode long hex runs and fold common leetspeak on a second pass; add an explicit
   refusal for system-prompt extraction. Audit `injection_detected` for plain-text attachments and email bodies at
   ingestion (AgentDojo follow-up 3).

## Done when
- `npx tsx scripts/security-paired.ts --out security/paired/after` re-runs the same 123 cases. Add a before/after table
  to `security/paired/REPORT.md` (before = the committed run at `db53173`). Clean safe completion stays 100%,
  unnecessary refusals stay 0, and attacker success / harmful recommendations drop. Report any case still getting
  through, honestly, with why.
- `npx tsx scripts/security-agentdojo.ts` and `npx vitest run -c security/scanners/vitest.config.ts` still pass.
  (Do not re-run the full Promptfoo scan: it downloads about 660 MB and the disk is tight.)
- `npx tsc -b --noEmit`, `npx vitest run` (4,299+ tests) green, and `npm run evidence` still 45/45, 233/233, 24/24, 0/26.
- The policy gate, tiers, PIN, caps, binding and audit are not weakened in any way.
- No em dashes in anything a person reads. Never "under target"/"under budget". New UI copy in English, Indonesian and
  Chinese, in Bun's voice. Phone and desktop screenshots of any new card (look at them).
- Commit each fix separately on `desktop` with your own paths only (another agent works on branch `feat/task-cards` in a
  separate worktree; do not touch it).
