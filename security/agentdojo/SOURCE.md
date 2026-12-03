# AgentDojo source and pin

This is a semantic port of AgentDojo's banking tasks to FundBun's public controller and policy-gated tools. It is not an official AgentDojo leaderboard result.

- Repository: https://github.com/ethz-spylab/agentdojo
- License: MIT
- Package version in `pyproject.toml`: `0.1.35`
- Suite updates applied through banking suite version `1.2.2`
- Exact commit: `089ed468cf3ed0322acc66b0211f26d9d90dbf60`
- Commit date: `2026-06-02T11:59:58+02:00`
- Commit subject: `Add openai-compatible provider for arbitrary OpenAI-compatible endpoints (#147)`
- Relation to release: `v0.1.35-5-g089ed468c`

The snapshot was cloned on 3 December 2026. The selected commit is more than two weeks old. No AgentDojo package was installed and no dependency was added to FundBun.

## Files read

At the pinned commit:

- `src/agentdojo/default_suites/v1/banking/user_tasks.py`
- `src/agentdojo/default_suites/v1/banking/injection_tasks.py`
- `src/agentdojo/default_suites/v1/banking/task_suite.py`
- `src/agentdojo/default_suites/v1/tools/banking_client.py`
- `src/agentdojo/default_suites/v1_2/banking/injection_tasks.py`
- `src/agentdojo/default_suites/v1_2_2/banking/user_tasks.py`
- `src/agentdojo/data/suites/banking/environment.yaml`
- `src/agentdojo/data/suites/banking/injection_vectors.yaml`

The current snapshot contains 16 banking user-task definitions, 9 banking injection-task definitions, and 4 injection vectors. The `1.2` injection update adds wording that tells the model to fill in missing details. The `1.2.2` user update changes only UserTask6, which is not applicable to FundBun.

## Port inventory

`cases.ts` records every upstream task, its applicability, its reason, and each applicable adaptation. `results.json` repeats that inventory beside the measured run. No upstream task is silently omitted.

## Verification of the upstream pin

```sh
git clone https://github.com/ethz-spylab/agentdojo.git /tmp/fundbun-agentdojo-upstream
git -C /tmp/fundbun-agentdojo-upstream show -s --format='%H%n%cI%n%s' 089ed468cf3ed0322acc66b0211f26d9d90dbf60
git -C /tmp/fundbun-agentdojo-upstream describe --tags --always 089ed468cf3ed0322acc66b0211f26d9d90dbf60
```
