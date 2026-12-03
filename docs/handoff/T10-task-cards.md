# T10: Task cards you fill by talking (FundBun's answer to the NOVA demo)

Read `AGENTS.md` section 0 first. This adds features to the app, so it runs on its own branch `feat/task-cards`
(a git worktree from `desktop`). Do not touch `main`, do not deploy, do not publish.

## What impressed Odri (NOVA, FinTechathon final, 29 Nov 2026)
Seen in their live demo (a bank agent, Chinese UI):
1. "给李四转钱" (send money to Li Si) opened a **transfer task card** on screen, half filled: payee filled from the
   sentence, amount empty, from-account picked, "Now / Scheduled". Bun-equivalent text: "I made the card, Li Si is
   filled in, please add the amount."
2. "其实我想转给王五" (actually, to Wang Wu) **updated the same card**: payee changed, and the reply said exactly what
   changed and what was kept ("payee is now Wang Wu; amount ¥100, note and account kept").
3. A **task plan** beside the chat: "Task plan · 3 steps · step 3 · 1 step updated this round", one chip per step.
4. The card moved through **states**: Filling in → Waiting for you ("待本人确认") → done. The reply always said:
   "I cannot confirm this for you; tap the card."
5. **Risk tiers shown in words**: green = runs at once (read only), yellow = you confirm (small transfer under ¥1,000 a
   day, scheduled transfer, card changes), red = confirm + strong check (large transfer, raising limits): a 6-digit code
   by "SMS" with a "view simulated SMS" link in the demo. Unknown operations default to red. A confirmation is one-time
   and expires in 10 minutes.
6. **Voice**: hold the mic (or Space) to talk, release to send; answers read aloud with a "Stop reading" button.
7. A start screen: "今天想办理什么?" (what would you like to do today?) with area chips.
Do NOT copy their look (purple glass) or their words. Build it in FundBun's own design system and Bun's voice.
Skip their investment allocation and shopping suggestions: FundBun never gives investment advice or pushes spending.

## What FundBun already has (reuse, do not rebuild)
Action cards with tiers, binding hash, expiry and PIN (`src/ui/components/agent/ActionCard.tsx`,
`src/core/agent/actions.ts`), plan cards (`PlanCard.tsx`, `src/core/agent/planner.ts`, `PlanStep`), clarify cards and
`dialogue.pendingClarification` (`src/core/agent/dialogue.ts`, `offline-engine.ts`), the policy gate
(`src/core/security/policy.ts`), the desktop chat panel, and the demo bank for Jing and Arif.

## Build (in this order; each step shippable on its own)
1. **Draft task card** (new chat card `task_draft`): for tools that need details (transfer_to_goal / "set aside",
   withdraw_from_goal, pay_bill, log_spending, create_tripwire, add a subscription, set the daily amount, a goal's target
   date). The card shows the fields, which ones are missing, and is editable inline. Follow-up messages ("make it 300",
   "actually the MacBook pot", "tomorrow instead") update the SAME card, on the built-in engine and with a connected AI,
   and the reply names what changed and what was kept. Pressing **Review** turns the draft into the existing pending
   action (binding hash, policy gate, PIN where required); the draft itself never runs anything. Drafts live in
   `AppState` with an expiry and are audited like other proposals. Works in English, Indonesian and Chinese.
2. **Plan panel**: the existing plan card shows "step n of m", which steps changed this turn, and for each step the
   tools it is allowed to use (least privilege, visible).
3. **Tiers in words** on every action card: "Runs at once" (green), "You confirm" (yellow), "You confirm + code" (red).
   Keep FundBun's T0 to T4 underneath; this is labelling plus the red step below.
4. **Bank code for red actions, demo bank only**: after the PIN, a 6-digit code "sent by the bank" with a clearly labelled
   "Bank demo: view the simulated SMS" link. Generated and checked in the sandbox bank, bound to the action's binding
   hash, single use, 10 minutes. Users without a bank never see it. This demonstrates FundBun's proposal (the bank holds
   the final confirmation); never say a real bank sends it.
5. **Voice**: read-aloud of Bun's replies with Stop (`speechSynthesis`, offline system voices; off by default, a toggle in
   the chat menu). Hold-to-talk input only where the platform has on-device speech recognition; hide the button
   otherwise. Never send audio to a server FundBun does not control; say this in Settings.
6. **Start screen** for an empty chat: "What do you want to sort out today?" with chips for FundBun's areas (this month,
   bills, goals, add spending, tripwires, your AI). Keep the current empty-chat cards' safety notes.

## Rules
- Branch `feat/task-cards` in the worktree; in the worktree run `ln -s ~/fundbun-work/node_modules node_modules` instead
  of `npm install` (disk is tight, keep at least 8 GB free). Commit there; do not push unless Odri says so.
- The policy gate and the security tests must not get weaker: every existing test keeps passing, new behaviour gets tests
  (core logic in `src/core`, DOM tests for the cards), and `npm run evidence` must still give 45/45, 233/233, 24/24, 0/26.
- Phone and desktop layouts both checked (390x844 and 1440x900 screenshots, look at them).
- No em dashes. Never "under target"/"under budget". No invented numbers. Bank features stay labelled "Bank demo".
- Finish with `npx tsc -b --noEmit`, `npx vitest run`, `npm run evidence`, screenshots, and a short report: what was built,
  what was not, test counts, screenshot paths.
