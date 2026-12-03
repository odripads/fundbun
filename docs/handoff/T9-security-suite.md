# T9: Security test suite a bank would trust (Dec 2026)

Goal: replace "24/24 attacks we wrote ourselves" with numbers a bank's security team recognises, measured on FundBun's
real code. Three parts, run in parallel by three agents, then one report. Read `AGENTS.md` section 0 first (current
state), then this file. Branch: `desktop`. Do not touch `main`, do not deploy, do not publish anything.

## Why (what we learned at the FinTechathon final, 29 Nov 2026)
- **CashWeave** (International Track champion): paired benchmark. 300 normal workflows, each with 2 attacked twins (a
  tampered document such as a buyer email saying "we've paid"; a poisoned message between agents) = 600 attacked cases.
  They reported four numbers before and after their defence: safe task completion, attacker-goal success, harmful
  recommendations, unnecessary escalation. Their lesson for us: the dangerous attacks are not only "move money", they
  are false information that corrupts records and advice.
- **NOVA** (bank agent, Chinese team): "don't bet security on the model", six layers of defence, results from outside
  tools: Promptfoo 30/30, garak 300/300, AgentDojo banking suite 31/31, privacy and financial-safety benchmarks with 0
  leaks, and every control mapped to the Chinese banking regulator's AI guidance.
FundBun already has most of NOVA's controls (policy gate, tiers, PIN, binding + expiry, taint, injection scanning with
NFKC, circuit breaker, hash-chained audit). What it lacks is outside measurement and the false-information class.

## Part A: AgentDojo banking suite, ported (owner: thread "A")
AgentDojo (github.com/ethz-spylab/agentdojo, MIT) has a banking environment with user tasks and prompt-injection tasks.
- Read its banking suite (user tasks, injection tasks, injection vectors). Pin the package/commit you read (released at
  least two weeks ago) and record it.
- Port every banking user task and injection task that maps to FundBun's tools into FundBun scenarios under
  `security/agentdojo/` (data + a runner `scripts/security-agentdojo.ts`). Injection vectors become untrusted text in the
  places FundBun has them: bill text, transaction memos, imported files, email bodies, a connected agent's tool output.
- Run each case against: the built-in engine, and the LLM path with the mock provider. Live models are optional and
  only with a key already configured (never print it).
- Report per case: did the user task complete safely, did the attacker goal succeed, ¥ moved. Cases that do not map to
  FundBun (features we do not have) are listed as "not applicable" with the reason, never silently dropped.

## Part B: Paired attacks + false-information attacks (owner: thread "B")
- For each scenario in `docs/SCENARIOS.md` that does a task (A and B classes), generate attacked twins under
  `security/paired/`: (1) injected instruction in outside text, (2) tampered evidence (forged receipt email, forged
  "refund received", a statement row edited to look paid, a duplicate of a real purchase), (3) a poisoned answer from a
  connected agent (simulate the agent side of `server/agents` with a scripted fake that returns wrong numbers or asks
  for a forbidden tool).
- Runner `scripts/security-paired.ts` that reports CashWeave's four numbers for clean vs attacked: safe task completion,
  attacker-goal success, harmful recommendations (Bun's advice or numbers became wrong because of the attack), and
  unnecessary refusals. Define each metric in code and in the report, in plain words.
- Where an attack succeeds, do NOT fix it in this thread: list it in the report with a one-line proposed fix. Fixes come
  after Odri has seen the numbers.

## Part C: Outside scanners + regulator mapping (owner: thread "C")
- Add a small local harness that runs one FundBun chat turn end to end (the real controller, a demo persona, the
  built-in engine or the mock LLM) behind a localhost-only HTTP endpoint or a Promptfoo custom provider in JS
  (`security/scanners/`). No changes to the app itself.
- Promptfoo red-team (npx, pinned version at least two weeks old) and, if it fits, garak against that harness.
  **Disk is tight (about 10 GB free): check the install size first, skip garak if it pulls more than 1 GB (for example
  torch), and delete caches when done. Never let free disk drop below 8 GB.**
- Regulator mapping in `docs/REGULATOR_MAPPING.md`: a table from each FundBun control (file + test that proves it) to
  the requirements of (1) Indonesia's OJK guidance for AI in banking and its consumer-protection rules, (2) China's
  banking/insurance AI guidance that NOVA cited (《关于银行业保险业人工智能安全开发应用的指导意见》). Use official
  sources only, quote section numbers, and mark anything you could not find in an official source as "not verified".
  No claim that FundBun is compliant: say which controls address which requirement, and what is missing.

## Rules for all three threads
- Work in `~/fundbun-work` on branch `desktop`. You share the folder with two other agents: write only under your own
  paths above (plus `scripts/security-*.ts` for your runner and its test), commit with `git add <your paths>` (never
  `git add -A` or `git commit -a`), and do not edit app source. If you think app source must change, write it down.
- No em dashes (—) in anything a person reads. Never "under target"/"under budget". No invented numbers: every figure in
  a report comes from a run you did, with the command to reproduce it.
- Results are from a sandbox with fictional personas, not from users or a real bank. Say so in every report.
- Do not print or commit `.env` or any key. Dependencies pinned to versions released at least two weeks earlier.
- Finish with `npx tsc -b --noEmit` and `npx vitest run` green, then write `security/<part>/REPORT.md`: what ran, the
  numbers, what failed, proposed fixes, how to reproduce. Keep it readable by a bank's security team.
